const audio = document.getElementById('audio'); // Agora aponta para a tag <video>
const results = document.getElementById('results');
const searchBtn = document.getElementById('searchBtn');
const searchInput = document.getElementById('searchInput');
const playBtn = document.getElementById('playBtn');
const playIcon = document.getElementById('playIcon');
const pauseIcon = document.getElementById('pauseIcon');
const progress = document.getElementById('progress');
const curTimeEl = document.getElementById('curTime');
const durTimeEl = document.getElementById('durTime');
const npTitle = document.getElementById('npTitle');
const npAuthor = document.getElementById('npAuthor');
const npSource = document.getElementById('npSource');
const emptyState = document.getElementById('emptyState');
const nowPlaying = document.getElementById('nowPlaying');
const queueArea = document.getElementById('queueArea');
const queueList = document.getElementById('queueList');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');

let searchResults = [];
let queue = [];
let currentIndex = -1;
let isPlaying = false;

// URL DO SEU NOVO BACKEND PRINCIPAL (A PONTE)
const API_BASE = window.location.origin.includes('localhost')
  ? 'http://localhost:3000'
  : 'https://lavalink-do-bot-discord-crbo.onrender.com';

// Verificar status do novo backend
async function checkHealth() {
  try {
    const res = await fetch(API_BASE + '/api/health');
    const data = await res.json();
    if (data.status === 'API_ONLINE_YTDLP') {
      if (data.ytdlp_server !== 'NÃO CONFIGURADO') {
        statusDot.className = 'status-dot online';
        statusText.textContent = 'Servidor Online';
      } else {
        statusDot.className = 'status-dot offline';
        statusText.textContent = 'Erro no Servidor Alvo';
      }
    } else {
      statusDot.className = 'status-dot offline';
      statusText.textContent = 'Backend Offline';
    }
  } catch {
    statusDot.className = 'status-dot offline';
    statusText.textContent = 'Backend Inacessível';
  }
}
setInterval(checkHealth, 10000);
checkHealth();

async function search() {
  const q = searchInput.value.trim();
  if (!q) return;

  searchBtn.disabled = true;
  results.innerHTML = '<div class="loading"><div class="spinner"></div>Buscando...</div>';

  try {
    const res = await fetch(API_BASE + '/api/search?q=' + encodeURIComponent(q));
    const data = await res.json();
    searchResults = data.tracks || [];
    renderResults();
  } catch (err) {
    results.innerHTML = '<div class="empty"><h3>Erro na busca</h3><p>' + escapeHtml(err.message) + '</p></div>';
  } finally {
    searchBtn.disabled = false;
  }
}

function renderResults() {
  if (!searchResults.length) {
    results.innerHTML = '<div class="empty"><h3>Nenhum resultado</h3><p>Tente outra busca</p></div>';
    return;
  }
  results.innerHTML = '';
  searchResults.forEach((t) => {
    const div = document.createElement('div');
    div.className = 'result-track';
    div.innerHTML = `
      <div class="result-thumb">${t.artworkUrl ? `<img src="${escapeHtml(t.artworkUrl)}" alt="">` : '♪'}</div>
      <div class="result-info">
        <div class="result-title">${escapeHtml(t.title)}</div>
        <div class="result-author">${escapeHtml(t.author)}</div>
      </div>
      <div class="result-duration">${formatTime(t.duration)}</div>
    `;
    div.onclick = () => playTrack(t);
    div.oncontextmenu = (e) => { e.preventDefault(); addToQueue(t); };
    results.appendChild(div);
  });
}

function playTrack(track) {
  if (track) {
    const idx = queue.findIndex(q => q.uri === track.uri);
    if (idx === -1) {
      queue.push(track);
      currentIndex = queue.length - 1;
    } else {
      currentIndex = idx;
    }
  }
  loadAndPlay();
}

function addToQueue(track) {
  queue.push(track);
  renderQueue();
  if (currentIndex === -1) {
    currentIndex = 0;
    loadAndPlay();
  }
}

