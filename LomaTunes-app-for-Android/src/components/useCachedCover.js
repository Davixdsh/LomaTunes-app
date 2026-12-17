import { useEffect, useState } from 'react';
import {
  getCachedCoverUrl,
  onCoverCacheChange,
  warmCoverCache,
} from '../services/coverCacheService';

/**
 * Cached hi-res cover (LRC.RED) for a track, or null. Re-renders when the
 * cover cache loads or a new cover is remembered/cleared, so Home cards
 * swap the YouTube thumbnail for the cached cover as soon as it exists.
 */
export default function useCachedCover(track) {
  const [coverUrl, setCoverUrl] = useState(() => getCachedCoverUrl(track));
  const trackKey = track ? `${track.id || track.videoId || ''}::${track.artist || ''}::${track.title || ''}` : '';

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      if (mounted) setCoverUrl(getCachedCoverUrl(track));
    };
    refresh();
    warmCoverCache().then(refresh).catch(() => {});
    const unsubscribe = onCoverCacheChange(refresh);
    return () => {
      mounted = false;
      unsubscribe();
    };
    // track identity is captured by trackKey; the object itself may be a
    // fresh literal on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey]);

  return coverUrl;
}
