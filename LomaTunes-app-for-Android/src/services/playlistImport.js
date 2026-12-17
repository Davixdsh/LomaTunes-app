/**
 * PlaylistImport - LomaTunes
 *
 * Reads a public/unlisted playlist from another platform and saves it
 * into the local offline-first playlist store. The public read happens
 * first and the save is purely local: importing never requires a
 * Firebase session or network access to Firestore. When a session does
 * exist, the store syncs the imported playlist in the background.
 *
 * The playlist id is deterministic (source + source id + a snapshot
 * hash of the ordered track ids), so importing the same snapshot again
 * is a no-op instead of a duplicate.
 */

import { readPublicPlaylist } from '../native/YtDlpBridge';
import { saveImportedPlaylist } from './playlistStore';
import { recordRecommendationSignals } from './recommendationProfileService';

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
  // Public metadata first: no local or Firebase state is touched until
  // the platform returns a valid, ordered track list.
  const result = await readPublicPlaylist(source, id);
  if (!result.tracks?.length || !/^[0-9a-f]{64}$/.test(result.snapshot)) throw new Error('A plataforma não retornou uma lista de faixas válida.');
  const tracks = result.tracks;
  for (const track of tracks) {
    if (!/^[\w-]{11}$/.test(track.id)) throw new Error('A playlist contém um identificador de faixa inválido.');
  }
  const canonical = source === 'youtubeMusic' ? 'youtube' : source;
  const playlistId = 'import-' + canonical + '-' + (source === 'listenbrainz' ? id.toLowerCase() : id) + '-' + result.snapshot;
  const saved = await saveImportedPlaylist({
    playlistId,
    name: result.name,
    artworkUrl: result.artworkUrl || tracks[0].artworkUrl || '',
    importSource: source,
    sourceId: id,
    snapshot: result.snapshot,
    tracks,
    onSaving,
  });
  if (!saved.existing) recordRecommendationSignals(tracks.map(track => ({ type: 'import', track })));
  return {
    playlistId,
    name: saved.name,
    count: saved.count,
    skipped: result.skipped || 0,
    existing: saved.existing,
  };
}
