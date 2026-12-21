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

export function getUrlExpiryMs(url) {
  const match = String(url || '').match(/[?&](?:expire|exp|expires|deadline)=(\d+)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : null;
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
  const source = { uri, overrideFileExtensionAndroid: extension };
  const headers = normalizePlayerHeaders(stream.headers || stream.http_headers);
  if (headers) source.headers = headers;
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
  return source;
}
