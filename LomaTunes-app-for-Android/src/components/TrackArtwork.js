/**
 * TrackArtwork - LomaTunes Mobile
 *
 * Display without distorting the original aspect ratio. In the Player,
 * onAspectRatio lets the reserved space adapt to the image's real format.
 *
 * It also handles failing URLs: tries other available artwork (thumbnail
 * normalized from the videoId etc.) and, if none loads, shows the
 * placeholder instead of breaking the layout.
 */

import React, { useState, useEffect } from 'react';
import { View, Text, Image } from 'react-native';

function upgradeGoogleArtwork(uri) {
  if (typeof uri !== 'string' || !/^https:\/\/lh[0-9]+\.googleusercontent\.com\//i.test(uri)) return null;
  const larger = uri.replace(/([=-][wh])(\d+)(?=[-&#?]|$)/g, (part, dimension, pixels) =>
    Number(pixels) < 800 ? `${dimension}800` : part);
  return larger !== uri ? larger : null;
}

function buildCandidates(uri, videoId, extraUris, highResolution) {
  const list = [];
  const push = (value) => {
    if (value && typeof value === 'string' && /^https?:\/\//i.test(value) && !list.includes(value)) {
      list.push(value);
    }
  };
  const id = String(videoId || '');
  const youtubeId = /^[A-Za-z0-9_-]{11}$/.test(id);
  if (highResolution) {
    push(upgradeGoogleArtwork(uri));
    if (typeof uri === 'string' && !/\/(?:default|mqdefault|hqdefault)\.jpg(?:\?|$)/i.test(uri)) push(uri);
    if (youtubeId) {
      push(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`);
      push(`https://i.ytimg.com/vi/${id}/sddefault.jpg`);
      push(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`);
    }
  }
  push(uri);
  if (Array.isArray(extraUris)) extraUris.forEach(push);
  else push(extraUris);

  if (youtubeId) {
    push(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`);
    push(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
  }
  return list;
}

export default function TrackArtwork({
  uri,
  videoId,
  extraUris,
  style,
  placeholderText = '♪',
  resizeMode = 'contain',
  onAspectRatio,
  highResolution = false,
  blurRadius,
  children,
}) {
  const candidates = buildCandidates(uri, videoId, extraUris, highResolution);
  const [index, setIndex] = useState(0);

  // When the artwork changes (new song/artist in the same instance), restart
  // the attempt from the first available URL.
  useEffect(() => {
    setIndex(0);
  }, [uri, videoId, highResolution]);

  const current = candidates[index];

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
        }}
        onError={() => setIndex((previous) => Math.min(previous + 1, candidates.length))}
      />
    </View>
  );
}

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
