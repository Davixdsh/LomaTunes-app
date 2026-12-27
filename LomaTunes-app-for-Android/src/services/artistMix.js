/**
 * Artist Mix queue - LomaTunes (Davi 2026-12-26)
 *
 * Mix contains ONLY songs by this artist, never other artists
 * from the radio. Logged in: recommendations based on the artist
 * (radio, filtered) mixed with the songs this person already
 * listens to / watches of the artist (local history). Logged out:
 * the artist's most famous / currently trending songs first
 * (Principais faixas order from the server), then filtered radio.
 */
import { normalizeName } from './artistService.js';

export function isArtistTrack(track, artistName, browseId) {
  if (!track) return false;
  const trackBrowseIds = [
    track.artistBrowseId,
    ...(track.artists || []).map((entry) => entry?.browseId),
  ].filter(Boolean).map(String);
  if (browseId && trackBrowseIds.includes(String(browseId))) return true;
  // A track carrying a DIFFERENT channel id is a homonym: the
  // name must not rescue it (only this artist, Davi 2026-12-26).
  if (browseId && trackBrowseIds.length) return false;
  const wanted = normalizeName(artistName);
  if (!wanted) return false;
  const credited = [
    track.artist,
    ...(track.artists || []).map((entry) => entry?.name || entry),
  ].filter(Boolean);
  // Exact credit only, or one segment of a collaboration credit
  // ("A feat. B", "A & B", "A, B"): word containment would leak
  // e.g. "Kids" into Stray Kids or "The" into The Weeknd.
  // Separators are split on the RAW credit because normalizeName
  // strips & and commas.
  return credited.some((raw) => {
    const credit = normalizeName(raw);
    if (credit === wanted) return true;
    // Artist whose own name contains a separator word
    // ("Jorge e Mateus feat. Z").
    if (credit.startsWith(`${wanted} feat `)
      || credit.startsWith(`${wanted} ft `)
      || credit.startsWith(`${wanted} featuring `)) return true;
    return String(raw)
      .split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+|\s*[&,]\s*/i)
      .some((segment) => normalizeName(segment) === wanted);
  });
}

export function buildArtistMix({
  artistName, browseId, topTracks = [], radioTracks = [],
  libraryTracks = [], loggedIn = false, limit = 50,
}) {
  const onlyArtist = (list) => (list || [])
    .filter((track) => isArtistTrack(track, artistName, browseId));
  const top = onlyArtist(topTracks);
  const radio = onlyArtist(radioTracks);
  const library = onlyArtist(libraryTracks);
  const seen = new Set();
  const queue = [];
  const push = (track) => {
    const id = track?.videoId || track?.id;
    if (!id || seen.has(id) || queue.length >= limit) return false;
    // Same song as ATV + OMV must not repeat.
    const songKey = normalizeName(track.title || track.name);
    if (songKey && seen.has(`song:${songKey}`)) return false;
    seen.add(id);
    if (songKey) seen.add(`song:${songKey}`);
    queue.push(track);
    return true;
  };
  if (loggedIn) {
    // Personal: what the person listens to of the artist leads,
    // interleaved with artist-based recommendations and top tracks.
    const pools = [library, radio, top];
    let added = true;
    while (added && queue.length < limit) {
      added = false;
      for (const pool of pools) {
        const next = pool.find((track) => {
          const id = track?.videoId || track?.id;
          return id && !seen.has(id)
            && !seen.has(`song:${normalizeName(track.title || track.name)}`);
        });
        if (next && push(next)) added = true;
      }
    }
  } else {
    // Logged out: most famous / trending first, in server order.
    top.forEach(push);
    radio.forEach(push);
  }
  return queue;
}
