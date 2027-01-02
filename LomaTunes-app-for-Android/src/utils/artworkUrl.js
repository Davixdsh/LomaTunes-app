/**
 * Artwork URL helpers.
 *
 * Google-hosted artwork (yt3/lh*.googleusercontent.com, yt*.ggpht.com
 * and other *.ggpht.com hosts) encodes the served size in the URL itself
 * (=s120, =w120-h90, -s176-c-k-...). Rewriting those tokens asks the
 * same CDN for a larger rendition of the same image; the original URL
 * always stays as the fallback candidate when the upgrade fails.
 */

const GOOGLE_ARTWORK_HOST = /^https:\/\/(?:[a-z0-9-]+\.)?(?:googleusercontent\.com|ggpht\.com)\//i;

export const PLAYER_ARTWORK_TARGET = 1080;
export const LIST_ARTWORK_TARGET = 512;

/**
 * Return the same Google artwork URL at (at least) the target size, or
 * null when the URL is not Google-hosted, has no size token, already
 * meets the target, or requests the original size (=s0).
 * Width/height pairs scale proportionally so the aspect ratio is kept.
 */
export function upgradeArtworkUrl(uri, target = LIST_ARTWORK_TARGET) {
  if (typeof uri !== 'string' || !GOOGLE_ARTWORK_HOST.test(uri)) return null;
  const goal = Math.max(1, Math.round(Number(target) || LIST_ARTWORK_TARGET));
  let changed = false;
  const upgraded = uri.replace(
    /([=-])w(\d+)-h(\d+)(?=[-&#?]|$)|([=-])([swh])(\d+)(?=[-&#?]|$)/g,
    (part, pairPrefix, width, height, singlePrefix, dimension, pixels) => {
      if (pairPrefix) {
        const w = Number(width);
        const h = Number(height);
        if (!w || !h || Math.max(w, h) >= goal) return part;
        const scale = goal / Math.max(w, h);
        changed = true;
        return `${pairPrefix}w${Math.max(1, Math.round(w * scale))}-h${Math.max(1, Math.round(h * scale))}`;
      }
      const value = Number(pixels);
      if (!value || value >= goal) return part;
      changed = true;
      return `${singlePrefix}${dimension}${goal}`;
    },
  );
  return changed ? upgraded : null;
}

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

// Offline downloads save the cover as a local file; its file:// URI
// must be a candidate too, or the Player silently falls back to the
// remote artwork and shows nothing without internet (Davi 0.6.5).
function isArtworkUri(value) {
  return isHttpUrl(value)
    || (typeof value === 'string' && /^file:\/\//i.test(value));
}

/**
 * Ordered artwork candidates for TrackArtwork: the upgraded Google
 * rendition first (1080 in the player, a moderate 512 in lists), then
 * the original URL as fallback, then any extras, then YouTube's own
 * thumbnails for the video id.
 */
export function buildArtworkCandidates(uri, videoId, extraUris, highResolution) {
  const target = highResolution ? PLAYER_ARTWORK_TARGET : LIST_ARTWORK_TARGET;
  const list = [];
  const push = (value) => {
    if (isArtworkUri(value) && !list.includes(value)) list.push(value);
  };
  const pushWithUpgrade = (value) => {
    push(upgradeArtworkUrl(value, target));
    push(value);
  };
  const id = String(videoId || '');
  const youtubeId = /^[A-Za-z0-9_-]{11}$/.test(id);
  // A square rendition (studio cover, or CDN square crop) is
  // a deliberate presentation choice: guessed rectangular
  // ytimg thumbnails must not compete with it, or returning
  // to audio keeps the clip cover (Davi, 2026-12-31).
  const squareIntent = isSquareArtworkUri(uri);
  if (highResolution) {
    push(upgradeArtworkUrl(uri, target));
    // A small YouTube thumbnail must not shadow maxres/sd; it still
    // appears below as the last-resort fallback.
    if (typeof uri === 'string' && !/\/(?:default|mqdefault|hqdefault)\.jpg(?:\?|$)/i.test(uri)) push(uri);
    if (youtubeId && !squareIntent) {
      push(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`);
      push(`https://i.ytimg.com/vi/${id}/sddefault.jpg`);
      push(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`);
    }
  } else {
    pushWithUpgrade(uri);
  }
  if (Array.isArray(extraUris)) extraUris.forEach(pushWithUpgrade);
  else pushWithUpgrade(extraUris);
  push(uri);
  if (youtubeId) {
    push(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`);
    push(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
  }
  return list;
}

/** Estimated pixel area of an artwork URL from its size tokens. */
export function artworkUrlArea(uri) {
  if (typeof uri !== 'string') return 0;
  const pair = uri.match(/[=-]w(\d+)-h(\d+)(?=[-&#?]|$)/);
  if (pair) return Number(pair[1]) * Number(pair[2]);
  const single = uri.match(/[=-]s(\d+)(?=[-&#?]|$)/);
  if (single) return Number(single[1]) * Number(single[1]);
  const width = uri.match(/[=-]w(\d+)(?=[-&#?]|$)/);
  if (width) return Number(width[1]) * Number(width[1]);
  const youtube = uri.match(/\/(maxresdefault|sddefault|hqdefault|mqdefault|default)\.jpg(?:\?|$)/i);
  if (youtube) {
    return {
      maxresdefault: 1280 * 720,
      sddefault: 640 * 480,
      hqdefault: 480 * 360,
      mqdefault: 320 * 180,
      default: 120 * 90,
    }[youtube[1].toLowerCase()] || 0;
  }
  return 0;
}

/**
 * Pick the largest artwork a track carries, by pixel area: explicit
 * thumbnail dimensions first, size tokens in the URL second. When no
 * area is known at all, keep the previous preference order
 * (artworkUrl, thumbnail, last thumbnail).
 */
export function pickLargestArtworkUrl(track) {
  if (!track || typeof track !== 'object') return null;
  const candidates = [];
  const add = (url, width, height) => {
    if (!isHttpUrl(url)) return;
    const area = Number(width) > 0 && Number(height) > 0
      ? Number(width) * Number(height)
      : artworkUrlArea(url);
    candidates.push({ url, area });
  };
  if (Array.isArray(track.thumbnails)) {
    for (const thumbnail of track.thumbnails) {
      if (typeof thumbnail === 'string') add(thumbnail);
      else add(thumbnail?.url, thumbnail?.width, thumbnail?.height);
    }
  }
  add(track.artworkUrl);
  add(track.thumbnail);
  const best = candidates.reduce(
    (winner, candidate) => (candidate.area > (winner?.area || 0) ? candidate : winner),
    null,
  );
  if (best && best.area > 0) return best.url;
  const lastThumbnail = Array.isArray(track.thumbnails)
    ? track.thumbnails[track.thumbnails.length - 1]
    : null;
  return track.artworkUrl || track.thumbnail
    || (typeof lastThumbnail === 'string' ? lastThumbnail : lastThumbnail?.url)
    || null;
}

/**
 * Rendition for the blurred player backdrop. The backdrop is blurred and
 * dimmed under the whole screen; feeding it the 2000px LRC.RED cover (or a
 * 1080 Google rendition) makes composition repaint a huge blurred image
 * whenever the karaoke fill moves. 500px blurred looks the same.
 */
export function backdropArtworkUrl(uri) {
  if (typeof uri !== 'string' || !uri) return uri;
  const sized = uri.replace(/([?&]size=)\d+/i, '$1500')
    .replace(/\/(?:maxresdefault|sddefault)\.jpg(?=[?#]|$)/i, '/hqdefault.jpg');
  if (sized !== uri) return sized;
  return sized.replace(
    /([=-])w(\d+)-h(\d+)(?=[-&#?]|$)|([=-])([swh])(\d+)(?=[-&#?]|$)/g,
    (part, pairPrefix, width, height, singlePrefix, dimension, pixels) => {
      if (pairPrefix) {
        const w = Number(width);
        const h = Number(height);
        if (!w || !h || Math.max(w, h) <= 512) return part;
        const scale = 512 / Math.max(w, h);
        return `${pairPrefix}w${Math.max(1, Math.round(w * scale))}-h${Math.max(1, Math.round(h * scale))}`;
      }
      const value = Number(pixels);
      if (!value || value <= 512) return part;
      return `${singlePrefix}${dimension}512`;
    },
  );
}

/** Same Google artwork cropped square by the CDN (album art in a
 * 16:9 thumbnail is padded with bars; the square crop removes
 * them instead of letterboxing the card). */
export function squareArtworkUrl(uri, size = LIST_ARTWORK_TARGET) {
  if (typeof uri !== 'string' || !GOOGLE_ARTWORK_HOST.test(uri)) return null;
  if (/[=-]w\d+-h\d+/.test(uri)) {
    return uri.replace(/([=-])w\d+-h\d+/, `$1w${size}-h${size}-c`);
  }
  if (/[=-]s\d+/.test(uri)) return uri.replace(/([=-])s\d+/, `$1s${size}-c`);
  return null;
}

/**
 * Next candidate index after `eventUri` failed (or proved to be a
 * tiny placeholder). An event for any URI other than the candidate
 * currently being attempted is stale -- previous track, previous
 * cover URL, duplicate error -- and must not advance the list,
 * otherwise repeated/stale errors exhaust every candidate and the
 * Player shows the grey placeholder while the same artwork loads
 * fine in the queue (Davi 0.1.1Testing).
 */
export function advanceArtworkCandidate(index, candidates, eventUri) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return index;
  if (list[index] !== eventUri) return index;
  return Math.min(index + 1, list.length);
}

/**
 * Proven artwork across LomaMix layers. Preload, current and
 * outgoing are separate TrackArtwork instances: without shared
 * proof each layer restarted the candidate list at index 0, so a
 * rectangular clip cover retried a maxresdefault that does not
 * exist (404 or the 120px placeholder) on every layer -- the
 * outgoing layer mounted transparent during the 900 ms fade (dry
 * swap / grey flash) even though the preload layer had already
 * proven hqdefault. A URI that loaded once starts every later
 * layer directly; a URI that failed is skipped. Bounded, in-memory
 * only, keyed by exact URI.
 */
const PROVEN_ARTWORK_LIMIT = 256;
const provenArtwork = new Map(); // uri -> { ok, aspect }
function rememberArtwork(uri, patch) {
  if (typeof uri !== 'string' || !uri) return;
  const previous = provenArtwork.get(uri) || {};
  provenArtwork.delete(uri);
  provenArtwork.set(uri, { ...previous, ...patch });
  while (provenArtwork.size > PROVEN_ARTWORK_LIMIT) {
    provenArtwork.delete(provenArtwork.keys().next().value);
  }
}
export function rememberArtworkLoaded(uri, aspectRatio) {
  const aspect = Number(aspectRatio);
  rememberArtwork(uri, {
    ok: true,
    ...(aspect > 0 && Number.isFinite(aspect) ? { aspect } : {}),
  });
}
export function rememberArtworkFailed(uri) {
  // A later failure never erases an earlier proof of the same URI.
  if (provenArtwork.get(uri)?.ok) return;
  rememberArtwork(uri, { ok: false });
}
/**
 * First candidate index a fresh layer should attempt: the proven
 * URI when one is in the list, else the first candidate not known
 * to fail. When every candidate is known-failed, restart at 0 --
 * a transient network failure must not grey the cover forever.
 */
function isSquareArtworkUri(uri) {
  return typeof uri === 'string'
    && (/[=-]w(\d+)-h\1(?=[-&#?]|$)/.test(uri)
      || /[=-]s\d+(?:-c)?(?=[-&#?]|$)/.test(uri));
}
export function initialArtworkCandidateIndex(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  // A square first candidate is a deliberate presentation
  // choice (returning to studio): a proven rectangular clip
  // thumbnail later in the list must not jump ahead of it,
  // or only the backdrop changes (Davi, 2026-12-31).
  // Otherwise proven-first keeps transition layers from
  // retrying dead guesses, as before.
  const first = list.findIndex(uri => provenArtwork.get(uri)?.ok !== false);
  if (first >= 0 && isSquareArtworkUri(list[first])) return first;
  const proven = list.findIndex(uri => provenArtwork.get(uri)?.ok);
  if (proven >= 0) return proven;
  return first >= 0 ? first : 0;
}
/** Aspect ratio proven by any candidate (preload), or null. */
export function cachedArtworkAspect(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  for (const uri of list) {
    const aspect = provenArtwork.get(uri)?.aspect;
    if (aspect > 0) return aspect;
  }
  return null;
}

/**
 * Cover for the SETTLED presentation mode (Davi, 2026-12-29:
 * "a capa também muda" -- it was not changing when the clip
 * fell back to audio). A clip-identity track (OMV slot / direct
 * Clipes pick) carries the rectangular video thumbnail; when
 * it settles in audio -- failed flip, post-load fallback, or a
 * queue track converted by the clip session breaker -- the
 * cover is the square audio cover: the studio counterpart's
 * artwork when known, a square thumbnail the track carries, or
 * the same Google artwork square-cropped by the CDN. Video
 * presentation and plain audio tracks keep their own artwork.
 */
export function settledArtworkUrl(track, mediaType) {
  if (!track || typeof track !== 'object') return null;
  const own = track.artworkUrl || null;
  if (mediaType !== 'audio') return own;
  const type = String(track.musicVideoType || track.videoType || '')
    .toUpperCase();
  const clipIdentity = type.endsWith('_OMV')
    || track.resultType === 'video';
  if (!clipIdentity) return own;
  const counterpartArtwork = track.counterpart?.artworkUrl;
  if (isHttpUrl(counterpartArtwork)) return counterpartArtwork;
  if (isHttpUrl(track.audioArtworkUrl)) return track.audioArtworkUrl;
  if (Array.isArray(track.thumbnails)) {
    let square = null;
    let squareArea = 0;
    for (const thumbnail of track.thumbnails) {
      const url = typeof thumbnail === 'string'
        ? thumbnail : thumbnail?.url;
      const width = Number(thumbnail?.width) || 0;
      const height = Number(thumbnail?.height) || 0;
      if (!isHttpUrl(url) || !width || width !== height) continue;
      if (width * height > squareArea) {
        square = url;
        squareArea = width * height;
      }
    }
    if (square) return square;
  }
  return squareArtworkUrl(own, PLAYER_ARTWORK_TARGET) || own;
}
