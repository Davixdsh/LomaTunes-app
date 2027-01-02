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

/**
 * Local + YouTube history merged, newest first, no duplicates.
 * The same slot can arrive as the audio id locally and the clip
 * id from the account (or vice versa): those are one entry, and
 * identity fields merge instead of the poorer local copy
 * shadowing the account's type/counterpart/mode (audit item 3).
 */
function dedupeSongs(localHistory, youtubeHistory) {
  const byKey = new Map();
  const songs = [];
  const pairKeys = (track) => [
    trackKey(track),
    String(track?.clipVideoId || ''),
    String(track?.audioVideoId || ''),
    String(track?.counterpart?.videoId || ''),
  ].filter(Boolean);
  const identityFields = ['musicVideoType', 'videoType', 'counterpart',
    'playedMediaType', 'clipVideoId', 'audioVideoId', 'resultType'];
  const fillMissing = (entry, track) => {
    // Fill only what the more recent copy lacks; never
    // overwrite a recorded mode/identity with an unrecorded
    // or older one.
    for (const field of identityFields) {
      if (!entry[field] && track[field]) entry[field] = track[field];
    }
  };
  // Recency order across BOTH lists: each list is newest
  // first, so interleave by rank (local wins a tie) and let
  // a real playedAt timestamp break rank order when both
  // copies carry one. Concatenating local-then-account put
  // every local entry ahead of a newer account play and let
  // the older copy's mode win the merge.
  const ranked = [];
  const local = localHistory || [];
  const account = youtubeHistory || [];
  for (let i = 0; i < Math.max(local.length, account.length); i += 1) {
    if (local[i]) ranked.push({ track: local[i], rank: i, source: 0 });
    if (account[i]) ranked.push({ track: account[i], rank: i, source: 1 });
  }
  ranked.sort((a, b) => {
    const aAt = Number(a.track?.playedAt) || 0;
    const bAt = Number(b.track?.playedAt) || 0;
    if (aAt && bAt && aAt !== bAt) return bAt - aAt;
    return a.rank - b.rank || a.source - b.source;
  });
  for (const { track } of ranked) {
    if (!track?.title) continue;
    const keys = pairKeys(track);
    if (!keys.length) continue;
    // Bridge merge: one copy can link TWO existing entries
    // (audio-id entry + clip-id entry, bridged by a copy
    // carrying both ids). Merge every matched entry into the
    // earliest (most recent) one and drop the rest, instead
    // of leaving the second entry as a duplicate.
    const matched = [...new Set(
      keys.map((key) => byKey.get(key)).filter(Boolean))];
    if (!matched.length) {
      const entry = { ...track };
      songs.push(entry);
      keys.forEach((key) => byKey.set(key, entry));
      continue;
    }
    const entry = matched[0];
    for (const other of matched.slice(1)) {
      fillMissing(entry, other);
      const at = songs.indexOf(other);
      if (at >= 0) songs.splice(at, 1);
      for (const [key, value] of byKey) {
        if (value === other) byKey.set(key, entry);
      }
    }
    fillMissing(entry, track);
    keys.forEach((key) => byKey.set(key, entry));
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
