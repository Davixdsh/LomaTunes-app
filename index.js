require('dotenv').config();

// ==========================
// IMPORTS
// ==========================
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const { Manager, SearchPlatform, Player } = require('magmastream');


// ==========================
// PATCH MAGMASTREAM 2.10.0
// ==========================
// Em algumas instalações do magmastream@2.10.0, o Player chama
// setVolume(options.volume) durante a criação; se vier undefined, ele lança:
// "Volume must be a number". Este patch força volume padrão 100.
const originalSetVolume = Player.prototype.setVolume;

Player.prototype.setVolume = function patchedSetVolume(volume) {
  const finalVolume = Number.isFinite(Number(volume)) ? Number(volume) : 100;
  return originalSetVolume.call(this, finalVolume);
};

console.log('✅ Patch de volume Magmastream aplicado');

const express = require('express');
const path = require('path');

// ==========================
// MÉTRICAS DO PAINEL
// ==========================
let comandosLidos = 0;
let errosRegistrados = 0;
let ultimoErroLavalink = null;
let statusLavalink = 'INICIANDO';

// ==========================
// WEB SERVER
// ==========================
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/api/status', (req, res) => {
  const node = manager?.nodes?.get('main') || manager?.nodes?.first?.();
  const lavalinkOnline = Boolean(node?.connected);

  res.json({
    status: client?.isReady?.() ? 'BOT ONLINE' : 'BOT OFFLINE',
    lavalink: lavalinkOnline ? 'ONLINE' : 'OFFLINE',
    ram: `${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
    calls: manager?.players?.size || 0,
    pingLavalink: lavalinkOnline ? `ONLINE${node?.stats?.uptime ? ` • uptime ${Math.floor(node.stats.uptime / 1000)}s` : ''}` : `OFFLINE${ultimoErroLavalink ? ` • ${ultimoErroLavalink}` : ''}`,
    comandos: comandosLidos,
    erros: errosRegistrados,
    nodeStatus: statusLavalink,
  });
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.send('BOT ONLINE'));
app.listen(PORT, () => {
  console.log(`🌐 Painel iniciado na porta ${PORT}`);
});

// ==========================
// FIREBASE
// ==========================
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDoc } = require('firebase/firestore');
const { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword } = require('firebase/auth');

const firebaseApp = initializeApp({
  apiKey: process.env.FIREBASE_API_KEY,
  authDomain: process.env.FIREBASE_AUTH_DOMAIN,
  projectId: process.env.FIREBASE_PROJECT_ID,
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.FIREBASE_APP_ID,
});

const db = getFirestore(firebaseApp);
const auth = getAuth(firebaseApp);

// ==========================
// TOKEN E CLIENT
// ==========================
const TOKEN = process.env.TOKEN;
if (!TOKEN) {
  console.log('❌ TOKEN NÃO ENCONTRADA');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
  ],
});

// ==========================
// LAVALINK / MAGMASTREAM 2.10.0
// ==========================
function limparHost(rawHost = '') {
  return rawHost
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^wss?:\/\//i, '')
    .replace(/\/.*$/g, '')
    .replace(/:\d+$/g, '');
}

const rawLavalinkHost = process.env.LAVALINK_HOST || '';
const LAVALINK_HOST = limparHost(rawLavalinkHost);
const LAVALINK_SECURE = process.env.LAVALINK_SECURE
  ? process.env.LAVALINK_SECURE === 'true'
  : /^https:\/\//i.test(rawLavalinkHost) || /^wss:\/\//i.test(rawLavalinkHost);
const LAVALINK_PORT = LAVALINK_SECURE ? 443 : Number(process.env.LAVALINK_PORT || 2333);
const LAVALINK_PASSWORD = process.env.LAVALINK_PASSWORD;

if (!LAVALINK_HOST || !LAVALINK_PASSWORD || Number.isNaN(LAVALINK_PORT)) {
  console.log('❌ Configuração do Lavalink inválida. Confira LAVALINK_HOST, LAVALINK_PORT, LAVALINK_PASSWORD e LAVALINK_SECURE.');
  process.exit(1);
}

const leaveTimeouts = new Map();

const manager = new Manager({
  nodes: [
    {
      identifier: 'main',
      host: LAVALINK_HOST,
      port: LAVALINK_PORT,
      password: LAVALINK_PASSWORD,
      useSSL: LAVALINK_SECURE,
      maxRetryAttempts: 999999,
      retryDelayMs: 10000,
    },
  ],
  defaultSearchPlatform: SearchPlatform.YouTube,
  playNextOnEnd: true,

  // Magmastream 2.10 envia UM packet; não é mais (guildId, payload).
  send(packet) {
    const guildId = packet?.d?.guild_id;
    const guild = client.guilds.cache.get(guildId);
    if (guild) guild.shard.send(packet);
  },
});

// ==========================
// RAW — pacotes de voz necessários ao Lavalink
// ==========================
client.on('raw', (d) => {
  if (['VOICE_STATE_UPDATE', 'VOICE_SERVER_UPDATE'].includes(d.t)) {
    manager.updateVoiceState(d);
  }
});

// ==========================
// EVENTOS LAVALINK
// ==========================
manager.on('nodeConnect', (node) => {
  statusLavalink = 'ONLINE';
  ultimoErroLavalink = null;
  console.log(`✅ Lavalink conectado: ${node.options.host}`);
});
manager.on('nodeReady', (node) => {
  statusLavalink = 'PRONTO';
  ultimoErroLavalink = null;
  console.log(`🚀 Lavalink pronto: ${node.options.host}`);
});
manager.on('nodeReconnect', (node) => {
  statusLavalink = 'RECONECTANDO';
  console.log(`🔄 Reconectando Lavalink: ${node.options.host}`);
});
manager.on('nodeDisconnect', (node, event) => {
  statusLavalink = 'DESCONECTADO';
  ultimoErroLavalink = event?.reason || event?.code || 'desconectado';
  console.log(`⚠️ Lavalink desconectado: ${event?.code || 'sem código'}`);
});
manager.on('nodeClosed', (node) => {
  statusLavalink = 'FECHADO';
  console.log(`🚪 Lavalink fechado: ${node.options.host}`);
});
manager.on('nodeError', (node, error) => {
  errosRegistrados++;
  statusLavalink = 'ERRO';
  ultimoErroLavalink = error?.message || String(error);
  console.log('❌ Erro Lavalink:', ultimoErroLavalink);
});

// ==========================
// TRACK START E QUEUE END
// ==========================
manager.on('trackStart', (player, track) => {
  console.log(`🎶 TrackStart: ${track?.title || 'sem título'} | guild=${player.guildId}`);

  const timeout = leaveTimeouts.get(player.guildId);
  if (timeout) {
    clearTimeout(timeout);
    leaveTimeouts.delete(player.guildId);
    console.log(`⏱️ Timer cancelado ${player.guildId}`);
  }
});

manager.on('trackEnd', (player, track, payload) => {
  console.log(`⏹️ TrackEnd: ${track?.title || 'sem título'} | reason=${payload?.reason || 'sem motivo'} | guild=${player.guildId}`);
});

manager.on('trackError', (player, track, payload) => {
  errosRegistrados++;
  console.log(`❌ TrackError: ${track?.title || 'sem título'} | guild=${player.guildId}`);
  console.log('TRACK ERROR PAYLOAD:', JSON.stringify(payload, null, 2));
});

manager.on('trackStuck', (player, track, payload) => {
  errosRegistrados++;
  console.log(`⚠️ TrackStuck: ${track?.title || 'sem título'} | guild=${player.guildId}`);
  console.log('TRACK STUCK PAYLOAD:', JSON.stringify(payload, null, 2));
});

manager.on('socketClosed', (player, payload) => {
  errosRegistrados++;
  console.log(`🔌 SocketClosed voice: guild=${player?.guildId} | code=${payload?.code} | reason=${payload?.reason}`);
});

manager.on('queueEnd', (player, track, payload) => {
  console.log(`⏳ QueueEnd: guild=${player.guildId} | last=${track?.title || 'sem título'} | reason=${payload?.reason || 'sem motivo'}`);
  const timeout = setTimeout(() => {
    const currentPlayer = manager.players.get(player.guildId);
    if (currentPlayer) {
      currentPlayer.destroy();
      console.log(`👋 Saí da call ${player.guildId}`);
    }
    leaveTimeouts.delete(player.guildId);
  }, 3 * 60 * 1000);

  leaveTimeouts.set(player.guildId, timeout);
});

// ==========================
// FUNÇÕES AUXILIARES
// ==========================
async function checkLogin(userId) {
  try {
    const docRef = doc(db, 'sessoes', userId);
    const docSnap = await getDoc(docRef);
    return docSnap.exists();
  } catch (err) {
    console.error('Erro ao verificar login:', err);
    errosRegistrados++;
    return false;
  }
}

function removeReplyOnlyOptions(data) {
  if (typeof data === 'string') return data;
  if (!data || typeof data !== 'object') return data;

  // editReply não deve receber flags/ephemeral.
  const { flags, ephemeral, ...rest } = data;
  return rest;
}

async function safeReply(interaction, data) {
  try {
    if (!interaction?.isRepliable?.()) return;

    if (interaction.deferred) {
      return await interaction.editReply(removeReplyOnlyOptions(data));
    }

    if (interaction.replied) {
      return await interaction.followUp(data);
    }

    return await interaction.reply(data);
  } catch (err) {
    // 10062 = interação expirou; normalmente aconteceu porque passou de 3s antes do deferReply.
    // 40060 = interação já foi respondida; pode acontecer com clique duplo, redeploy ou duas instâncias do bot.
    if (err?.code === 10062) {
      console.log('SAFE REPLY IGNORADO: interação expirada (10062).');
      return;
    }

    if (err?.code === 40060) {
      try {
        return await interaction.followUp(data);
      } catch (followErr) {
        if (followErr?.code !== 10062) {
          errosRegistrados++;
          console.log('SAFE REPLY FOLLOWUP ERROR:', followErr);
        }
        return;
      }
    }

    errosRegistrados++;
    console.log('SAFE REPLY ERROR:', err);
  }
}

async function safeDefer(interaction, options = {}) {
  if (interaction.deferred || interaction.replied) return true;

  try {
    await interaction.deferReply(options);
    return true;
  } catch (err) {
    if (err?.code === 10062) {
      console.log('⚠️ DEFER IGNORADO: interação expirada (10062).');
      return false;
    }

    if (err?.code === 40060) {
      console.log('⚠️ DEFER IGNORADO: interação já reconhecida (40060). Verifique se há duas instâncias do bot online.');
      return false;
    }

    throw err;
  }
}

async function searchTrackWithFallback(query, requester) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return null;

  const isUrl = /^https?:\/\//i.test(cleanQuery);
  const sources = isUrl
    ? [undefined]
    : [
        // YouTube no seu Lavalink está falhando no cipher/base.js.
        // Por isso tentamos SoundCloud primeiro para o bot voltar a tocar.
        SearchPlatform.SoundCloud,
        SearchPlatform.YouTubeMusic,
        SearchPlatform.YouTube,
      ];

  for (const source of sources) {
    try {
      const res = await manager.search(
        source ? { query: cleanQuery, source } : cleanQuery,
        requester
      );

      if (res?.tracks?.length) {
        return { track: res.tracks[0], source: source || 'url' };
      }

      console.log(`⚠️ Sem resultado em ${source || 'url'} para: ${cleanQuery}`);
    } catch (err) {
      console.log(`⚠️ Falha buscando em ${source || 'url'} por "${cleanQuery}": ${err?.message || err}`);
    }
  }

  return null;
}

// ==========================
// COMMANDS
// ==========================
const commands = [
  { name: 'entrar', description: 'Entrar na call' },
  { name: 'sair', description: 'Sair da call' },
  { name: 'pular', description: 'Pular música' },
  {
    name: 'tocar',
    description: 'Tocar música',
    options: [{ name: 'nome', description: 'Nome da música', type: 3, required: true }],
  },
  { name: 'criarconta', description: 'Criar conta' },
  { name: 'logar', description: 'Fazer login' },
  { name: 'logout', description: 'Sair da conta' },
  {
    name: 'criarplaylist',
    description: 'Salvar playlist',
    options: [
      { name: 'm1', description: 'Música 1', type: 3, required: true },
      { name: 'm2', description: 'Música 2', type: 3, required: false },
      { name: 'm3', description: 'Música 3', type: 3, required: false },
    ],
  },
  { name: 'reproplaylist', description: 'Reproduzir playlist salva' },
];

// ==========================
// READY
// ==========================
client.once('ready', async () => {
  console.log(`✅ ${client.user.tag}`);

  try {
    // Magmastream 2.10.0 espera objeto: { clientId }
    await manager.init({ clientId: client.user.id });
    console.log('✅ Magmastream iniciado!');
    console.log(`🔌 Tentando Lavalink em ${LAVALINK_SECURE ? 'wss' : 'ws'}://${LAVALINK_HOST}:${LAVALINK_PORT}/v4/websocket`);
  } catch (err) {
    errosRegistrados++;
    console.log('❌ Erro ao iniciar Magmastream:', err);
  }

  try {
    const rest = new REST({ version: '10' }).setToken(TOKEN);
    await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
    console.log('✅ Comandos registrados');
  } catch (err) {
    errosRegistrados++;
    console.log('REGISTER ERROR:', err);
  }
});

