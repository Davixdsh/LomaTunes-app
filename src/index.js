require('dotenv').config();

// ==========================
// IMPORTS (LIMPO)
// ==========================
const express = require('express');
const path = require('path');

let db = null;
let firebaseApp = null;

// ==========================
// FIREBASE
// ==========================
try {
  if (process.env.FIREBASE_API_KEY) {
    const { initializeApp } = require('firebase/app');
    const { getFirestore } = require('firebase/firestore');

    firebaseApp = initializeApp({
      apiKey: process.env.FIREBASE_API_KEY,
      authDomain: process.env.FIREBASE_AUTH_DOMAIN,
      projectId: process.env.FIREBASE_PROJECT_ID,
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
      messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
      appId: process.env.FIREBASE_APP_ID,
    });

    db = getFirestore(firebaseApp);
    console.log('✅ Firebase inicializado');
  } else {
    console.log('⚠️ Firebase desativado (Faltam credenciais no .env)');
  }
} catch (e) {
  console.log('⚠️ Erro Firebase:', e.message);
}

// ==========================
// VERIFICAÇÃO DE AMBIENTE
// ==========================
if (!process.env.YTDLP_SERVER) {
  console.log('⚠️ AVISO CRÍTICO: Variável YTDLP_SERVER não definida no .env!');
}

// ==========================
// EXPRESS CONFIG
// ==========================
const app = express();
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  next();
});

app.use(express.json());
app.use(express.static(path.join(__dirname)));

app.get('/', (req, res) => {
  res.send('🎵 LomaTunes Backend (Ponte yt-dlp ativa)');
});

// ==========================
// HEALTH CHECK
// ==========================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'API_ONLINE_YTDLP',
    ytdlp_server: process.env.YTDLP_SERVER || 'NÃO CONFIGURADO',
    firebase: db ? 'ONLINE' : 'OFFLINE',
    ram: `${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
    uptime: process.uptime(),
  });
});

// ==========================
// SEARCH (ENCAMINHA PARA YT-DLP)
// ==========================
app.get('/api/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'q obrigatório' });
  if (!process.env.YTDLP_SERVER) return res.status(500).json({ error: 'Servidor yt-dlp não configurado no backend' });

  try {
    const response = await fetch(`${process.env.YTDLP_SERVER}/search?q=${encodeURIComponent(query)}`);
    if (!response.ok) throw new Error(`Erro no servidor yt-dlp: ${response.status}`);
    
    // Retorna exatamente o JSON recebido (Regra 4)
    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.error('❌ Erro na busca:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================
// STREAM (PONTE DE REDIRECIONAMENTO)
// ==========================
app.get('/api/stream', async (req, res) => {
  const url = req.query.url;
  const type = req.query.type || 'audio';

  if (!url) return res.status(400).json({ error: 'URL obrigatória' });
  if (!process.env.YTDLP_SERVER) {
    return res.status(500).json({ error: 'Servidor yt-dlp não configurado' });
  }

  try {
    console.log(`🎧 yt-dlp request: ${type} → ${url}`);

    const response = await fetch(`${process.env.YTDLP_SERVER}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, type })
    });

    if (!response.ok) {
      throw new Error(`yt-dlp server error: ${response.status}`);
    }

    const data = await response.json();

    if (!data.url) {
      return res.status(500).json({ error: 'yt-dlp não retornou URL' });
    }

    console.log('✅ Stream recebido do yt-dlp, iniciando proxy...');

    // 🔥 AQUI está a correção principal (NÃO usar redirect)
    const stream = await fetch(data.url);

    if (!stream.ok) {
      throw new Error('Falha ao acessar stream direto');
    }

    res.setHeader(
      'Content-Type',
      stream.headers.get('content-type') || 'audio/mpeg'
    );

    res.setHeader('Accept-Ranges', 'bytes');

    // 🔥 STREAM REAL (funciona em qualquer player)
    stream.body.pipe(res);

  } catch (err) {
    console.error('❌ stream error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================
// FIREBASE: Most Played
// ==========================
app.get('/api/most-played', async (req, res) => {
  if (!db) return res.json({ tracks: [], count: 0 });

  const userId = req.query.userId;
  if (!userId) return res.status(400).json({ error: 'userId obrigatório' });

  try {
    const { collection, getDocs, query, where, orderBy, limit } = require('firebase/firestore');
    const colRef = collection(db, 'users', String(userId), 'Most played songs');
    const q = query(colRef, where('count', '>=', 3), orderBy('count', 'desc'), limit(20));
    const snap = await getDocs(q);

    const tracks = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      tracks.push({
        id: docSnap.id,
        title: data.title,
        artist: data.artist || '',
        artworkUrl: data.artworkUrl || '',
        count: data.count || 0,
      });
    });

    res.json({ tracks, count: tracks.length });
  } catch (err) {
    console.error('Most-played error:', err.message);
    res.status(500).json({ error: err.message });
  }
}); 

// ==========================
// FIREBASE: Meu Mix
// ==========================
app.get('/api/my-mix', async (req, res) => {
  if (!db) return res.json({ artists: [], count: 0 });

  const userId = req.query.userId;
  if (!userId) return res.status(400).json({ error: 'userId obrigatório' });

  try {
    const { collection, getDocs, query, where, orderBy } = require('firebase/firestore');
    const colRef = collection(db, 'users', String(userId), 'Most played songs');
    const q = query(colRef, where('count', '>=', 1), orderBy('count', 'desc'));
    const snap = await getDocs(q);

    const artistMap = new Map();
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      const artist = data.artist || 'Desconhecido';

      if (!artistMap.has(artist)) {
        artistMap.set(artist, { artist, tracks: [], totalCount: 0 });
      }

      const entry = artistMap.get(artist);
      entry.tracks.push({
        title: data.title,
        count: data.count,
        artworkUrl: data.artworkUrl || '',
      });
      entry.totalCount += data.count || 0;
    });

    const artists = Array.from(artistMap.values());
    for (let i = artists.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [artists[i], artists[j]] = [artists[j], artists[i]];
    }

    const result = artists.slice(0, 10).map((a) => ({
      artist: a.artist,
      trackCount: a.tracks.length,
      totalPlays: a.totalCount,
      artworkUrl: a.tracks[0]?.artworkUrl || '',
    }));

    res.json({ artists: result, count: result.length });
  } catch (err) {
    console.error('My-mix error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ==========================
// START DO SERVIDOR
// ==========================
app.listen(PORT, () => {
  console.log(`🌐 Backend Principal rodando: http://localhost:${PORT}`);
  console.log(`🔥 Arquitetura: Servidor de Ponte Leve (Proxy/Redirect)`);
  console.log(`🔗 Servidor yt-dlp alvo: ${process.env.YTDLP_SERVER || 'NÃO CONFIGURADO'}`);
});
