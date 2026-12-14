import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { getDb, ensurePreferencesSession } from '../config/firebase';
import { readPublicPlaylist } from '../native/YtDlpBridge';

const youtubeId = /^[A-Za-z0-9_-]{10,128}$/;
export const playlistSources = [
  { key: 'youtube', name: 'YouTube', prefix: 'youtube.com/playlist?list=', pattern: youtubeId },
  { key: 'youtubeMusic', name: 'YouTube Music', prefix: 'music.youtube.com/playlist?list=', pattern: youtubeId },
  { key: 'deezer', name: 'Deezer', prefix: 'deezer.com/playlist/', pattern: /^[1-9][0-9]{0,19}$/ },
  { key: 'listenbrainz', name: 'ListenBrainz', prefix: 'listenbrainz.org/playlist/', pattern: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i },
];

export async function importPlaylist(source, input, onSaving) {
  const provider = playlistSources.find(p => p.key === source);
  const id = String(input || '').trim();
  if (!provider || !provider.pattern.test(id)) throw new Error('Informe somente o ID após o endereço exibido.');
  const session = await ensurePreferencesSession();
  const db = getDb();
  const result = await readPublicPlaylist(source, id);
  if (!result.tracks?.length || !/^[0-9a-f]{64}$/.test(result.snapshot)) throw new Error('A plataforma não retornou uma lista de faixas válida.');
  const tracks = result.tracks;
  const canonical = source === 'youtubeMusic' ? 'youtube' : source;
  const playlistId = 'import-' + canonical + '-' + (source === 'listenbrainz' ? id.toLowerCase() : id) + '-' + result.snapshot;
  const ref = doc(db, 'users', session.uid, 'Playlists', playlistId);
  // Keep the first occurrence compatible with the library's video-ID document keys.
  const seen = new Set();
  const keys = tracks.map((track, index) => {
    if (!/^[\w-]{11}$/.test(track.id)) throw new Error('A playlist contém um identificador de faixa inválido.');
    const key = seen.has(track.id) ? track.id + '-' + index : track.id;
    seen.add(track.id);
    return key;
  });
  let written = 0;
  let existing = false;
  while (written < tracks.length) {
    onSaving?.(written, tracks.length);
    const checkpoint = await runTransaction(db, async transaction => {
      const snapshot = await transaction.get(ref);
      const saved = snapshot.data();
      if (snapshot.exists() && !saved.importPending) return { count: tracks.length, existing: true };
      const start = saved?.trackCount || 0;
      const end = Math.min(start + 200, tracks.length);
      for (let i = start; i < end; i++) {
        const track = tracks[i];
        transaction.set(doc(ref, 'Tracks', keys[i]), {
          ...track, videoId: track.id, importPosition: i, addedAt: serverTimestamp(),
        });
      }
      transaction.set(ref, {
        name: result.name, importSource: source, sourceId: id, artworkUrl: tracks[0].artworkUrl || '',
        trackCount: end, importPending: end < tracks.length, ...(start ? {} : { createdAt: serverTimestamp() }),
      }, { merge: true });
      return { count: end, existing: false };
    });
    written = checkpoint.count;
    existing = checkpoint.existing;
  }
  return { playlistId, name: result.name, count: written, skipped: result.skipped || 0, existing };
}
