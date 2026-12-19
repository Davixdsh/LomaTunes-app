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
const snapshots = new Map();

export function savePlayerQueueSession({ profileId, queue, queueIndex, seedKey, seedTrack, isPlaylistQueue, radioSource } = {}) {
  if (!Array.isArray(queue) || !queue.length) return;
  const id = String(profileId || 'principal');
  snapshots.set(id, {
    profileId: id,
    queue: queue.slice(),
    queueIndex: Math.min(Math.max(0, Number(queueIndex) || 0), queue.length - 1),
    seedKey: seedKey || null,
    seedTrack: seedTrack || null,
    isPlaylistQueue: isPlaylistQueue === true,
    radioSource: radioSource || '',
  });
}

export function restorePlayerQueueSession({ profileId, trackUri } = {}) {
  const snapshot = snapshots.get(String(profileId || 'principal'));
  if (!snapshot) return null;
  if (trackUri && !snapshot.queue.some((item) => item && item.uri === trackUri)) return null;
  return { ...snapshot, queue: snapshot.queue.slice() };
}

export function clearPlayerQueueSession(profileId) {
  if (profileId) snapshots.delete(String(profileId));
  else snapshots.clear();
}
