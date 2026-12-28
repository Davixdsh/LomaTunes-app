/**
 * Windows replacement for the shared streamMetadata module (Metro redirects
 * `utils/streamMetadata` here; Android keeps its own file untouched).
 *
 * Differences from Android, by design:
 * - User-Agent / Referer / Origin extracted by yt-dlp are PRESERVED. The
 *   Android player manages its own UA, but the Windows native HTTP reader
 *   (Windows.Web.Http) must send exactly the headers the signed URL was
 *   issued for. Only hop-by-hop / framing headers are dropped:
 *   Accept-Encoding (HttpClient negotiates decompression; a forced gzip
 *   breaks byte ranges), Host, Range, Content-Length and Connection
 *   (the range reader sets its own).
 * - createPlaybackSource preserves mimeType/protocol/ext/mediaType so the
 *   native player can distinguish progressive and local sources instead
 *   of guessing from the URL alone. The Windows videoclip is progressive
 *   MP4 only (H.264/AAC, muxed or locally remuxed): adaptive manifests,
 *   WebM/other containers and known non-AVC/non-AAC codecs are rejected
 *   here with STREAM_INCOMPATIBLE_FORMAT, before any native load.
 */
import {cleanArtistName} from '../../../LomaTunes-app-for-Android/src/services/artistService';
// Same duration parsing as the shared module (duplicated: the
// Metro redirect would make importing it circular). "3:45"
// strings must not become NaN -> engine duration 0 ->
// DurationUnknown plan -> crossfade never starts.
export function parseDurationMs(value) {
  if (value && typeof value === 'object') {
    const direct = Number(value.durationMs ?? value.durationMillis);
    if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
    return parseDurationMs(value.durationSeconds ?? value.duration);
  }
  if (typeof value === 'string' && value.includes(':')) {
    const parts = value.split(':').map((part) => Number(part));
    if (parts.length >= 2 && parts.length <= 3
      && parts.every((part) => Number.isFinite(part) && part >= 0)
      && parts.slice(1).every((part) => part < 60)) {
      const seconds = parts.reduce((acc, part) => acc * 60 + part, 0);
      return seconds > 0 ? Math.round(seconds * 1000) : 0;
    }
    return 0;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.round(seconds * 1000) : 0;
}

const DROPPED_HEADERS = new Set([
  'accept-encoding',
  'host',
  'range',
  'content-length',
  'connection',
]);

export function normalizePlayerHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const normalized = Object.fromEntries(
    Object.entries(headers)
      .filter(([key, value]) =>
        value != null && String(value) !== '' &&
        !DROPPED_HEADERS.has(String(key).toLowerCase()))
      .map(([key, value]) => [key, String(value)]),
  );
  return Object.keys(normalized).length ? normalized : undefined;
}

