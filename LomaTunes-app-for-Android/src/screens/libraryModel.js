'use strict';
/**
 * Library model (pure, unit-testable): the YouTube Music-style
 * filter chips and the cards derived from data the app already has
 * (local/YouTube playlists, playback history, profiles). Nothing is
 * invented: albums only appear when a history track carries an
 * album, podcasts have no source yet and stay honestly empty.
 */
const LIBRARY_FILTERS = [
  { id: 'playlists', label: 'Playlists' },
  { id: 'songs', label: 'Músicas' },
  { id: 'albums', label: 'Álbuns' },
  { id: 'artists', label: 'Artistas' },
  { id: 'profiles', label: 'Perfis' },
  { id: 'podcasts', label: 'Podcasts' },
];

function trackKey(track) {
  return String(track?.videoId || track?.id || '');
}

function artworkOf(track) {
  return track?.artworkUrl || track?.thumbnail || null;
}

/** Local + YouTube history merged, newest first, no duplicates. */
function dedupeSongs(localHistory, youtubeHistory) {
  const seen = new Set();
  const songs = [];
  for (const track of [...(localHistory || []), ...(youtubeHistory || [])]) {
    const key = trackKey(track);
    if (!key || seen.has(key) || !track?.title) continue;
    seen.add(key);
    songs.push(track);
  }
  return songs;
}

/** Most listened artists from history, with play counts. */
function deriveArtists(songs) {
  const byName = new Map();
  (songs || []).forEach((track, index) => {
    const name = String(track?.artist || '').trim();
    if (!name || /^(desconhecido|unknown)$/i.test(name)) return;
    const key = name.toLowerCase();
    const entry = byName.get(key) || {
      kind: 'artist', id: `artist:${key}`, name, title: name,
      plays: 0, artworkUrl: null, browseId: '', recentIndex: index,
    };
    entry.plays += 1;
    // Never the song cover (Davi 2026-12-26): the artist photo is
    // resolved from YouTube by Library; until then placeholder.
    if (!entry.browseId) {
      entry.browseId = String(
        (track?.artists || []).find((a) =>
          String(a?.name || '').toLowerCase() === key)?.browseId
        || (String(track?.artist || '').trim().toLowerCase() === key
          ? track?.artistBrowseId : '')
        || '');
    }
    entry.recentIndex = Math.min(entry.recentIndex, index);
    byName.set(key, entry);
  });
  return [...byName.values()]
    .sort((a, b) => b.plays - a.plays || a.recentIndex - b.recentIndex);
}

/** Albums only from tracks that really carry an album name. */
function deriveAlbums(songs) {
  const byKey = new Map();
  (songs || []).forEach((track, index) => {
    const album = String(track?.album?.name || track?.album || '').trim();
    if (!album) return;
    const artist = String(track?.artist || '').trim();
    const key = `${album.toLowerCase()}|${artist.toLowerCase()}`;
    const entry = byKey.get(key) || {
      kind: 'album', id: `album:${key}`, name: album, title: album,
      artist, plays: 0, artworkUrl: artworkOf(track), recentIndex: index,
      firstTrack: track,
    };
    entry.plays += 1;
    byKey.set(key, entry);
  });
  return [...byKey.values()]
    .sort((a, b) => b.plays - a.plays || a.recentIndex - b.recentIndex);
}

/** 'recent' keeps derivation order; 'name' sorts A-Z by title. */
function sortCards(cards, sortMode) {
  const list = [...(cards || [])];
  if (sortMode === 'name') {
    list.sort((a, b) => String(a.title || a.name || '')
      .localeCompare(String(b.title || b.name || ''), 'pt-BR'));
  }
  return list;
}

module.exports = {
  LIBRARY_FILTERS, dedupeSongs, deriveArtists, deriveAlbums, sortCards,
};
