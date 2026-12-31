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

function normalizeExt(value) {
  return String(value || '').trim().toLowerCase().replace(/^\.+/, '');
}

function extensionOf(source) {
  if (!source || typeof source !== 'object') return '';
  const format = typeof source.format === 'object' ? source.format || {} : {};
  const declared = normalizeExt(source.ext || source.playback_ext
    || format.ext || format.playback_ext
    || source.overrideFileExtensionAndroid);
  if (declared) return declared;
  const path = String(source.uri || source.url || '').split(/[?#]/)[0];
  const match = path.match(/\.([a-z0-9]{2,5})$/i);
  return match ? match[1].toLowerCase() : '';
}

/** Codec declared at the top level or inside the extraction format. */
function codecOf(source, format, key) {
  return String(format?.[key] || source?.[key] || '').trim().toLowerCase();
}

const YOUTUBE_PAGE_URL =
  /^https?:\/\/(?:[a-z0-9-]+\.)*(?:youtube(?:-nocookie)?\.com(?::\d+)?\/(?:watch|shorts|live|embed|v|clip|playlist)(?:[/?#]|$)|youtu\.be(?::\d+)?\/)/i;

/**
 * Only a direct media URL may reach the native player: a YouTube
 * page URL (watch/shorts/live/embed/youtu.be) is not media, and a
 * plain-http remote URL would send the signed stream (and its
 * headers) in clear text. Local files, drive/UNC paths and an
 * http loopback proxy stay valid.
 */
function assertPlayableMediaUrl(uri) {
  const value = String(uri || '').trim();
  const loopbackHttp = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i
    .test(value);
  const playable = /^https:\/\//i.test(value) || loopbackHttp
    || /^loma-ci:[A-Za-z0-9._-]+$/.test(value)
    || /^file:\/\//i.test(value) || /^[A-Za-z]:[\\/]/.test(value)
    || /^\\\\[^\\]+\\/.test(value);
  if (!playable || YOUTUBE_PAGE_URL.test(value)) {
    throw Object.assign(
      new Error('A extração não retornou uma URL de mídia reproduzível.'),
      {code: 'STREAM_INVALID_MEDIA_URL'},
    );
  }
  return value;
}

/** expo-av progress interval: 0 = native default, else 50ms..5s. */
function clampProgressUpdateIntervalMillis(value, fallback = 0) {
  const interval = Number(value);
  if (!Number.isFinite(interval) || interval <= 0) return fallback;
  return Math.min(5000, Math.max(50, Math.round(interval)));
}

function clampTimelineMs(positionMs, durationMs) {
  const position = Math.max(0, Number(positionMs) || 0);
  const duration = Math.max(0, Number(durationMs) || 0);
  return duration > 0 ? Math.min(position, duration) : position;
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
function isDashClipSource(source) {
  // Separate AVC/AAC sides (137 image / 140 audio, Davi
  // 2026-12-30): native image leg + LomaAudioEngine leg,
  // synchronised, never joined. HLS stays rejected.
  return Boolean(source && source.dashManifest
    && source.dashVideoUrl && source.dashAudioUrl);
}

function assertWindowsVideoMp4(source, format, uri, ext, protocol, mimeType) {
  if (isDashClipSource(source)) {
    const vcodec = codecOf(source, format, 'vcodec');
    const acodec = codecOf(source, format, 'acodec');
    if ((vcodec && !/^(?:avc1|avc3|h264)/.test(vcodec))
      || (acodec && !/^(?:mp4a|aac)/.test(acodec))) {
      throw Object.assign(
        new Error('O videoclipe em fluxo precisa ser H.264/AAC no Windows.'),
        {code: 'STREAM_INCOMPATIBLE_FORMAT'},
      );
    }
    return;
  }
  const path = String(uri || '').split(/[?#]/)[0].toLowerCase();
  const protocolText = String(protocol || '').toLowerCase();
  const mimeText = String(mimeType || '').toLowerCase();
  const vcodec = codecOf(source, format, 'vcodec');
  const acodec = codecOf(source, format, 'acodec');
  // A declared codecs list must name BOTH sides of the muxed MP4:
  // avc1 alone is a video-only stream (silent clip), mp4a alone
  // has no image. Unknown metadata still passes (signed URLs).
  const mimeCodecs = (mimeText.match(/codecs\s*=\s*"?([^";]+)"?/) || [])[1] || '';
  const incompatible =
    /m3u8|mpegurl|dash|mpd|webm/.test(`${protocolText} ${mimeText}`) ||
    /\.(?:m3u8|mpd|webm|mkv|mov|avi|html?)$/.test(path) ||
    (ext && ext !== 'mp4') ||
    vcodec === 'none' || acodec === 'none' ||
    (vcodec && !/^(?:avc1|avc3|h264)/.test(vcodec)) ||
    (acodec && !/^(?:mp4a|aac)/.test(acodec)) ||
    (mimeCodecs && !(/avc1|avc3/.test(mimeCodecs)
      && /mp4a|aac/.test(mimeCodecs))) ||
    /opus|vorbis|vp0?9|av01|hev1|hvc1/.test(mimeText);
  if (incompatible) {
    throw Object.assign(
      new Error('O videoclipe precisa ser MP4 progressivo (H.264/AAC) no Windows.'),
      {code: 'STREAM_INCOMPATIBLE_FORMAT'},
    );
  }
}

function buildLoadRequest(source, initialStatus = {}, mediaType = 'audio') {
  const uri = assertPlayableMediaUrl(
    typeof source === 'string' ? source : source?.uri || source?.url || '');
  const format = source && typeof source.format === 'object' ? source.format || {} : {};
  const ext = extensionOf(source);
  const protocol = source?.protocol || format.protocol || '';
  const mimeType = source?.mimeType || source?.mime_type ||
    format.mime_type || format.mimeType || MIME_BY_EXT[ext] || '';
  const resolvedMediaType = source?.mediaType || mediaType;
  if (resolvedMediaType === 'video') {
    assertWindowsVideoMp4(source, format, uri, ext, protocol, mimeType);
  } else if (codecOf(source, format, 'acodec') === 'none') {
    // Declared no-audio can never be the studio audio either.
    throw Object.assign(
      new Error('A fonte de áudio não contém áudio reproduzível.'),
      {code: 'STREAM_INCOMPATIBLE_FORMAT'},
    );
  }
  const durationMs = Math.max(0, Math.round(
    Number(source?.durationMillis) || Number(initialStatus.durationMillis) || 0));
  const requestedPositionMs = Number(initialStatus.positionMillis);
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
    mediaType: resolvedMediaType,
    mimeType,
    protocol,
    ext,
    // Extraction metadata rides along instead of being dropped at
    // this boundary: the native guard/log and the quality evidence
    // need the codecs and dimensions the extraction actually chose.
    vcodec: codecOf(source, format, 'vcodec'),
    acodec: codecOf(source, format, 'acodec'),
    width: Math.max(0, Number(source?.width || format.width) || 0),
    height: Math.max(0, Number(source?.height || format.height) || 0),
    fps: Math.max(0, Number(source?.fps || format.fps) || 0),
    quality: String(source?.quality || format.quality || ''),
    formatId: String(source?.formatId || source?.format_id
      || format.formatId || format.format_id || ''),
    shouldPlay: initialStatus.shouldPlay !== false,
    // -1 keeps the native "no initial seek" sentinel; a real
    // position is clamped inside the known timeline.
    positionMs: Number.isFinite(requestedPositionMs) && requestedPositionMs >= 0
      ? clampTimelineMs(requestedPositionMs, durationMs)
      : -1,
    volume: Number.isFinite(initialStatus.volume)
      ? Math.min(1, Math.max(0, initialStatus.volume)) : 1,
    rate: Number.isFinite(initialStatus.rate) && initialStatus.rate > 0
      ? Math.min(4, initialStatus.rate) : 1,
    muted: initialStatus.isMuted === true,
    progressUpdateIntervalMillis: clampProgressUpdateIntervalMillis(
      initialStatus.progressUpdateIntervalMillis),
    // LomaAudioEngine (only audio mechanism in Testing): native
    // facade reports AUDIO_ENGINE_* + diagnostic; no fallback.
    audioEngine: initialStatus.audioEngine === true &&
      resolvedMediaType === 'audio',
    durationMs,
    // SMTC flyout (volume menu): song, artist, then the album line as
    // "Album • LomaTunes" (just "LomaTunes" when the album is unknown).
    // Title falls back to the app name so Windows never shows the exe.
    title: source?.title || initialStatus.title || 'LomaTunes',
    artist: formatArtistLine(source?.artist || initialStatus.artist || ''),
    album: formatAlbumLine(source?.album || initialStatus.album || ''),
    artworkUrl: upgradeArtworkUrl(source?.artworkUrl || source?.thumbnail || initialStatus.artworkUrl || ''),
    // Separate sides for the native clip legs. Signed
    // URLs + headers go to the native player only, never logged.
    ...(isDashClipSource(source) ? {
      dashManifest: String(source.dashManifest),
      dashVideoUrl: String(source.dashVideoUrl),
      dashAudioUrl: String(source.dashAudioUrl),
      dashVideoHeaders: sanitizeWindowsHeaders(source.dashVideoHeaders),
      dashAudioHeaders: sanitizeWindowsHeaders(source.dashAudioHeaders),
      preparation: 'dash-stream',
    } : {}),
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
  const durationMillis = Math.max(0, Number(status.durationMillis) || 0);
  // Idle audio engine is not a load failure: flipping to the
  // videoclip unloads it on purpose, so a not-loaded status
  // carrying only AUDIO_ENGINE_NOT_LOADED (older native build
  // under a hot-updated bundle) must not surface as an error
  // that kills the clip. Real failures keep error/code/diagnostic.
  const idleEngineNotLoaded = !isLoaded &&
    (status.errorCode === 'AUDIO_ENGINE_NOT_LOADED' ||
      status.diagnostic?.code === 'AUDIO_ENGINE_NOT_LOADED');
  // errorCode without an error string is still a failure, not a
  // clean status: synthesize the message so every consumer that
  // keys on status.error (and statusError) sees the same verdict
  // as the ones that key on the code. The idle code above is the
  // one exception, stripped whole.
  const error = idleEngineNotLoaded ? null
    : status.error
      || (status.errorCode
        ? 'O player nativo relatou uma falha sem mensagem.'
        : null);
  return {
    isLoaded,
    firstFrameReady: status.firstFrameReady === true,
    // Never report playing before the native MediaOpened confirmation.
    isPlaying: isLoaded && status.isPlaying === true,
    isBuffering: status.isBuffering === true || status.isLoading === true,
    isLoading: status.isLoading === true ||
      (!isLoaded && !error && status.isBuffering === true),
    // The timeline never runs negative or past its own duration:
    // a native sample beyond the end flashed progress over 100%
    // and a position the seek bar could not represent.
    positionMillis: clampTimelineMs(status.positionMillis, durationMillis),
    durationMillis,
    playableDurationMillis: clampTimelineMs(
      status.playableDurationMillis, durationMillis),
    rate: Number(status.rate) > 0 ? Number(status.rate) : 1,
    volume: Number.isFinite(status.volume)
      ? Math.min(1, Math.max(0, status.volume)) : 1,
    isMuted: status.isMuted === true,
    didJustFinish: status.didJustFinish === true,
    mediaType: status.mediaType || 'audio',
    generation: Number(status.generation) || 0,
    videoWidth: Math.max(0, Number(status.videoWidth) || 0),
    videoHeight: Math.max(0, Number(status.videoHeight) || 0),
    httpStatus: Math.max(0, Number(status.httpStatus) || 0),
    // Versioned status contract + Fabric surface ack (audit
    // 125/127): absent on older native builds = schema 0, all
    // ack flags false; consumers must not infer mount from load.
    schemaVersion: Math.max(0, Number(status.schemaVersion) || 0),
    surfaceMounted: status.surfaceMounted === true,
    coreReady: status.coreReady === true,
    pageReady: status.pageReady === true,
    surfaceVisible: status.surfaceVisible === true,
    mouseActivityMs: Math.max(0, Number(status.mouseActivityMs) || 0),
    // Click channel (HUD wakes on click, never on movement)
    // and the presented-frame heartbeat (frozen-surface
    // watchdog): -1 = native build without the field, which
    // consumers must treat as no evidence, never as frozen.
    pointerDownMs: Math.max(0, Number(status.pointerDownMs) || 0),
    pointerDownX: Number.isFinite(Number(status.pointerDownX))
      ? Number(status.pointerDownX) : -1,
    pointerDownY: Number.isFinite(Number(status.pointerDownY))
      ? Number(status.pointerDownY) : -1,
    presentedFrames: Number.isFinite(Number(status.presentedFrames))
      && status.presentedFrames != null
      ? Math.max(0, Number(status.presentedFrames)) : -1,
    presentedMediaTimeMs: Number.isFinite(
      Number(status.presentedMediaTimeMs))
      && status.presentedMediaTimeMs != null
      ? Math.max(0, Number(status.presentedMediaTimeMs)) : -1,
    // Which clip route actually presented (native-media =
    // MediaPlayerElement image + LomaAudioEngine audio;
    // webview2 = fallback) and the measured A/V drift.
    clipRoute: typeof status.clipRoute === 'string'
      ? status.clipRoute : '',
    audioUnavailable: status.audioUnavailable === true,
    driftMs: Number.isFinite(Number(status.driftMs))
      ? Number(status.driftMs) : 0,
    seekGeneration: Math.max(0, Number(status.seekGeneration) || 0),
    seekPending: status.seekPending === true,
    cursorHidden: status.cursorHidden === true,
    error,
    errorCode: idleEngineNotLoaded ? null : status.errorCode || null,
    audioEngine: status.audioEngine === true,
    // An empty-code diagnostic shell on an error-free sample
    // is not evidence of anything: the audio engine stamped
    // diagnostic {code:'',message:''} on EVERY status, and
    // consumers keying on diagnostic truthiness read each
    // loaded-not-yet-playing sample as a clip failure and
    // reloaded the audio in a loop (0.4.41, code:""). Strip
    // it here too, so a hot bundle over an older native
    // build (and vice versa) cannot re-enter that loop.
    diagnostic: idleEngineNotLoaded || (!error && !status.errorCode
      && !(typeof status.diagnostic?.code === 'string'
        && status.diagnostic.code !== ''))
      ? null : status.diagnostic || null,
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

/**
 * Per-generation loaded/first-frame latch (Davi 0.4.29: the clip
 * never played). The page reports loaded as the instantaneous
 * readyState >= 3; the application seek right after the load
 * gate drops readyState to 2, so the next status said
 * isLoaded:false and shared JS rejected the clip it had just
 * loaded (720p ladder, back to audio, every flip). Loaded is a
 * property of the generation: once a status proves the media
 * open, a later buffering dip stays isLoaded:true with
 * isBuffering:true. First frame latches the same way. The
 * native side latches too; this is the
 * adapter half, so an event that proved loaded also covers a
 * loadAsync return snapshot taken during the dip -- that
 * snapshot used to failCurrentLoad and unload the clip just
 * started. An error status is terminal: it passes through
 * unlatched and clears the latch. Generation 0 (idle residue)
 * never latches and never inherits a latch.
 *
 * The latch is monotonic: generations only ever increase
 * (beginLoad/invalidate), so a status stamped with an older
 * generation than the latched one is stale residue from a
 * superseded load. It passes through normalized but must not
 * reset, clear or otherwise pollute the current latch -- a
 * late gen-7 status (even an error, even a loaded one) landing
 * after gen-8 proved loaded used to rewind the latch to gen-7,
 * and the next gen-8 seek dip then read un-loaded and killed
 * the clip. The adapter additionally checks the session
 * generation before applying (expo-av.windows.js), so a stale
 * status normally never reaches here at all; this is the
 * defense that holds even if one does.
 *
 * The idle AUDIO_ENGINE_NOT_LOADED status is not terminal
 * either: flipping to the clip unloads the audio engine on
 * purpose, and that residue (error string and all, from an
 * older native build) must not clear a latch the clip earned.
 * It passes through normalized -- normalizeStatus strips the
 * idle error whole -- with the latch left exactly as it was.
 * Any other error, or an errorCode with no error string, is
 * terminal and clears.
 */
function createLoadedLatch() {
  let generation = 0;
  let loaded = false;
  let firstFrameReady = false;
  return {
    apply(raw) {
      const status = typeof raw === 'string'
        ? JSON.parse(raw || '{}') : raw || {};
      const gen = Number(status.generation) || 0;
      if (!gen) return normalizeStatus(status);
      // Idle residue never adopts, resets or clears the latch,
      // whatever generation it is stamped with.
      const idleEngineNotLoaded = status.isLoaded !== true &&
        (status.errorCode === 'AUDIO_ENGINE_NOT_LOADED' ||
          status.diagnostic?.code === 'AUDIO_ENGINE_NOT_LOADED');
      if (idleEngineNotLoaded) return normalizeStatus(status);
      if (gen < generation) return normalizeStatus(status);
      if (gen !== generation) {
        generation = gen;
        loaded = false;
        firstFrameReady = false;
      }
      if (status.error || status.errorCode) {
        loaded = false;
        firstFrameReady = false;
        return normalizeStatus(status);
      }
      loaded = loaded || status.isLoaded === true;
      firstFrameReady = firstFrameReady
        || status.firstFrameReady === true;
      if (!loaded && !firstFrameReady) return normalizeStatus(status);
      return normalizeStatus({
        ...status,
        isLoaded: loaded,
        firstFrameReady,
        // A latched-loaded clip in a readyState dip is buffering,
        // not loading-from-scratch and never un-loaded.
        isLoading: loaded ? false : status.isLoading,
      });
    },
    reset() {
      generation = 0;
      loaded = false;
      firstFrameReady = false;
    },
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
  // An errorCode with no error string is the same failure:
  // normalizeStatus synthesizes the message, and this stays
  // consistent even on a status that skipped normalization.
  if (!status?.error && !status?.errorCode) return null;
  return Object.assign(new Error(
    status.error || 'O player nativo relatou uma falha sem mensagem.'), {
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

/**
 * Every field a consumer can react to belongs in the signature:
 * omitting volume/muted/rate/error/http/dimensions suppressed a
 * real change because position and playing state happened to
 * repeat, leaving the UI on the previous value.
 */
function statusSignature(status, generation) {
  const diagnostic = status?.diagnostic || {};
  return [
    generation, status?.mediaType || '', status?.isLoaded, status?.isLoading,
    status?.firstFrameReady, status?.surfaceVisible === true,
    // A click / heartbeat / drift change must dispatch even
    // when position and playing repeat: omitting
    // mouseActivityMs swallowed HUD wakes, and omitting the
    // heartbeat starved the frozen-frame watchdog.
    status?.mouseActivityMs || 0, status?.pointerDownMs || 0,
    status?.pointerDownX ?? -1, status?.pointerDownY ?? -1,
    status?.presentedFrames ?? -1,
    status?.presentedMediaTimeMs ?? -1,
    status?.clipRoute || '', status?.driftMs || 0,
    status?.seekGeneration || 0, status?.seekPending === true,
    status?.isPlaying, status?.isBuffering,
    status?.positionMillis, status?.durationMillis,
    status?.playableDurationMillis, status?.didJustFinish,
    status?.error || '', status?.errorCode || '', status?.httpStatus || 0,
    status?.volume, status?.isMuted, status?.rate,
    status?.videoWidth || 0, status?.videoHeight || 0,
    status?.audioEngine === true,
    diagnostic.code || '', diagnostic.stage || '',
    diagnostic.nativeCode ?? '',
    status?.transition?.eventSeq || 0,
    status?.transition?.state || status?.transitionState || '',
    status?.transition?.event || status?.transitionEvent || '',
    status?.isTransitioning === true, status?.transitionCompleted === true,
  ].join('|');
}

/**
 * Dispatch gate for the single native engine: identical repeats
 * are dropped, and didJustFinish (an event, not state) is
 * reported once per load generation. An explicit seek (any
 * target) or playing back inside the track re-arms the finish,
 * so a replayed track can finish again; pause/resume at the
 * end cannot re-report it.
 */
function createStatusDispatchGate() {
  let lastSignature = '';
  let finishedGeneration = null;
  const rearmIfInsideTrack = (generation, positionMs, durationMs) => {
    if (finishedGeneration !== generation) return;
    const position = Number(positionMs) || 0;
    const duration = Number(durationMs) || 0;
    if (position <= 0 || (duration > 0 && position < duration - 3000)) {
      finishedGeneration = null;
    }
  };
  return {
    accept(status, generation, force = false) {
      let next = status;
      if (next?.didJustFinish) {
        if (finishedGeneration === generation) {
          next = {...next, didJustFinish: false};
        } else {
          finishedGeneration = generation;
        }
      } else {
        rearmIfInsideTrack(
          generation, next?.positionMillis, next?.durationMillis);
      }
      const signature = statusSignature(next, generation);
      if (!force && signature === lastSignature) return null;
      lastSignature = signature;
      return next;
    },
    noteSeek(generation, positionMs, durationMs) {
      // An explicit seek re-arms unconditionally (matching
      // generation only): seeking into the last 3s -- or to
      // the very end -- is still a replay the user asked for,
      // and its finish must report. The inside-track guard
      // stays on the status path, where pause/resume at the
      // end must not re-report. position/duration are kept in
      // the signature for callers; they no longer gate this.
      void positionMs; void durationMs;
      if (finishedGeneration === generation) {
        finishedGeneration = null;
      }
      lastSignature = '';
    },
    resetSignature() { lastSignature = ''; },
    reset() { lastSignature = ''; finishedGeneration = null; },
  };
}

/**
 * One error shape for every rewrap (status -> onError -> pending
 * gate -> status handler): code AND errorCode, http status,
 * diagnostic, stage and native evidence all survive, because
 * the recovery ladder keys on exactly those fields.
 */
function videoErrorPayload(input, fallbackMessage = 'Falha no videoclipe.') {
  const message = String(input?.message || input?.error || input
    || fallbackMessage);
  const code = input?.code || input?.errorCode
    || input?.diagnostic?.code || 'PLAYER_LOAD_ERROR';
  return Object.assign(new Error(message), {
    code,
    errorCode: code,
    httpStatus: Math.max(0, Number(input?.httpStatus
      ?? input?.diagnostic?.httpStatus) || 0),
    nativeLog: input?.nativeLog || input?.diagnostic?.nativeLog || '',
    diagnostic: input?.diagnostic || null,
    stage: input?.stage || input?.diagnostic?.stage || null,
    videoWidth: Math.max(0, Number(input?.videoWidth) || 0),
    videoHeight: Math.max(0, Number(input?.videoHeight) || 0),
    ...nativeDiagnostics(input),
  });
}

function errorNotificationKey(error) {
  return [error?.code || error?.errorCode || '',
    error?.message || error?.error || '',
    error?.httpStatus || 0].join('|');
}

module.exports = {
  buildLoadRequest,
  isDashClipSource, normalizeStatus, statusError, statusLoadError, extensionOf, nativeDiagnostics,
  sanitizeWindowsHeaders, loadingStatus, upgradeArtworkUrl, formatAlbumLine, formatArtistLine,
  assertPlayableMediaUrl, clampProgressUpdateIntervalMillis, clampTimelineMs,
  statusSignature, createStatusDispatchGate, createLoadedLatch,
  videoErrorPayload,
  errorNotificationKey,
};
