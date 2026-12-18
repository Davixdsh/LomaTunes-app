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
 *
 * On every app open, refreshImportedPlaylists() re-reads each imported
 * playlist from its source and merges any news into the local copy
 * (same local id, nothing local is deleted). It runs in the background,
 * once per session, and a failure on one playlist never blocks the
 * others or the app opening.
 */

import { readPublicPlaylist } from '../native/YtDlpBridge';
import {
  listLocalPlaylists,
  refreshImportedPlaylist,
  saveImportedPlaylist,
} from './playlistStore';
import { recordRecommendationSignals } from './recommendationProfileService';

const youtubeId = /^[A-Za-z0-9_-]{10,128}$/;
export const playlistSources = [
  { key: 'youtube', name: 'YouTube', prefix: 'youtube.com/playlist?list=', pattern: youtubeId },
  { key: 'youtubeMusic', name: 'YouTube Music', prefix: 'music.youtube.com/playlist?list=', pattern: youtubeId },
  { key: 'deezer', name: 'Deezer', prefix: 'deezer.com/playlist/', pattern: /^[1-9][0-9]{0,19}$/ },
  { key: 'listenbrainz', name: 'ListenBrainz', prefix: 'listenbrainz.org/playlist/', pattern: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i },
];

function validatePublicResult(result) {
  if (!result?.tracks?.length || !/^[0-9a-f]{64}$/.test(result.snapshot || '')) {
    throw new Error('A plataforma não retornou uma lista de faixas válida.');
  }
  for (const track of result.tracks) {
    if (!/^[\w-]{11}$/.test(track.id)) throw new Error('A playlist contém um identificador de faixa inválido.');
  }
  return result.tracks;
}

export async function importPlaylist(source, input, onSaving) {
  const provider = playlistSources.find(p => p.key === source);
  const id = String(input || '').trim();
  if (!provider || !provider.pattern.test(id)) throw new Error('Informe somente o ID após o endereço exibido.');
  // Public metadata first: no local or Firebase state is touched until
  // the platform returns a valid, ordered track list.
  const result = await readPublicPlaylist(source, id);
  const tracks = validatePublicResult(result);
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

let refreshRun = null;
let refreshSettled = false;

/**
 * Check every imported playlist for news at its source and merge what
 * changed into the local copy. Once per app session (the app entry
 * points call this shortly after opening); concurrent calls share the
 * same run. Offline or a removed/private source playlist just leaves
 * the local copy as it is and retries on the next app open.
 */
export function refreshImportedPlaylists(userId, { force = false } = {}) {
  if (!refreshRun || (force && refreshSettled)) {
    refreshSettled = false;
    refreshRun = (async () => {
      const summary = { checked: 0, updated: 0, unchanged: 0, failed: 0, added: 0 };
      const { playlists } = await listLocalPlaylists(userId);
      const imported = playlists.filter(playlist =>
        playlist.importSource && playlist.sourceId
        && playlistSources.some(source => source.key === playlist.importSource
          && source.pattern.test(String(playlist.sourceId))));
      // Sequential on purpose: a handful of public reads at startup,
      // never a burst against the platforms.
      for (const playlist of imported) {
        summary.checked += 1;
        try {
          const result = await readPublicPlaylist(playlist.importSource, String(playlist.sourceId));
          const tracks = validatePublicResult(result);
          if (playlist.snapshot && playlist.snapshot === result.snapshot) {
            summary.unchanged += 1;
            continue;
          }
          const refreshed = await refreshImportedPlaylist({
            userId,
            playlistId: playlist.id,
            name: result.name,
            artworkUrl: result.artworkUrl || tracks[0].artworkUrl || '',
            snapshot: result.snapshot,
            tracks,
          });
          if (refreshed.updated) {
            summary.updated += 1;
            summary.added += refreshed.addedTracks.length;
            if (refreshed.addedTracks.length) {
              recordRecommendationSignals(
                refreshed.addedTracks.map(track => ({ type: 'import', track })));
            }
          } else {
            summary.unchanged += 1;
          }
        } catch (_) {
          // Offline, source removed/made private, invalid payload: the
          // local playlist stays exactly as it was.
          summary.failed += 1;
        }
      }
      return summary;
    })()
      .catch(() => ({ checked: 0, updated: 0, unchanged: 0, failed: 1, added: 0 }))
      .finally(() => { refreshSettled = true; });
  }
  return refreshRun;
}