// ==========================
// INTERACTIONS
// ==========================
client.on('interactionCreate', async (interaction) => {
  try {
    const userId = interaction.user.id;
    const guildId = interaction.guild?.id;

    // ==================
    // MODAIS
    // ==================
    if (interaction.isModalSubmit()) {
      const email = interaction.fields.getTextInputValue('email');
      const senha = interaction.fields.getTextInputValue('senha');

      if (interaction.customId === 'modal_criar') {
        try {
          await createUserWithEmailAndPassword(auth, email, senha);
          return safeReply(interaction, {
            content: '✅ Conta criada com sucesso! Use /logar para entrar.',
            flags: MessageFlags.Ephemeral,
          });
        } catch (err) {
          errosRegistrados++;
          return safeReply(interaction, {
            content: `❌ Erro ao criar conta: ${err.message}`,
            flags: MessageFlags.Ephemeral,
          });
        }
      }

      if (interaction.customId === 'modal_login') {
        try {
          await signInWithEmailAndPassword(auth, email, senha);
          await setDoc(doc(db, 'sessoes', userId), { loggedIn: true });
          return safeReply(interaction, {
            content: '✅ Login efetuado com sucesso!',
            flags: MessageFlags.Ephemeral,
          });
        } catch (err) {
          errosRegistrados++;
          return safeReply(interaction, {
            content: `❌ Erro no login: ${err.message}`,
            flags: MessageFlags.Ephemeral,
          });
        }
      }

      return;
    }

    // ==================
    // BOTÕES DO PLAYER
    // ==================
    if (interaction.isButton()) {
      const player = manager.players.get(guildId);
      if (!player) {
        return safeReply(interaction, {
          content: '❌ Nenhuma música tocando agora.',
          flags: MessageFlags.Ephemeral,
        });
      }

      await interaction.deferUpdate();
      const id = interaction.customId;

      if (id === 'pause_resume') {
        await player.pause(!player.paused);
        return interaction.followUp({
          content: player.paused ? '⏸️ Música pausada.' : '▶️ Música retomada.',
          flags: MessageFlags.Ephemeral,
        });
      }

      if (id === 'skip') {
        await player.stop();
        return interaction.followUp({ content: '⏭️ Música pulada.', flags: MessageFlags.Ephemeral });
      }

      if (id === 'previous') {
        const prev = player.queue.previous;
        if (prev) {
          player.queue.unshift(prev);
          await player.stop();
          return interaction.followUp({ content: '⏮️ Tocando a anterior.', flags: MessageFlags.Ephemeral });
        }
        await player.seek(0);
        return interaction.followUp({ content: '⏮️ Música reiniciada.', flags: MessageFlags.Ephemeral });
      }

      if (id === 'backward') {
        const newPosition = Math.max(0, player.position - 10000);
        await player.seek(newPosition);
        return interaction.followUp({ content: '⏪ Voltou 10 segundos.', flags: MessageFlags.Ephemeral });
      }

      if (id === 'forward') {
        const duration = player.queue.current?.duration ?? 0;
        const newPosition = Math.min(duration, player.position + 10000);
        await player.seek(newPosition);
        return interaction.followUp({ content: '⏩ Avançou 10 segundos.', flags: MessageFlags.Ephemeral });
      }

      return;
    }

    if (!interaction.isChatInputCommand()) return;
    comandosLidos++;

    const command = interaction.commandName;
    // ==================
    // ENTRAR
    // ==================
    if (command === 'entrar') {
      const vc = interaction.member.voice.channel;
      if (!vc) {
        return safeReply(interaction, {
          content: '❌ Entre em uma call!',
          flags: MessageFlags.Ephemeral,
        });
      }

      try {
        const existing = manager.players.get(interaction.guild.id);
        if (existing) {
          return safeReply(interaction, {
            content: '⚠️ Já estou em uma call!',
            flags: MessageFlags.Ephemeral,
          });
        }

        const player = manager.create({
          guildId: interaction.guild.id,
          voiceChannelId: vc.id,
          textChannelId: interaction.channel.id,
          selfDeafen: true,
          volume: 100,
          pauseOnDisconnect: true,
        });

        player.connect();
        return safeReply(interaction, { content: '🎤 Entrei na call!' });
      } catch (error) {
        errosRegistrados++;
        console.log('PLAYER ERROR:', error);
        return safeReply(interaction, {
          content: '❌ Ocorreu um erro ao entrar na call.',
          flags: MessageFlags.Ephemeral,
        });
      }
    }

    // ==================
    // TOCAR
    // ==================
    if (command === 'tocar') {
      const query = interaction.options.getString('nome');
      if (!(await safeDefer(interaction))) return;

      try {
        const player = manager.players.get(guildId);
        if (!player) return interaction.editReply('❌ Use /entrar primeiro!');

        const found = await searchTrackWithFallback(query, interaction.user);
        if (!found?.track) {
          return interaction.editReply('❌ Música não encontrada no YouTube/YouTube Music/SoundCloud.');
        }

        const track = found.track;
        player.queue.add(track);

        const current = await player.queue.getCurrent();
        if (!current) {
          return interaction.editReply('❌ A música não entrou na fila.');
        }

        if (!player.playing && !player.paused) {
          await player.play(current);
        }

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('previous').setEmoji('⏮️').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('backward').setEmoji('⏪').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('pause_resume').setEmoji('⏯️').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('forward').setEmoji('⏩').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('skip').setEmoji('⏭️').setStyle(ButtonStyle.Danger)
        );

        return interaction.editReply({
          content: `🎵 Adicionado à fila:\n**${track.title}**`,
          components: [row],
        });
      } catch (err) {
        errosRegistrados++;
        console.log('TOCAR ERROR:', err);
        return interaction.editReply('❌ Erro ao tocar. Veja o console do bot.');
      }
    }

    // ==================
    // SAIR
    // ==================
    if (command === 'sair') {
      const player = manager.players.get(guildId);
      if (player) await player.destroy();
      return safeReply(interaction, { content: '👋 Saí da call!' });
    }

    // ==================
    // PULAR
    // ==================
    if (command === 'pular') {
      const player = manager.players.get(guildId);
      if (!player) return safeReply(interaction, { content: '❌ Nada tocando!', flags: MessageFlags.Ephemeral });
      await player.stop();
      return safeReply(interaction, { content: '⏭️ Música pulada!' });
    }

    // ==================
    // CRIAR CONTA
    // ==================
    if (command === 'criarconta') {
      const modal = new ModalBuilder().setCustomId('modal_criar').setTitle('Criar Conta');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('email').setLabel('Email').setStyle(TextInputStyle.Short).setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('senha').setLabel('Senha').setStyle(TextInputStyle.Short).setRequired(true)
        )
      );
      return interaction.showModal(modal);
    }

    // ==================
    // LOGAR
    // ==================
    if (command === 'logar') {
      const modal = new ModalBuilder().setCustomId('modal_login').setTitle('Login');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('email').setLabel('Email').setStyle(TextInputStyle.Short).setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('senha').setLabel('Senha').setStyle(TextInputStyle.Short).setRequired(true)
        )
      );
      return interaction.showModal(modal);
    }

    // ==================
    // LOGOUT
    // ==================
    if (command === 'logout') {
      await deleteDoc(doc(db, 'sessoes', userId));
      return safeReply(interaction, { content: '✅ Logout realizado!', flags: MessageFlags.Ephemeral });
    }

    // ==================
    // CRIAR PLAYLIST
    // ==================
    if (command === 'criarplaylist') {
      if (!(await safeDefer(interaction, { ephemeral: true }))) return;

      if (!(await checkLogin(userId))) {
        return safeReply(interaction, { content: '❌ Faça login primeiro!' });
      }

      const musics = [
        interaction.options.getString('m1'),
        interaction.options.getString('m2'),
        interaction.options.getString('m3'),
      ].filter(Boolean);

      await setDoc(doc(db, 'playlists', userId), { musicas: musics });
      return safeReply(interaction, { content: '✅ Playlist salva!' });
    }

    // ==================
    // REPRO PLAYLIST
    // ==================
    if (command === 'reproplaylist') {
      // Precisa deferir imediatamente; Firestore + buscas podem passar de 3 segundos.
      if (!(await safeDefer(interaction))) return;

      if (!(await checkLogin(userId))) {
        return safeReply(interaction, { content: '❌ Faça login primeiro!' });
      }

      const playlistDoc = await getDoc(doc(db, 'playlists', userId));
      if (!playlistDoc.exists()) {
        return safeReply(interaction, { content: '❌ Playlist vazia!' });
      }

      const player = manager.players.get(guildId);
      if (!player) {
        return safeReply(interaction, { content: '❌ Use /entrar primeiro!' });
      }
      const musics = playlistDoc.data().musicas || [];

      let adicionadas = 0;

      for (const music of musics) {
        const found = await searchTrackWithFallback(music, interaction.user);
        if (found?.track) {
          player.queue.add(found.track);
          adicionadas++;
          console.log(`✅ Música encontrada (${found.source}): ${found.track.title}`);
        } else {
          console.log(`⚠️ Música da playlist não encontrada em nenhuma fonte: ${music}`);
        }
      }

      const current = await player.queue.getCurrent();

      if (!adicionadas || !current) {
        return safeReply(interaction, { content: '❌ Nenhuma música da playlist foi encontrada.' });
      }

      if (!player.playing && !player.paused) {
        await player.play(current);
      }

      return safeReply(interaction, { content: `▶️ Playlist iniciada! Músicas adicionadas: ${adicionadas}` });
    }
  } catch (err) {
    errosRegistrados++;
    console.log('INTERACTION ERROR:', err);
    if (interaction.isRepliable()) {
      return safeReply(interaction, { content: '❌ Ocorreu um erro inesperado.', flags: MessageFlags.Ephemeral });
    }
  }
});

// ==========================
// ANTI CRASH
// ==========================
process.on('unhandledRejection', (err) => {
  errosRegistrados++;
  console.log('UNHANDLED:', err);
});
process.on('uncaughtException', (err) => {
  errosRegistrados++;
  console.log('UNCAUGHT:', err);
});
client.on('error', (err) => {
  errosRegistrados++;
  console.log('CLIENT ERROR:', err);
});

// ==========================
// LOGIN
// ==========================
client.login(TOKEN);
