/**
 * Pure player contract logic shared by the Windows expo-av adapter and its
 * Node tests. No React Native imports here.
 */
const DROPPED_HEADERS = new Set([
  'accept-encoding', 'host', 'range', 'content-length', 'connection',
]);
const MIME_BY_EXT = {
  m4a: 'audio/mp4', mp4: 'video/mp4', m4v: 'video/mp4', mp3: 'audio/mpeg',
  webm: 'video/webm', opus: 'audio/opus', ogg: 'audio/ogg', wav: 'audio/wav',
};

function sanitizeWindowsHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  return Object.fromEntries(
    Object.entries(headers)
      .filter(([key, value]) =>
        value != null && String(value) !== '' &&
        !DROPPED_HEADERS.has(String(key).toLowerCase()))
      .map(([key, value]) => [key, String(value)]),
  );
}

const GOOGLE_ARTWORK_HOST = /^https:\/\/(?:[a-z0-9-]+\.)?(?:googleusercontent\.com|ggpht\.com)\//i;

/**
 * SMTC artwork: ask Google's CDN for a moderate 512px rendition of the
 * same image (mirrors the shared artworkUrl util); anything else, an
 * already-large URL, or an original-size (=s0) request stays untouched.
 */
function upgradeArtworkUrl(uri, target = 512) {
  if (typeof uri !== 'string' || !GOOGLE_ARTWORK_HOST.test(uri)) return uri || '';
  let changed = false;
  const upgraded = uri.replace(
    /([=-])w(\d+)-h(\d+)(?=[-&#?]|$)|([=-])([swh])(\d+)(?=[-&#?]|$)/g,
    (part, pairPrefix, width, height, singlePrefix, dimension, pixels) => {
      if (pairPrefix) {
        const w = Number(width);
        const h = Number(height);
        if (!w || !h || Math.max(w, h) >= target) return part;
        const scale = target / Math.max(w, h);
        changed = true;
        return `${pairPrefix}w${Math.max(1, Math.round(w * scale))}-h${Math.max(1, Math.round(h * scale))}`;
      }
      const value = Number(pixels);
      if (!value || value >= target) return part;
      changed = true;
      return `${singlePrefix}${dimension}${target}`;
    },
  );
  return changed ? upgraded : uri;
}

function extensionOf(source) {
  if (!source || typeof source !== 'object') return '';
  if (source.ext) return String(source.ext).toLowerCase();
  if (source.overrideFileExtensionAndroid) {
    return String(source.overrideFileExtensionAndroid).toLowerCase();
  }
  const format = typeof source.format === 'object' ? source.format || {} : {};
  if (format.ext) return String(format.ext).toLowerCase();
  const path = String(source.uri || source.url || '').split(/[?#]/)[0];
  const match = path.match(/\.([a-z0-9]{2,5})$/i);
  return match ? match[1].toLowerCase() : '';
}

// Same credit rule as the native SMTC boundary
// (EndsWithCredit/SmtcArtistLine/SmtcAlbumLine in
// PlayerEngine.cpp): a trailing credit counts only behind
// either bullet (U+00B7 or the older U+2022) or as the whole
// line (empty head). Every trailing credit is stripped --
// including a line already doubled -- and exactly one is
// re-emitted in the exact spelling, so JS output fed through
// the native rule (and vice versa) never doubles the credit.
function stripTrailingCredit(name, credit) {
  let base = name;
  let hadBullet = false;
  let stripped = false;
  for (;;) {
    const bullet = base.match(
      new RegExp(`^(.*?)\\s*[\\u00b7\\u2022]\\s*${credit}$`, 'i'));
    if (bullet) {
      base = bullet[1].trim();
      hadBullet = true;
      stripped = true;
      continue;
    }
    if (new RegExp(`^${credit}$`, 'i').test(base)) {
      base = '';
      hadBullet = false;
      stripped = true;
    }
    break;
  }
  return {base, hadBullet, stripped};
}

/**
 * Artist line for the SMTC flyout: Davi asked for "· on LomaTunes"
 * beside the artist name (the flyout does not show the album line in
 * his Windows layout, so the app credit rides on the artist line).
 */
function formatArtistLine(artist) {
  const name = typeof artist === 'string' ? artist.trim() : '';
  if (!name) return 'on LomaTunes';
  const {base, hadBullet, stripped} = stripTrailingCredit(name, 'on LomaTunes');
  if (stripped && !base) return hadBullet ? '\u00b7 on LomaTunes' : 'on LomaTunes';
  return `${base} \u00b7 on LomaTunes`;
}

function formatAlbumLine(album) {
  const name = typeof album === 'string' ? album.trim() : album?.name?.trim() || '';
  if (!name) return 'LomaTunes';
  const {base} = stripTrailingCredit(name, 'LomaTunes');
  return base ? `${base} \u2022 LomaTunes` : 'LomaTunes';
}

/**
 * Windows videoclip is progressive MP4 only (H.264/AAC). Reject an
 * adaptive manifest, WebM/other container, known non-MP4 extension
 * or known non-AVC/non-AAC codecs before the native load, with the
 * specific code JS uses to restore audio. Unknown metadata passes:
 * signed googlevideo MP4 URLs have no extension.
 */
function assertWindowsVideoMp4(source, format, uri, ext, protocol, mimeType) {
  const path = String(uri || '').split(/[?#]/)[0].toLowerCase();
  const protocolText = String(protocol || '').toLowerCase();
  const mimeText = String(mimeType || '').toLowerCase();
  const vcodec = String(format.vcodec || source?.vcodec || '').toLowerCase();
  const acodec = String(format.acodec || source?.acodec || '').toLowerCase();
  const incompatible =
    /m3u8|mpegurl|dash|mpd|webm/.test(`${protocolText} ${mimeText}`) ||
    /\.(?:m3u8|mpd|webm|mkv|mov|avi)$/.test(path) ||
    (ext && ext !== 'mp4') ||
    (vcodec && vcodec !== 'none' && !/^(?:avc1|avc3|h264)/.test(vcodec)) ||
    (acodec && acodec !== 'none' && !/^(?:mp4a|aac)/.test(acodec)) ||
    (/codecs\s*=/.test(mimeText) && !/avc1|avc3/.test(mimeText)) ||
    /opus|vorbis/.test(mimeText);
  if (incompatible) {
    throw Object.assign(
      new Error('O videoclipe precisa ser MP4 progressivo (H.264/AAC) no Windows.'),
      {code: 'STREAM_INCOMPATIBLE_FORMAT'},
    );
  }
}

function buildLoadRequest(source, initialStatus = {}, mediaType = 'audio') {
  const uri = typeof source === 'string' ? source : source?.uri || source?.url || '';
  const format = source && typeof source.format === 'object' ? source.format || {} : {};
  const ext = extensionOf(source);
  const protocol = source?.protocol || format.protocol || '';
  const mimeType = source?.mimeType || source?.mime_type ||
    format.mime_type || format.mimeType || MIME_BY_EXT[ext] || '';
  if ((source?.mediaType || mediaType) === 'video') {
    assertWindowsVideoMp4(source, format, uri, ext, protocol, mimeType);
  }
  // Raw extraction headers win over any already-filtered copy so the
  // User-Agent/Referer/Origin yt-dlp issued the URL for reach HttpClient.
  const headers = sanitizeWindowsHeaders(
    format.http_headers || source?.http_headers || source?.headers || format.headers,
  );
  return {
    uri,
    // Stable track identity for the native engine: without it
    // every JS-loaded track became "current" in the facade.
    trackId: String(source?.trackId || source?.id || source?.videoId
      || initialStatus.trackId || ''),
    // Headers go to the native player only; they are never logged here.
    headers,
    mediaType: source?.mediaType || mediaType,
    mimeType,
    protocol,
    ext,
    shouldPlay: initialStatus.shouldPlay !== false,
    positionMs: Number.isFinite(initialStatus.positionMillis)
      ? initialStatus.positionMillis
      : -1,
    volume: Number.isFinite(initialStatus.volume) ? initialStatus.volume : 1,
    rate: Number.isFinite(initialStatus.rate) ? initialStatus.rate : 1,
    muted: initialStatus.isMuted === true,
    // LomaAudioEngine (only audio mechanism in Testing): native
    // facade reports AUDIO_ENGINE_* + diagnostic; no fallback.
    audioEngine: initialStatus.audioEngine === true &&
      (source?.mediaType || mediaType) === 'audio',
    durationMs: Number(source?.durationMillis) ||
      Number(initialStatus.durationMillis) || 0,
    // SMTC flyout (volume menu): song, artist, then the album line as
    // "Album • LomaTunes" (just "LomaTunes" when the album is unknown).
    // Title falls back to the app name so Windows never shows the exe.
    title: source?.title || initialStatus.title || 'LomaTunes',
    artist: formatArtistLine(source?.artist || initialStatus.artist || ''),
    album: formatAlbumLine(source?.album || initialStatus.album || ''),
    artworkUrl: upgradeArtworkUrl(source?.artworkUrl || source?.thumbnail || initialStatus.artworkUrl || ''),
  };
}

// Native diagnostic fields (when the engine reports them) ride along
// untouched: they are the evidence for a refused clip load and must
// survive every JS rewrap between the native status and the log.
const NATIVE_DIAGNOSTIC_FIELDS = ['nativeError', 'nativeHr', 'adaptiveStatus'];
function nativeDiagnostics(source) {
  const out = {};
  for (const field of NATIVE_DIAGNOSTIC_FIELDS) {
    const value = source?.[field];
    if (value !== undefined && value !== null && value !== '') out[field] = value;
  }
  return out;
}

function normalizeStatus(raw) {
  const status = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw || {};
  const isLoaded = status.isLoaded === true;
  return {
    isLoaded,
    firstFrameReady: status.firstFrameReady === true,
    // Never report playing before the native MediaOpened confirmation.
    isPlaying: isLoaded && status.isPlaying === true,
    isBuffering: status.isBuffering === true || status.isLoading === true,
    isLoading: status.isLoading === true ||
      (!isLoaded && !status.error && status.isBuffering === true),
    positionMillis: Number(status.positionMillis) || 0,
    durationMillis: Number(status.durationMillis) || 0,
    playableDurationMillis: Number(status.playableDurationMillis) || 0,
    rate: Number(status.rate) || 1,
    volume: Number.isFinite(status.volume) ? status.volume : 1,
    isMuted: status.isMuted === true,
    didJustFinish: status.didJustFinish === true,
    mediaType: status.mediaType || 'audio',
    generation: Number(status.generation) || 0,
    videoWidth: Number(status.videoWidth) || 0,
    videoHeight: Number(status.videoHeight) || 0,
    httpStatus: Number(status.httpStatus) || 0,
    error: status.error || null,
    errorCode: status.errorCode || null,
    audioEngine: status.audioEngine === true,
    diagnostic: status.diagnostic || null,
    nativeLog: typeof status.nativeLog === 'string' ? status.nativeLog : '',
    transition: status.transition && typeof status.transition === 'object' ? status.transition : null,
    transitionState: status.transition?.state || status.transitionState || null,
    transitionEvent: status.transition?.event || status.transitionEvent || null,
    isTransitioning: status.transition?.state === 'crossfading' || status.isTransitioning === true,
    transitionCompleted: (status.transition?.state === 'completed'
      && status.transition?.event === 'transitionCompleted') || status.transitionCompleted === true,
    ...nativeDiagnostics(status),
  };
}

/** Status dispatched the moment a load starts: loading, not playing. */
function loadingStatus(mediaType = 'audio', generation = 0) {
  return normalizeStatus({
    isLoaded: false, isPlaying: false, isBuffering: true, isLoading: true,
    mediaType, generation,
  });
}

function statusError(status) {
  if (!status?.error) return null;
  return Object.assign(new Error(status.error), {
    code: status.errorCode || 'PLAYER_LOAD_ERROR',
    httpStatus: status.httpStatus || 0,
    nativeLog: status.nativeLog || '',
    diagnostic: status.diagnostic || null,
    ...nativeDiagnostics(status),
    videoWidth: status.videoWidth || 0,
    videoHeight: status.videoHeight || 0,
  });
}

/**
 * Load finished without MediaOpened and without a native error
 * string: synthesize the diagnostic from whatever evidence the
 * status DID carry instead of throwing a bare PLAYER_LOAD_ERROR
 * with empty native fields (which also bypassed recovery).
 */
function statusLoadError(status) {
  const existing = statusError(status);
  if (existing) return existing;
  const diagnostic = status?.diagnostic
    && typeof status.diagnostic === 'object'
    && (status.diagnostic.code || status.diagnostic.stage)
    ? status.diagnostic
    : {
      code: status?.errorCode || 'PLAYER_LOAD_ERROR',
      stage: 'PLAYER_LOAD',
      source: 'native',
      category: 'player',
      httpStatus: status?.httpStatus || 0,
      nativeLog: status?.nativeLog || '',
      ...nativeDiagnostics(status),
    };
  return Object.assign(
    new Error('O player nativo não confirmou a abertura da mídia.'),
    {
      code: diagnostic.code || 'PLAYER_LOAD_ERROR',
      httpStatus: status?.httpStatus || diagnostic.httpStatus || 0,
      nativeLog: status?.nativeLog || diagnostic.nativeLog || '',
      diagnostic,
      ...nativeDiagnostics(status),
    },
  );
}

module.exports = {
  buildLoadRequest, normalizeStatus, statusError, statusLoadError, extensionOf, nativeDiagnostics,
  sanitizeWindowsHeaders, loadingStatus, upgradeArtworkUrl, formatAlbumLine, formatArtistLine,
};
