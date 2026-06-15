require('dotenv').config();

// ==========================
// IMPORTS
// ==========================
const { Manager, SearchPlatform, Player } = require('magmastream');
const express = require('express');
const path = require('path');
const ytdl = require('ytdl-core');

// ==========================
// PATCH MAGMASTREAM 2.10.0
// ==========================
const originalSetVolume = Player.prototype.setVolume;

Player.prototype.setVolume = function patchedSetVolume(volume) {
  const finalVolume = Number.isFinite(Number(volume)) ? Number(volume) : 100;
  return originalSetVolume.call(this, finalVolume);
};

console.log('✅ Patch de volume Magmastream aplicado');

// ==========================
// MÉTRICAS E STATUS
// ==========================
let comandosLidos = 0;
let errosRegistrados = 0;
let ultimoErroLavalink = null;
let statusLavalink = 'INICIANDO';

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
// CONFIGURAÇÃO LAVALINK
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
  console.log('❌ Configuração do Lavalink inválida. Verifique LAVALINK_HOST, LAVALINK_PORT e LAVALINK_PASSWORD.');
  process.exit(1);
}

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
  // send vazio pois não estamos no Discord (web)
  send(packet) {
    // console.log('Packet de voz ignorado (modo web):', packet);
  },
});

// ==========================
// EVENTOS LAVALINK (LOGS)
// ==========================
manager.on('nodeConnect', (node) => {
  statusLavalink = 'ONLINE';
  ultimoErroLavalink = null;
  console.log(`✅ Lavalink conectado: ${node.options.host}`);
});

manager.on('nodeReady', (node) => {
  statusLavalink = 'PRONTO';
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

// Inicializa o Manager
manager.init({ clientId: 'LOMATUNES_BACKEND' });

// ==========================
// WEB SERVER (EXPRESS)
// ==========================
const app = express();
const PORT = process.env.PORT || 3000;

// CORS para permitir frontend externo
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

app.use(express.json());
app.use(express.static(path.join(__dirname)));

// Rota raiz
app.get('/', (req, res) => {
  res.send('🎵 LomaTunes Backend Online');
});

// Status do sistema
app.get('/api/health', (req, res) => {
  const node = manager?.nodes?.get('main') || manager?.nodes?.first?.();
  const lavalinkOnline = Boolean(node?.connected);

  res.json({
    status: 'API_SISTEMA_ONLINE',
    lavalink: lavalinkOnline ? 'ONLINE' : 'OFFLINE',
    lavalinkStatus: statusLavalink,
    lavalinkHost: LAVALINK_HOST,
    ram: `${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
    ativos: manager?.players?.size || 0,
    erros: errosRegistrados,
  });
});

// Buscar música (via magmastream / Lavalink)
app.get('/api/search', async (req, res) => {
  const query = req.query.q;
  if (!query) {
    return res.status(400).json({ error: 'Query obrigatória (?q=...)' });
  }

  try {
    comandosLidos++;
    const isUrl = /^https?:\/\//i.test(query);
    const searchQuery = isUrl ? query : `ytsearch:${query}`;

    const result = await manager.search(searchQuery);

    const tracks = [];
    if (result?.tracks?.length) {
      for (const track of result.tracks) {
        tracks.push({
          encoded: track.encoded,
          title: track.title,
          author: track.author,
          duration: track.duration,
          uri: track.uri,
          artworkUrl: track.artworkUrl || null,
          sourceName: track.sourceName,
        });
      }
    }

    res.json({
      query,
      tracks,
      count: tracks.length,
      source: result.loadType || 'unknown',
    });
  } catch (err) {
    errosRegistrados++;
    console.log('⚠️ Falha na busca:', err.message);
    res.status(500).json({ error: err.message || 'Erro na busca' });
  }
});

// Proxy de stream (resolve YouTube via ytdl-core)
app.get('/api/stream', async (req, res) => {
  const videoUrl = req.query.url;
  if (!videoUrl) {
    return res.status(400).json({ error: 'URL obrigatória (?url=...)' });
  }

  try {
    const info = await ytdl.getInfo(videoUrl);
    const audioFormat = ytdl.chooseFormat(info.formats, { quality: 'lowestaudio', filter: 'audioonly' });
    if (!audioFormat) {
      throw new Error('Nenhum formato de áudio encontrado');
    }

    const stream = ytdl(videoUrl, {
      quality: 'lowestaudio',
      filter: 'audioonly',
      highWaterMark: 1 << 25,
    });

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-cache');

    stream.on('error', (err) => {
      console.error('Stream error:', err.message);
      if (!res.headersSent) res.status(500).end();
    });

    stream.pipe(res);
  } catch (err) {
    console.error('Stream error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Info de track (decoded)
app.get('/api/track', async (req, res) => {
  const encoded = req.query.encoded;
  if (!encoded) {
    return res.status(400).json({ error: 'encoded obrigatório' });
  }

  try {
    // O magmastream não tem decodificar direto via API, usamos o Lavalink REST
    const url = `${LAVALINK_SECURE ? 'https' : 'http'}://${LAVALINK_HOST}:${LAVALINK_PORT}/v4/decodetrack?encodedTrack=${encodeURIComponent(encoded)}`;
    const fetch = await import('node-fetch');
    const response = await fetch.default(url, {
      headers: { Authorization: LAVALINK_PASSWORD },
    });
    const data = await response.json();
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Iniciar servidor
app.listen(PORT, () => {
  console.log(`🌐 LomaTunes Backend: http://localhost:${PORT}`);
  console.log(`🔗 Lavalink: ${LAVALINK_HOST}:${LAVALINK_PORT} (SSL: ${LAVALINK_SECURE})`);
});

// ==========================
// FUNÇÕES AUXILIARES (BACKEND)
// ==========================

async function checkLogin(userId) {
  try {
    const docRef = doc(db, 'sessoes', userId);
    const docSnap = await getDoc(docRef);
    return docSnap.exists();
  } catch (err) {
    console.error('Erro ao verificar login:', err);
    return false;
  }
}

async function searchTrack(query) {
  try {
    const res = await manager.search(query);
    return res?.tracks?.length ? res.tracks[0] : null;
  } catch (err) {
    console.log(`⚠️ Falha na busca: ${err.message}`);
    return null;
  }
}

// ==========================
// ANTI CRASH
// ==========================
process.on('unhandledRejection', (err) => {
  errosRegistrados++;
  console.log('UNHANDLED REJECTION:', err);
});

process.on('uncaughtException', (err) => {
  errosRegistrados++;
  console.log('UNCAUGHT EXCEPTION:', err);
});
