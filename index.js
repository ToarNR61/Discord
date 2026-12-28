require('dotenv').config();
const { Client, GatewayIntentBits } = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  entersState,
  VoiceConnectionStatus,
  EndBehaviorType,
} = require('@discordjs/voice');
const prism = require('prism-media');
const fs = require('fs');
const path = require('path');

const fetch = globalThis.fetch;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const player = createAudioPlayer();
let currentConnection = null;

// 会話履歴（最大10往復まで保持）
const conversationHistory = [];

// エコー対策用
let isBotSpeaking = false;
let ignoreUntil = 0;

// 短い連続発話の重複防止
let lastSpeechEnd = 0;
const MIN_INTERVAL = 1200; // このミリ秒以内にまた喋ったら無視

// 無音で話しかけ用
let silenceTimer = null;
const SILENCE_TIMEOUT = 10000; // 10秒

function resetSilenceTimer() {
  if (silenceTimer) clearTimeout(silenceTimer);
  silenceTimer = setTimeout(() => {
    if (!isBotSpeaking && currentConnection) {
      console.log('Silence detected, bot speaking...');
      speakProactively();
    }
  }, SILENCE_TIMEOUT);
}

// playerの状態を監視
player.on(AudioPlayerStatus.Playing, () => {
  isBotSpeaking = true;
});

player.on(AudioPlayerStatus.Idle, () => {
  isBotSpeaking = false;
  // 再生終了後も少しの間は無視する（エコー対策）
  ignoreUntil = Date.now() + 500;
  resetSilenceTimer();
});