export function sameVideoUri(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const id = (uri) => {
    const match = String(uri).match(
      /(?:[?&]v=|youtu\.be\/|\/(?:shorts|live|embed|v|clip)\/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/);
    return match ? match[1] : null;
  };
  const left = id(a); const right = id(b);
  return Boolean(left && right && left === right);
}

export function getUrlExpiryMs(url) {
  const match = String(url || '').match(/[?&](?:expire|exp|expires|deadline)=(\d+)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : null;
}

function incompatibleVideoError() {
  return Object.assign(
    new Error('O videoclipe precisa ser MP4 progressivo (H.264/AAC) no Windows.'),
    {code: 'STREAM_INCOMPATIBLE_FORMAT'},
  );
}

/**
 * Windows clip guard: MP4 container, AVC video, AAC audio whenever
 * the extraction actually knows them. Signed googlevideo MP4 URLs
 * carry no extension and sometimes no codec metadata; unknown is
 * allowed through and the native decode error stays specific.
 */
function codecOf(stream, format, key) {
  return String(format?.[key] || stream?.[key] || '').trim().toLowerCase();
}

function assertWindowsVideoMp4(stream, format, uri) {
  const protocol = String(stream.protocol || format.protocol || '').toLowerCase();
  const mimeType = String(stream.mimeType || stream.mime_type ||
    format.mime_type || format.mimeType || '').toLowerCase();
  const path = uri.split(/[?#]/)[0].toLowerCase();
  if (/m3u8|mpegurl|dash|mpd|webm/.test(`${protocol} ${mimeType}`) ||
      /\.(?:m3u8|mpd|webm|mkv|mov|avi|html?)$/.test(path)) {
    throw incompatibleVideoError();
  }
  const knownExt = String(stream.playback_ext || format.playback_ext ||
    stream.ext || format.ext || '').trim().toLowerCase().replace(/^\.+/, '');
  const pathExt = (path.match(/\.([a-z0-9]{2,5})$/) || [])[1] || '';
  const ext = knownExt || pathExt;
  if (ext && ext !== 'mp4') throw incompatibleVideoError();
  const vcodec = codecOf(stream, format, 'vcodec');
  const acodec = codecOf(stream, format, 'acodec');
  // Declared 'none' is a known missing side, not unknown metadata:
  // a video-only stream would play the clip silent, an audio-only
  // stream would paint the grey surface. Both are rejected here,
  // at the top level or inside format, before any native load.
  if (vcodec === 'none' || acodec === 'none') {
    throw Object.assign(
      new Error('A fonte de vídeo precisa conter imagem e áudio na mesma transmissão.'),
      {code: 'STREAM_INCOMPATIBLE_FORMAT'},
    );
  }
  if (vcodec && !/^(?:avc1|avc3|h264)/.test(vcodec)) {
    throw incompatibleVideoError();
  }
  if (acodec && !/^(?:mp4a|aac)/.test(acodec)) {
    throw incompatibleVideoError();
  }
  // A declared codecs list must name both sides of the muxed MP4.
  const mimeCodecs = (mimeType.match(/codecs\s*=\s*"?([^";]+)"?/) || [])[1] || '';
  if (mimeCodecs && !(/avc1|avc3/.test(mimeCodecs)
      && /mp4a|aac/.test(mimeCodecs))) {
    throw incompatibleVideoError();
  }
  if (/opus|vorbis|vp0?9|av01|hev1|hvc1/.test(mimeType)) {
    throw incompatibleVideoError();
  }
}

const YOUTUBE_PAGE_URL =
  /^https?:\/\/(?:[a-z0-9-]+\.)*(?:youtube(?:-nocookie)?\.com(?::\d+)?\/(?:watch|shorts|live|embed|v|clip|playlist)(?:[/?#]|$)|youtu\.be(?::\d+)?\/)/i;

export function createPlaybackSource(stream, mediaType = 'audio', trackMeta = null) {
  const uri = String(stream?.url || stream?.uri || '').trim();
  // Direct media only: YouTube page URLs are not media, and plain
  // http would expose the signed stream/headers in clear text.
  // Local files, drive/UNC paths and http loopback stay valid.
  const loopbackHttp = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i
    .test(uri);
  const playable = /^https:\/\//i.test(uri) || loopbackHttp
    || /^file:\/\//i.test(uri) || /^[A-Za-z]:[\\/]/.test(uri)
    || /^\\\\[^\\]+\\/.test(uri);
  if (!playable || YOUTUBE_PAGE_URL.test(uri)) {
    throw Object.assign(
      new Error('A extração não retornou uma URL de mídia reproduzível.'),
      {code: 'STREAM_INVALID_MEDIA_URL'},
    );
  }
  const format = typeof stream.format === 'object' ? stream.format || {} : {};
  if (mediaType === 'video') assertWindowsVideoMp4(stream, format, uri);
  else if (codecOf(stream, format, 'acodec') === 'none') {
    throw Object.assign(
      new Error('A fonte de áudio não contém áudio reproduzível.'),
      {code: 'STREAM_INCOMPATIBLE_FORMAT'},
    );
  }
  const protocol = stream.protocol || format.protocol || '';
  const mimeType = stream.mimeType || stream.mime_type || format.mime_type || format.mimeType || '';
  const extension = mediaType === 'video'
    ? 'mp4'
    : String(stream.playback_ext || format.playback_ext || stream.ext
      || format.ext || 'm4a').trim().toLowerCase().replace(/^\.+/, '') || 'm4a';
  // Prefer the raw extraction headers (format.http_headers) over an
  // already-filtered copy, so User-Agent survives every shared-code path.
  const headers = normalizePlayerHeaders(
    format.http_headers || stream.http_headers || stream.headers || format.headers,
  );
  const source = {
    uri,
    overrideFileExtensionAndroid: extension,
    ext: extension,
    mimeType,
    protocol,
    mediaType,
    // Preserve the extraction metadata the downstream codec guard
    // and quality log key on; dropping it here made a known
    // video-only/non-AVC stream look like unknown metadata.
    vcodec: codecOf(stream, format, 'vcodec'),
    acodec: codecOf(stream, format, 'acodec'),
    codecs: String(stream.codecs || format.codecs || ''),
    width: Math.max(0, Number(stream.width || format.width) || 0),
    height: Math.max(0, Number(stream.height || format.height) || 0),
    fps: Math.max(0, Number(stream.fps || format.fps) || 0),
    quality: String(stream.quality || format.quality || ''),
    formatId: String(stream.formatId || stream.format_id
      || format.formatId || format.format_id || ''),
  };
  if (headers) source.headers = headers;
  // Track identity for the SMTC flyout: the shared callers pass trackMeta
  // (usePlayerPlayback/mediaService), but this Windows adapter used to drop
  // the third argument, so buildLoadRequest only ever saw the fallback
  // title "LomaTunes" with no artist/album/cover (Davi's 0.3.0 test #4).
  const meta = trackMeta || stream.trackMeta || stream;
  const album = typeof meta?.album === 'string' ? meta.album : meta?.album?.name;
  if (meta?.title) source.title = String(meta.title);
  const cleanArtist = cleanArtistName(meta?.artist);
  if (cleanArtist) source.artist = cleanArtist;
  if (album) source.album = String(album);
  const artwork = meta?.artworkUrl || meta?.thumbnail;
  if (artwork) source.artworkUrl = String(artwork);
  // Metadata duration for players that cannot probe it themselves
  // (LomaAudioEngine status); expo-av/MediaPlayer ignore it.
  // The clip's duration is its own (audit item 85): never the
  // audio version's, which clamped aligned flips. An explicit
  // clip durationMs on the meta is the counterpart's.
  const explicitMetaMs = Number(meta?.durationMs ?? meta?.durationMillis);
  const durationMs = parseDurationMs(stream)
    || (Number.isFinite(explicitMetaMs) && explicitMetaMs > 0
      ? Math.round(explicitMetaMs) : 0)
    || (mediaType === 'video' ? 0 : parseDurationMs(meta));
  if (durationMs > 0) source.durationMillis = durationMs;
  // Identity of the version actually loaded (audit item 84):
  // the clip id for video, never the audio slot id.
  const trackId = mediaType === 'video'
    ? (stream.videoId || meta?.clipVideoId || meta?.videoId || meta?.id)
    : (meta?.videoId || meta?.id || stream.videoId);
  if (trackId) source.trackId = String(trackId);
  return source;
}
