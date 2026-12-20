import { ensurePreferencesSession, initializeFirebase } from '../config/firebase';
import { getVideoId, cleanArtistName } from './artistService';
import { fetchLyricsForTrack, romanizeLyricsData } from './lyricsService';
import { getHistory, getMostPlayed, getPlaylists, getPlaylistTracks } from './musicService';
import { getCurrentUser } from './userService';
import { buildAutomaticQueue } from './recommendationService';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function utf8Length(text) {
  let size = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    size += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return size;
}

function compact(raw, maxBytes) {
  const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  let size = 0;
  let result = '';
  for (const char of text) {
    size += utf8Length(char);
    if (size > maxBytes) break;
    result += char;
  }
  return result.trimEnd();
}

export function toBoxTrack(item) {
  const id = VIDEO_ID.test(item?.videoId ?? '') ? item.videoId : getVideoId(item);
  if (!VIDEO_ID.test(id ?? '')) return null;
  return { id, title: compact(item.title, 96) || 'Sem título', artist: compact(cleanArtistName(item.artist), 80) };
}

function tracksForBox(list) {
  const unique = new Map();
  for (const item of list ?? []) {
    const track = toBoxTrack(item);
    if (track && !unique.has(track.id)) unique.set(track.id, track);
  }
  return [...unique.values()];
}

function revision(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${(hash >>> 0).toString(16)}-${text.length.toString(16)}`;
}

export async function loadBoxCatalog(previous) {
  const { auth } = initializeFirebase();
  const empty = { profile: { name: 'Convidado', guest: true }, mostPlayed: [], history: [], mix: [], playlists: [] };
  if (!auth) return { data: empty, revision: revision(JSON.stringify(empty)) };

  const session = await ensurePreferencesSession();
  const user = await getCurrentUser();
  if (session.uid !== user.uid) return null;
  const retained = previous?.uid === user.uid ? previous : null;
  const [mostResult, historyResult, playlistResult] = await Promise.all([
    getMostPlayed(user.uid), getHistory(user.uid), getPlaylists(user.uid, 12),
  ]);
  const mostPlayed = mostResult.error ? retained?.data.mostPlayed ?? [] : tracksForBox(mostResult.tracks?.slice(0, 10));
  const history = historyResult.error ? retained?.data.history ?? [] : tracksForBox(historyResult.history?.slice(0, 16));
  const mix = [...new Set([...mostPlayed, ...history].map(track => track.artist).filter(Boolean))].slice(0, 8);
  let playlists = retained?.playlists ?? [];
  let complete = !(mostResult.error || mostResult.offline || historyResult.error || historyResult.offline || playlistResult.error);
  if (!playlistResult.error) {
    playlists = await Promise.all(playlistResult.playlists.map(async (playlist) => {
      const { tracks, error } = await getPlaylistTracks(user.uid, playlist.id, 15);
      if (error) complete = false;
      const old = retained?.playlists.find(item => item.id === playlist.id);
      return {
        id: playlist.id,
        name: compact(playlist.name, 80) || 'Playlist',
        tracks: error ? old?.tracks ?? [] : tracksForBox(tracks),
      };
    }));
  }
  if (auth.currentUser?.uid !== user.uid) return null;
  const data = {
    profile: {
      name: user.isAnonymous ? 'Convidado' : compact(user.displayName, 72) || 'Usuário',
      guest: user.isAnonymous,
      plays: mostResult.error ? retained?.data.profile.plays : mostResult.tracks?.reduce(
        (total, track) => total + (Number(track.count) || 0), 0,
      ),
      mostPlayedCount: mostResult.error ? retained?.data.profile.mostPlayedCount : mostResult.count,
      historyCount: historyResult.error ? retained?.data.profile.historyCount : historyResult.count,
    },
    mostPlayed,
    history,
    mix,
    playlists: playlists.map(({ name, tracks }) => ({ name, tracks: [...tracks] })),
  };
  let serialized = JSON.stringify(data);
  // Preserve the playlist names if escaped characters make the packet too large.
  while (utf8Length(serialized) > 62 * 1024) {
    const longest = data.playlists.reduce((largest, item) =>
      item.tracks.length > largest.tracks.length ? item : largest);
    longest.tracks.pop();
    serialized = JSON.stringify(data);
  }
  return { uid: user.uid, playlists, data, complete, revision: revision(serialized) };
}

export function catalogPacket(catalog) {
  return JSON.stringify({ revision: catalog.revision, ...catalog.data });
}

export async function loadBoxRecommendations(track, userId) {
  const result = await buildAutomaticQueue({
    ...track, videoId: track.id, uri: `https://www.youtube.com/watch?v=${track.id}`,
  }, { userId, maxResults: 10 });
  return tracksForBox(result.tracks).filter(item => item.id !== track.id).slice(0, 10);
}

export async function loadBoxLyrics(track) {
  initializeFirebase();
  const result = await fetchLyricsForTrack({
    ...track, videoId: track.id, uri: `https://www.youtube.com/watch?v=${track.id}`,
  });
  if (!result.ok) return result.status === 'unavailable' ? { id: track.id, unavailable: true } : null;
  const data = result.data;
  const timed = !!(data.synced && data.lines?.length);
  const source = timed ? data.lines : String(data.plainText ?? '').split(/\r?\n/).map(text => ({ text }));
  // The box source has Latin characters. The app keeps the original lyrics.
  const romanized = await romanizeLyricsData(data);
  const lines = [];
  let bytes = 96;
  for (const [index, line] of source.entries()) {
    if (lines.length === 200) break;
    const text = compact(romanized.success ? romanized.lines[index] || line.text : line.text, 192);
    const ms = timed ? Math.round(line.time * 1000) : 0;
    if (!text || !Number.isFinite(ms) || ms < 0 || ms > 7200000) continue;
    const entry = { ms, text };
    bytes += utf8Length(JSON.stringify(entry)) + 1;
    if (bytes > 30 * 1024) break;
    lines.push(entry);
  }
  return lines.length ? { id: track.id, timed, lines } : { id: track.id, unavailable: true };
}