function loadAndPlay() {
  if (currentIndex < 0 || currentIndex >= queue.length) return;
  const track = queue[currentIndex];

  const mediaTypeSelect = document.getElementById('mediaType');
  const type = mediaTypeSelect ? mediaTypeSelect.value : 'audio';

  emptyState.style.display = 'none';
  nowPlaying.classList.add('show');

  npTitle.textContent = track.title;
  npAuthor.textContent = track.author;
  npSource.textContent = track.sourceName || 'youtube';

  const coverImage = document.getElementById('coverImage');
  const videoPlayer = document.getElementById('audio');

  // Lógica de alternar entre Capa de Áudio e Video
  if (type === 'video') {
    coverImage.style.display = 'none';
    videoPlayer.style.display = 'block';
  } else {
    coverImage.style.display = 'block';
    videoPlayer.style.display = 'none';
    coverImage.innerHTML = track.artworkUrl
      ? `<img src="${escapeHtml(track.artworkUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:16px;">`
      : '<div class="np-cover-placeholder">♪</div>';
  }

  // Passa URL e TIPO para o backend
  audio.src = API_BASE + '/api/stream?url=' + encodeURIComponent(track.uri) + '&type=' + type;
  audio.load();
  playAudio();
  renderQueue();

  reportPlay(track);
}

function reportPlay(track) {
  try {
    const userId = localStorage.getItem('loma_user_id') || generateUserId();
    fetch(API_BASE + '/api/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: userId,
        trackTitle: track.title,
        artist: track.author,
        artworkUrl: track.artworkUrl || '',
      }),
    }).catch(() => {});
  } catch (e) {}
}

function generateUserId() {
  const id = 'usr_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
  localStorage.setItem('loma_user_id', id);
  return id;
}

function renderQueue() {
  if (queue.length <= 1) {
    queueArea.style.display = 'none';
    return;
  }
  queueArea.style.display = 'block';
  queueList.innerHTML = '';
  queue.forEach((t, i) => {
    const div = document.createElement('div');
    div.className = 'queue-item' + (i === currentIndex ? ' playing' : '');
    div.innerHTML = `
      <div class="queue-item-title">${escapeHtml(t.title)}</div>
      <div class="queue-item-author">${escapeHtml(t.author)}</div>
      <button onclick="event.stopPropagation();removeFromQueue(${i})" title="Remover">×</button>
    `;
    div.onclick = () => { currentIndex = i; loadAndPlay(); };
    queueList.appendChild(div);
  });
}

function removeFromQueue(idx) {
  if (idx === currentIndex) {
    pauseAudio();
    audio.src = '';
  }
  queue.splice(idx, 1);
  if (currentIndex >= idx) currentIndex--;
  if (currentIndex < 0 && queue.length > 0) currentIndex = 0;
  if (queue.length === 0) {
    currentIndex = -1;
    emptyState.style.display = 'block';
    nowPlaying.classList.remove('show');
    npTitle.textContent = '—';
    npAuthor.textContent = 'Selecione uma música';
    npSource.textContent = '';
    document.getElementById('coverImage').innerHTML = '<div class="np-cover-placeholder">♪</div>';
    document.getElementById('audio').style.display = 'none';
    document.getElementById('coverImage').style.display = 'block';
  } else {
    loadAndPlay();
  }
  renderQueue();
}

function togglePlay() {
  if (!audio.src) return;
  if (audio.paused) playAudio(); else pauseAudio();
}

function playAudio() {
  audio.play().then(() => {
    isPlaying = true;
    playIcon.style.display = 'none';
    pauseIcon.style.display = 'block';
  }).catch(() => {});
}

function pauseAudio() {
  audio.pause();
  isPlaying = false;
  playIcon.style.display = 'block';
  pauseIcon.style.display = 'none';
}

function next() {
  if (queue.length === 0) return;
  currentIndex = (currentIndex + 1) % queue.length;
  loadAndPlay();
}

function prev() {
  if (queue.length === 0) return;
  currentIndex = (currentIndex - 1 + queue.length) % queue.length;
  loadAndPlay();
}

function seek(val) {
  if (audio.duration) audio.currentTime = (val / 100) * audio.duration;
}

function setVolume(v) {
  audio.volume = v;
  audio.muted = false;
}

function toggleMute() {
  audio.muted = !audio.muted;
}

function formatTime(ms) {
  if (!ms || !isFinite(ms)) return '0:00';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text || '';
  return div.innerHTML;
}

function toggleSidebar() {
  document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('overlay').classList.toggle('show');
}

// Event listeners do áudio
audio.addEventListener('timeupdate', () => {
  if (audio.duration) {
    progress.value = (audio.currentTime / audio.duration) * 100;
    curTimeEl.textContent = formatTime(audio.currentTime * 1000);
    durTimeEl.textContent = formatTime(audio.duration * 1000);
  }
});

audio.addEventListener('loadedmetadata', () => {
  durTimeEl.textContent = formatTime(audio.duration * 1000);
});

audio.addEventListener('ended', () => next());

// Busca automática por URL
const urlParams = new URLSearchParams(window.location.search);
const autoQuery = urlParams.get('q');
if (autoQuery) {
  searchInput.value = autoQuery;
  search();
}
