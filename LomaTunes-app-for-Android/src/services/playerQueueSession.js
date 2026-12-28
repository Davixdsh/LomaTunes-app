// In-memory snapshot of the Player queue session.
//
// The queue used to live only in the Player screen's state. Leaving
// the Player unmounted it, so returning via the now-playing cover
// rebuilt the queue from the old route params (often just the seed
// track) and re-ran recommendations -- the next songs changed even
// though the same track kept playing. The queue now survives leaving
// and returning: it is saved here on every queue/index change and
// restored on reattach when it still contains the ongoing track.
// Choosing a different song replaces it through the normal Player
// flow; switching local profile never restores another profile's
// queue (the snapshot is keyed by profile id).
import { cleanTrackArtistFields } from './artistService';

const snapshots = new Map();

export function savePlayerQueueSession({ profileId, queue, queueIndex, seedKey, seedTrack, isPlaylistQueue, radioSource, mediaType } = {}) {
  if (!Array.isArray(queue) || !queue.length) return;
  const id = String(profileId || 'principal');
  snapshots.set(id, {
    profileId: id,
    // A restored queue must never resurrect a contaminated artist.
    queue: queue.map((track) => cleanTrackArtistFields(track)),
    queueIndex: Math.min(Math.max(0, Number(queueIndex) || 0), queue.length - 1),
    seedKey: seedKey || null,
    seedTrack: seedTrack ? cleanTrackArtistFields(seedTrack) : null,
    isPlaylistQueue: isPlaylistQueue === true,
    radioSource: radioSource || '',
    // Sticky mode intent (audit item 73): presentation outside
    // the Player is audio, the intent may still be video.
    mediaType: mediaType === 'video' ? 'video' : 'audio',
  });
}

export function restorePlayerQueueSession({ profileId, trackUri } = {}) {
  const snapshot = snapshots.get(String(profileId || 'principal'));
  if (!snapshot) return null;
  if (trackUri && !snapshot.queue.some((item) => item && item.uri === trackUri)) return null;
  return { ...snapshot,
    queue: snapshot.queue.map((track) => cleanTrackArtistFields(track)),
    seedTrack: snapshot.seedTrack ? cleanTrackArtistFields(snapshot.seedTrack) : null };
}

export function clearPlayerQueueSession(profileId) {
  if (profileId) snapshots.delete(String(profileId));
  else snapshots.clear();
}
