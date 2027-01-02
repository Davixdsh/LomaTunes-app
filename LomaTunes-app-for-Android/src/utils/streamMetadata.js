/** Shared stream metadata rules for player, cache and prefetch. */
import { cleanArtistName } from '../services/artistService';
const MANAGED_HEADERS = new Set(['user-agent', 'accept-encoding']);

export function normalizePlayerHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const normalized = Object.fromEntries(Object.entries(headers)
    .filter(([key]) => !MANAGED_HEADERS.has(String(key).toLowerCase()))
    .map(([key, value]) => [key, String(value)]));
  return Object.keys(normalized).length ? normalized : undefined;
}

// Durations arrive as seconds, "3:45"/"1:02:03" strings, or
// durationMs. Number("3:45") is NaN; feeding that to the engine
// as 0 made every transition plan DurationUnknown, so the
// crossfade never started.
export function parseDurationMs(value) {
  if (value && typeof value === 'object') {
    const direct = Number(value.durationMs ?? value.durationMillis);
    if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
    return parseDurationMs(value.durationSeconds ?? value.duration);
  }
  if (typeof value === 'string' && value.includes(':')) {
    const parts = value.split(':').map((part) => Number(part));
    if (parts.length >= 2 && parts.length <= 3
      && parts.every((part) => Number.isFinite(part) && part >= 0)) {
      const seconds = parts.reduce((acc, part) => acc * 60 + part, 0);
      return seconds > 0 ? Math.round(seconds * 1000) : 0;
    }
    return 0;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.round(seconds * 1000) : 0;
}

export function getUrlExpiryMs(url) {
  const match = String(url || '').match(/[?&](?:expire|exp|expires|deadline)=(\d+)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : null;
}

/** Same YouTube video across URI forms (music/www/youtu.be, extra
 * params): a prefetched URL must be reused on advance even when the
 * resolved URI spelling differs from the prefetch-time spelling. */
export function sameVideoUri(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const id = (uri) => {
    const match = String(uri).match(/(?:[?&]v=|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return match ? match[1] : null;
  };
  const left = id(a); const right = id(b);
  return Boolean(left && right && left === right);
}

/** Container extension is not the source type: HLS can carry MP4/AAC. */
export function createPlaybackSource(stream, mediaType = 'audio', trackMeta = null) {
  const uri = stream?.url || '';
  if (!/^(https?|file):\/\//i.test(uri) && !/^[A-Za-z]:[\\/]/.test(uri) || /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/watch|youtu\.be\/)/i.test(uri)) {
    throw Object.assign(new Error('A extração não retornou uma URL de mídia reproduzível.'), { code: 'STREAM_INVALID_MEDIA_URL' });
  }
  const format = typeof stream.format === 'object' ? stream.format || {} : {};
  if (mediaType === 'video' && (format.acodec === 'none' || format.vcodec === 'none')) {
    throw Object.assign(new Error('A fonte de vídeo precisa conter imagem e áudio na mesma transmissão.'), { code: 'STREAM_INCOMPATIBLE_FORMAT' });
  }
  const protocol = stream.protocol || format.protocol || '';
  const mime = stream.mimeType || stream.mime_type || format.mime_type || '';
  const path = uri.split(/[?#]/)[0];
  const extension = /m3u8|mpegurl|\/manifest\/hls/i.test(`${protocol} ${mime} ${path}`)
    ? 'm3u8' : /dash\+xml|\.mpd$/i.test(`${mime} ${path}`) ? 'mpd'
      : stream.playback_ext || format.playback_ext || stream.ext || format.ext || (mediaType === 'video' ? 'mp4' : 'm4a');
  const source = {
    uri,
    overrideFileExtensionAndroid: extension,
    ext: extension,
    mimeType: mime || '',
    protocol: protocol || '',
    mediaType,
    // Preserve codec/dimension metadata (audit item 83): the
    // downstream guard and the native surface key on these, and
    // dropping them made a known video-only/non-AVC stream look
    // like unknown metadata.
    vcodec: String(format.vcodec || stream.vcodec || '').toLowerCase(),
    acodec: String(format.acodec || stream.acodec || '').toLowerCase(),
    codecs: String(stream.codecs || format.codecs || ''),
    width: Math.max(0, Number(stream.width || format.width) || 0),
    height: Math.max(0, Number(stream.height || format.height) || 0),
    fps: Math.max(0, Number(stream.fps || format.fps) || 0),
    quality: String(stream.quality || format.quality || ''),
    formatId: String(stream.formatId || stream.format_id
      || format.formatId || format.format_id || ''),
  };
  const headers = normalizePlayerHeaders(stream.headers || stream.http_headers);
  if (headers) source.headers = headers;
  // In-flow DASH clip (Davi 2026-12-29): the manifest + the two
  // signed side URLs/headers ride to the Windows native proxy,
  // which joins video+audio in Shaka without remux. Android's
  // expo-av ignores these fields; its clip path is unchanged.
  if (mediaType === 'video' && stream.dashManifest) {
    source.dashManifest = String(stream.dashManifest);
    source.dashVideoUrl = String(stream.dashVideoUrl || '');
    source.dashAudioUrl = String(stream.dashAudioUrl || '');
    source.dashVideoHeaders = normalizePlayerHeaders(
      stream.dashVideoHeaders) || {};
    source.dashAudioHeaders = normalizePlayerHeaders(
      stream.dashAudioHeaders) || {};
    source.preparation = 'dash-stream';
  }
  if (stream.clipRoute) source.clipRoute = String(stream.clipRoute);
  // Track identity rides along for the Windows SMTC flyout (volume menu):
  // without it the native DisplayUpdater got empty strings and Windows
  // fell back to showing "LomaTunes.exe". Android's expo-av ignores the
  // extra fields. Album may arrive as a string or an {name} object.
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
  // The clip's duration is its own (audit item 85): a video
  // source never inherits the audio version's duration, which
  // clamped aligned flips and misreported the timeline. An
  // explicit clip durationMs on the meta is the counterpart's.
  const explicitMetaMs = Number(meta?.durationMs ?? meta?.durationMillis);
  const durationMs = parseDurationMs(stream)
    || (Number.isFinite(explicitMetaMs) && explicitMetaMs > 0
      ? Math.round(explicitMetaMs) : 0)
    || (mediaType === 'video' ? 0 : parseDurationMs(meta));
  if (durationMs > 0) source.durationMillis = durationMs;
  // Identity of the version actually loaded (audit item 84):
  // the clip id for video, never the audio slot id, so native
  // dedupe cannot see audio and clip as the same track.
  const trackId = mediaType === 'video'
    ? (stream.videoId || meta?.clipVideoId || meta?.videoId || meta?.id)
    : (meta?.videoId || meta?.id || stream.videoId);
  if (trackId) source.trackId = String(trackId);
  return source;
}