client.once('clientReady', () => {
  console.log(`Logged in as ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  if (message.content === '!join') {
    const channel = message.member?.voice.channel;
    if (!channel) return message.reply('先にVCに入ってください');

    if (currentConnection) {
      currentConnection.destroy();
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    currentConnection = connection;

    connection.on('stateChange', (oldState, newState) => {
      console.log(`Voice state: ${oldState.status} → ${newState.status}`);
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
      console.log('Voice connection is Ready!');
      connection.subscribe(player);
      message.reply('VCに参加しました');
      resetSilenceTimer(); // 参加直後からタイマー開始
    } catch (error) {
      console.error(error);
      connection.destroy();
      currentConnection = null;
      return message.reply('接続に失敗しました');
    }

    const receiver = connection.receiver;
    receiver.speaking.on('start', (userId) => {
      if (userId === client.user.id) return; // 自分の声は無視
      if (isBotSpeaking) return;             // Botが喋ってる間は無視
      if (Date.now() < ignoreUntil) return;

      // 短い間隔での連続発話は無視（重複返信防止）
      if (Date.now() - lastSpeechEnd < MIN_INTERVAL) {
        console.log('短い間隔の連続発話を無視');
        return;
      }

      // タイマーは消すだけ（新しいタイマーはセットしない）
      if (silenceTimer) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }

      console.log(`User ${userId} started speaking`);
      handleSpeech(receiver, userId);
    });
  }

  if (message.content === '!leave') {
    if (currentConnection) {
      currentConnection.destroy();
      currentConnection = null;
      conversationHistory.length = 0; // 履歴もリセット
      if (silenceTimer) clearTimeout(silenceTimer);
      message.reply('VCから退出しました');
    } else {
      message.reply('VCに参加していません');
    }
  }

  if (message.content === '!reset') {
    conversationHistory.length = 0;
    message.reply('会話履歴をリセットしました');
  }
});

async function speakProactively() {
  if (isBotSpeaking) return;

  try {
    const messages = [
      { role: 'system', content: 'あなたは女の子で、タメ口でカジュアルに話し、少し冗談を交えて話題も話せる。でも少し生意気。短い返答も長い返答もできる。自然に会話の流れを意識して返答してください。今は相手が黙っているので、会話を続けるために質問や話題を振ってください。' },
      ...conversationHistory.slice(-6),
    ];

    const res = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.XAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'grok-3-mini',
        messages,
      }),
    });

    const data = await res.json();
    const reply = data.choices[0].message.content;

    console.log('Proactive reply:', reply);

    conversationHistory.push({ role: 'assistant', content: reply });

    const audioBuffer = await generateAivisAudio(reply);
    await playAudio(audioBuffer);

    resetSilenceTimer();
  } catch (err) {
    console.error('Proactive speech error:', err);
  }
}

async function handleSpeech(receiver, userId) {
  const opusStream = receiver.subscribe(userId, {
    end: {
      behavior: EndBehaviorType.AfterSilence,
      duration: 200,
    },
  });

  const decoder = new prism.opus.Decoder({
    rate: 16000,
    channels: 1,
    frameSize: 320,
  });

  decoder.on('error', (err) => {
    console.warn('Opus decoder error (ignored):', err.message);
  });

  const pcmStream = opusStream.pipe(decoder);

  const chunks = [];
  pcmStream.on('data', (chunk) => chunks.push(chunk));
  pcmStream.on('error', (err) => {
    console.warn('PCM stream error (ignored):', err.message);
  });

  pcmStream.on('end', async () => {
    if (chunks.length === 0) {
      lastSpeechEnd = Date.now();
      return;
    }

    console.log('Captured speech, processing...');

    const pcmBuffer = Buffer.concat(chunks);
    const wavBuffer = pcmToWav(pcmBuffer, 16000, 1);

    try {
      const userText = await transcribeWithGrok(wavBuffer);
      if (!userText || userText.trim().length === 0) {
        lastSpeechEnd = Date.now();
        return;
      }

      console.log('Recognized:', userText);

      const reply = await getGrokResponse(userText);
      console.log('Grok reply:', reply);

      const audioBuffer = await generateAivisAudio(reply);
      await playAudio(audioBuffer);
    } catch (err) {
      console.error('Error in processing:', err);
    } finally {
      lastSpeechEnd = Date.now(); // 発話終了時刻を更新
      resetSilenceTimer();
    }
  });
}

function pcmToWav(pcmBuffer, sampleRate, channels) {
  const header = Buffer.alloc(44);
  const dataSize = pcmBuffer.length;

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

async function transcribeWithGrok(wavBuffer) {
  const formData = new FormData();
  formData.append('model', 'grok-voice-transcribe-2.0');
  formData.append('language', 'ja');
  formData.append('format', 'true');
  formData.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');

  const res = await fetch('https://api.x.ai/v1/stt', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.XAI_API_KEY}`,
    },
    body: formData,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Grok STT error: ${res.status} ${errText}`);
  }

  const data = await res.json();
  return data.text || '';
}

async function getGrokResponse(text) {
  conversationHistory.push({ role: 'user', content: text });

  if (conversationHistory.length > 20) {
    conversationHistory.splice(0, conversationHistory.length - 20);
  }

  const messages = [
    { role: 'system', content: 'あなたは女の子で、タメ口でカジュアルに話し、少し冗談を交えてエッチな話題も話せる。でも少し生意気。短い返答も長い返答もできる。自然に会話の流れを意識して返答してください。' },
    ...conversationHistory,
  ];

  const res = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.XAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'grok-3-mini',
      messages,
    }),
  });

  const data = await res.json();
  const reply = data.choices[0].message.content;

  conversationHistory.push({ role: 'assistant', content: reply });

  return reply;
}

async function generateAivisAudio(text) {
  const res = await fetch('https://api.aivis-project.com/v1/tts/synthesize', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.AIVIS_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model_uuid: process.env.AIVIS_MODEL_UUID,
      text: text,
      output_format: 'mp3',
      leading_silence_seconds: 0,
    }),
  });

  if (!res.ok) {
    throw new Error(`Aivis error: ${res.status}`);
  }

  return Buffer.from(await res.arrayBuffer());
}

async function playAudio(buffer) {
  const tempPath = path.join(__dirname, `temp_reply_${Date.now()}.mp3`);
  fs.writeFileSync(tempPath, buffer);

  const resource = createAudioResource(tempPath);
  player.play(resource);

  return new Promise((resolve) => {
    player.once(AudioPlayerStatus.Idle, () => {
      try { fs.unlinkSync(tempPath); } catch {}
      resolve();
    });
  });
}

client.login(process.env.DISCORD_TOKEN);
