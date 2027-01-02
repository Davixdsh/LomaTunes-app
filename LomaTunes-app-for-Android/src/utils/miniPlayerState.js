/**
 * Pure state/action contract for the Windows floating miniplayer.
 *
 * The miniplayer is a native always-on-top Win32 window (Spotify-style
 * picture-in-picture Davi asked for): cover, title/artist, hover controls,
 * progress with seek, and lyrics in place of the cover. The shared Player
 * pushes this JSON state to the LomaTunesMiniPlayer TurboModule and receives
 * actions back. Android never shows the button and never loads the module;
 * these helpers stay platform-free so they are unit-testable in Node.
 */
import { cleanArtistName } from '../services/artistService';
import { pickLargestArtworkUrl, upgradeArtworkUrl } from './artworkUrl';

export const MINI_PLAYER_ACTIONS = [
  'toggle',
  'next',
  'previous',
  'seek',
  'close',
  'open',
];

/**
 * Build the JSON-serializable state the native window renders.
 * Lyrics lines arrive with `time` in SECONDS (lyricsEngine shape) and leave
 * in milliseconds, matching every other player position. Plain (unsynced)
 * lyrics are sent as text lines with no timestamps invented.
 */
export function buildMiniPlayerState({
  track,
  isPlaying,
  positionMs,
  durationMs,
  lyricsData,
  lyricsStatus,
} = {}) {
  const synced = !!(lyricsData && lyricsData.synced === true && Array.isArray(lyricsData.lines));
  const lines = synced
    ? lyricsData.lines
      .filter((line) => line && typeof line.text === 'string')
      .map((line) => ({
        timeMs: Math.max(0, Math.round((Number(line.time) || 0) * 1000)),
        text: line.text,
        // Word/syllable segments ride along so the miniplayer paints the
        // same green karaoke fill as the normal Player (it only had the
        // line text before, so its lyrics changed with no animation).
        // spaceAfter mirrors layoutSegments: provider whitespace or a
        // space in the line text between this segment and the next.
        segments: Array.isArray(line.segments)
          ? line.segments
            .map((segment, index, all) => {
              const raw = String(segment?.text || '');
              const text = raw.trim();
              if (!text) return null;
              let spaceAfter = /\s$/.test(raw)
                || /^\s/.test(String(all[index + 1]?.text || ''));
              if (!spaceAfter) {
                const at = line.text.indexOf(text);
                if (at >= 0 && /^\s/.test(line.text.slice(at + text.length))) {
                  spaceAfter = true;
                }
              }
              return {
                text,
                startMs: Math.max(0, Math.round(Number(segment.startMs) || 0)),
                endMs: Math.max(0, Math.round(Number(segment.endMs) || 0)),
                spaceAfter,
              };
            })
            .filter(Boolean)
          : [],
      }))
    : [];
  const plainText = !synced && typeof lyricsData?.plainText === 'string'
    ? lyricsData.plainText.trim()
    : '';
  return {
    title: String(track?.title || '—'),
    artist: cleanArtistName(track?.artist),
    // The native window decodes with GDI+, which has no WebP codec: prefer
    // the original (JPEG) artwork and keep the hi-res LRC.RED cover as the
    // fallback the native side tries second. A local offline cover file
    // wins over both (it works with no internet), except WebP, which
    // GDI+ cannot decode.
    // High quality first (Davi 2026-12-26: miniplayer cover was
    // sometimes low quality): Google artwork upgraded to 1080 and
    // sized covers requested at 1080, originals kept as fallback.
    coverUrl: String((() => {
      const local = /^file:\/\//i.test(track?.artworkUrl || '')
        && !/\.webp(\?|$)/i.test(track?.artworkUrl || '');
      if (local) return track.artworkUrl;
      const chosen = pickLargestArtworkUrl(track) || track?.artworkFallbackUrl || track?.artworkUrl || '';
      return upgradeArtworkUrl(chosen, 1080)
        || String(chosen).replace(/([?&]size=)\d+/, '$11080')
          .replace(/\/(?:hqdefault|mqdefault|default)\.jpg(?=[?#]|$)/i,
            '/maxresdefault.jpg');
    })()),
    coverFallbackUrl: String(track?.artworkFallbackUrl || track?.artworkUrl || ''),
    isPlaying: isPlaying === true,
    positionMs: Math.max(0, Math.round(Number(positionMs) || 0)),
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    lyricsStatus: lines.length || plainText ? 'ready' : String(lyricsStatus || 'unavailable'),
    lyricsSynced: synced && lines.length > 0,
    lyricsLines: lines,
    lyricsPlainText: plainText,
  };
}

/** Parse a native action event; returns null for anything unknown. */
export function parseMiniPlayerAction(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }
  const action = parsed && typeof parsed.action === 'string' ? parsed.action : null;
  if (!action || !MINI_PLAYER_ACTIONS.includes(action)) return null;
  if (action === 'seek') {
    const positionMs = Number(parsed.positionMs);
    if (!Number.isFinite(positionMs) || positionMs < 0) return null;
    return { action, positionMs: Math.round(positionMs) };
  }
  return { action };
}
