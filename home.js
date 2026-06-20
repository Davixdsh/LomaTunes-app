// ==========================
// CONFIGURAÇÃO
// ==========================
const API_BASE = window.location.origin.includes('localhost')
  ? window.location.origin
  : 'https://lavalink-do-bot-discord-q8a0.onrender.com';
const LAVALINK_URL = 'https://lavalink-do-bot-discord-q8a0.onrender.com';
const PASSWORD = 'senha123';

async function testarBusca() {
  try {
    const res = await fetch(
      `${LAVALINK_URL}/v4/loadtracks?identifier=${encodeURIComponent('ytsearch:STRAY KIDS')}`,
      {
        headers: {
          Authorization: PASSWORD
        }
      }
    );

    const data = await res.json();

    console.log('STATUS:', res.status);
    console.log('RESULTADO:', data);

    alert(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(err);
    alert(err.message);
  }
}

testarBusca();
// ==========================
// USER ID
// ==========================
function getUserId() {
  let id = localStorage.getItem('loma_user_id');
  if (!id) {
    id = 'usr_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
    localStorage.setItem('loma_user_id', id);
  }
  return id;
}

const userId = getUserId();

// ==========================
// SAUDAÇÃO HORÁRIA
// ==========================
function updateGreeting() {
  const now = new Date();
  const hour = now.getHours();
  const minute = now.getMinutes();
  const timeVal = hour + minute / 60;

  let greeting = '';
  if (timeVal >= 0 && timeVal < 5.5) {
    greeting = 'Boa madrugada';
  } else if (timeVal >= 5.5 && timeVal < 12) {
    greeting = 'Bom dia';
  } else if (timeVal >= 12 && timeVal < 17.5) {
    greeting = 'Boa tarde';
  } else {
    greeting = 'Boa noite';
  }

  document.getElementById('greeting').innerHTML =
    `${greeting}<span>.</span> Descubra sua música.`;
}

updateGreeting();

// ==========================
// MOST PLAYED
// ==========================
async function loadMostPlayed() {
  const container = document.getElementById('mostPlayedContainer');

  try {
    const res = await fetch(`${API_BASE}/api/most-played?userId=${encodeURIComponent(userId)}`);
    if (!res.ok) throw new Error('Erro na API');
    const data = await res.json();

    if (!data.tracks || data.tracks.length === 0) {
      container.innerHTML = '<div class="empty-text">Toque algumas músicas no Player para ver suas mais tocadas aqui.</div>';
      return;
    }

    container.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'most-played-grid';

    data.tracks.forEach((t) => {
      const card = document.createElement('div');
      card.className = 'song-card';
      card.innerHTML = `
        <div class="song-card-img">${t.artworkUrl ? `<img src="${escapeHtml(t.artworkUrl)}" alt="">` : '♪'}</div>
        <div class="song-card-info">
          <div class="song-card-title">${escapeHtml(t.title)}</div>
          <div class="song-card-count">${t.count} plays · ${escapeHtml(t.artist || '')}</div>
        </div>
      `;
      card.onclick = () => {
        window.location.href = 'player-music.html?q=' + encodeURIComponent(t.title + ' ' + (t.artist || ''));
      };
      grid.appendChild(card);
    });

    container.appendChild(grid);
  } catch (err) {
    console.error('Most played error:', err);
    container.innerHTML = '<div class="empty-text">Não foi possível carregar suas músicas. Toque algumas no Player primeiro.</div>';
  }
}

// ==========================
// MEU MIX
// ==========================
async function loadMix() {
  const container = document.getElementById('mixContainer');

  try {
    const res = await fetch(`${API_BASE}/api/my-mix?userId=${encodeURIComponent(userId)}`);
    if (!res.ok) throw new Error('Erro na API');
    const data = await res.json();

    if (!data.artists || data.artists.length === 0) {
      container.innerHTML = '<div class="empty-text">Toque músicas de vários artistas para criar seu Mix.</div>';
      return;
    }

    container.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'mix-grid';

    data.artists.forEach((a) => {
      const card = document.createElement('div');
      card.className = 'mix-card';
      card.innerHTML = `
        <div class="mix-img">${a.artworkUrl ? `<img src="${escapeHtml(a.artworkUrl)}" alt="">` : '♪'}</div>
        <div class="mix-info">
          <div class="mix-artist">${escapeHtml(a.artist)}</div>
          <div class="mix-count">${a.trackCount} música(s) · ${a.totalPlays} plays</div>
        </div>
      `;
      card.onclick = () => {
        window.location.href = 'player-music.html?q=' + encodeURIComponent(a.artist);
      };
      grid.appendChild(card);
    });

    container.appendChild(grid);
  } catch (err) {
    console.error('Mix error:', err);
    container.innerHTML = '<div class="empty-text">Não foi possível carregar seu Mix. Toque algumas músicas primeiro.</div>';
  }
}

// ==========================
// HELPERS
// ==========================
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text || '';
  return div.innerHTML;
}

// ==========================
// INICIAR
// ==========================
loadMostPlayed();
loadMix();
