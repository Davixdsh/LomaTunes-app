require('dotenv').config();
const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(express.json());

// ==========================
// CHECK COOKIES
// ==========================
function cookiesExist() {
  return fs.existsSync('./cookies.txt');
}

if (!cookiesExist()) {
  console.log('⚠️ cookies não encontrados, execute login-youtube.js');
}

// ==========================
// CACHE SIMPLES
// ==========================
const cache = new Map();

// ==========================
// HEALTH CHECK
// ==========================
app.get('/', (req, res) => {
  res.json({
    status: 'yt-dlp server online',
    cacheSize: cache.size
  });
});

// ==========================
// SEARCH
// ==========================
app.get('/search', (req, res) => {
  const q = req.query.q;
  if (!q) return res.status(400).json({ error: 'q obrigatório' });

  if (cache.has(`search:${q}`)) {
    return res.json(cache.get(`search:${q}`));
  }

  const yt = spawn('yt-dlp', [
    `ytsearch15:${q}`,
    '--flat-playlist',
    '--dump-json',
    '--no-warnings',
    '--user-agent',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    '--extractor-args',
    'youtube:player_client=android,web'
  ]);

  let output = '';
  let error = '';

  yt.stdout.on('data', d => output += d.toString());
  yt.stderr.on('data', d => error += d.toString());

  yt.on('close', (code) => {
    if (code !== 0) {
      return res.status(500).json({
        error: 'yt-dlp falhou',
        details: error
      });
    }

    try {
      const lines = output.split('\n').filter(Boolean);

      const tracks = lines.map(l => JSON.parse(l)).map(v => ({
        encoded: v.id,
        title: v.title,
        author: v.uploader || v.channel || 'YouTube',
        duration: (v.duration || 0) * 1000,
        uri: `https://www.youtube.com/watch?v=${v.id}`,
        artworkUrl: v.thumbnails?.at(-1)?.url || null,
        sourceName: 'youtube'
      }));

      const resultData = {
        query: q,
        tracks,
        count: tracks.length,
        source: 'yt-dlp'
      };

      cache.set(`search:${q}`, resultData);
      setTimeout(() => cache.delete(`search:${q}`), 10 * 60 * 1000);

      res.json(resultData);

    } catch (e) {
      res.status(500).json({
        error: 'falha no parse JSON',
        details: e.message
      });
    }
  });
});

// ==========================
// STREAM (VIDEO / AUDIO)
// ==========================
app.post('/stream', (req, res) => {
  const { url, type } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'url obrigatória' });
  }

  const mode = type === 'video' ? 'video' : 'audio';

  const format = mode === 'video'
    ? 'best[ext=mp4]/best'
    : 'bestaudio/best';

  console.log(`🎧 Extraindo ${mode}: ${url}`);

  const yt = spawn('yt-dlp', [
    '-f', format,
    '-g',
    '--no-warnings',
    '--no-check-certificate',
    '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    '--extractor-args', 'youtube:player_client=android,web,ios',
    '--geo-bypass',
    '--force-ipv4',
    url
  ]);

  let output = '';
  let error = '';

  yt.stdout.on('data', d => output += d.toString());
  yt.stderr.on('data', d => error += d.toString());

  yt.on('close', (code) => {
  if (code !== 0) {
    console.error('❌ yt-dlp error:', error);

    return res.status(500).json({
      error: 'Falha ao extrair stream',
      details: error
    });
  }

  const urls = output
    .split('\n')
    .map(u => u.trim())
    .filter(u => u.startsWith('http'));

  if (!urls.length) {
    return res.status(500).json({
      error: 'Nenhuma URL encontrada',
      details: error
    });
  }

  console.log('\n==============================');
  console.log(`✅ Stream OK (${mode})`);
  console.log('📺 URL do vídeo original:', url);
  console.log('🔗 Links de mídia encontrados:');

  urls.forEach((link, index) => {
    console.log(`[${index + 1}] ${link}`);
  });

  console.log('==============================\n');

  return res.json({
    url: urls[0],
    urls
  });

  });
});

// ==========================
// START SERVER
// ==========================
app.listen(PORT, () => {
  console.log(`🚀 Servidor yt-dlp rodando na porta ${PORT}`);
});
