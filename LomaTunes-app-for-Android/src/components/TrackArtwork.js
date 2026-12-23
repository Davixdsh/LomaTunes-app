/**
 * TrackArtwork - LomaTunes Mobile
 *
 * Display without distorting the original aspect ratio. In the Player,
 * onAspectRatio lets the reserved space adapt to the image's real format.
 *
 * Google-hosted artwork is requested at a larger size (1080 in the
 * player, a moderate 512 in lists) with the original URL as fallback.
 * It also handles failing URLs: tries other available artwork (thumbnail
 * normalized from the videoId etc.) and, if none loads, shows the
 * placeholder instead of breaking the layout.
 */

import React, { useState, useEffect, useMemo } from 'react';
import { View, Text, Image } from 'react-native';
import { buildArtworkCandidates, squareArtworkUrl } from '../utils/artworkUrl';

// Memoized: queue grids render up to 50 artworks and the Player
// re-renders on every 500ms position publish; identical props
// must not re-render/rebuild candidates for every card.
function TrackArtwork({
  uri,
  videoId,
  extraUris,
  style,
  placeholderText = '♪',
  resizeMode = 'contain',
  onAspectRatio,
  highResolution = false,
  squareCrop = false,
  blurRadius,
  onArtworkLoad,
  onArtworkError,
  children,
}) {
  const candidates = useMemo(() => {
    const list = buildArtworkCandidates(uri, videoId, extraUris, highResolution);
    if (!squareCrop) return list;
    const square = squareArtworkUrl(uri);
    return square ? [square, ...list.filter(item => item !== square)] : list;
  }, [uri, videoId, extraUris, highResolution, squareCrop]);
  const [index, setIndex] = useState(0);

  // When the artwork changes (new song/artist in the same instance), restart
  // the attempt from the first available URL.
  useEffect(() => {
    setIndex(0);
  }, [uri, videoId, highResolution]);

  const current = candidates[index];
  useEffect(() => { if (!current) onArtworkError?.(null); }, [current, onArtworkError]);

  if (!current) {
    return (
      <View style={[styles.fill, style, styles.clip, styles.placeholder]} pointerEvents="none">
        {children != null ? children : <Text style={styles.placeholderText}>{placeholderText}</Text>}
      </View>
    );
  }

  return (
    <View style={[styles.fill, style, styles.clip]}>
      {children}
      <Image
        key={current}
        source={{ uri: current }}
        style={[styles.fill, style]}
        resizeMode={resizeMode}
        blurRadius={blurRadius}
        onLoad={event => {
          const { width, height } = event.nativeEvent?.source || {};
          if (width > 0 && width <= 120 && /\/(?:maxresdefault|sddefault)\.jpg$/.test(current)) {
            setIndex(previous => Math.min(previous + 1, candidates.length));
            return;
          }
          if (width > 0 && height > 0) onAspectRatio?.(width / height);
          onArtworkLoad?.(current);
        }}
        onError={() => { const next = Math.min(index + 1, candidates.length); if (next >= candidates.length) onArtworkError?.(current); setIndex(next); }}
      />
    </View>
  );
}

export default React.memo(TrackArtwork);

const styles = {
  fill: {
    width: '100%',
    height: '100%',
  },
  clip: {
    overflow: 'hidden',
  },
  placeholder: {
    backgroundColor: '#3d3d3d',
    justifyContent: 'center',
    alignItems: 'center',
  },
  placeholderText: {
    fontSize: 24,
    color: '#727272',
    textAlign: 'center',
  },
};
