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

import React, { useState, useEffect, useLayoutEffect, useMemo } from 'react';
import { View, Text, Image } from 'react-native';
import {
  advanceArtworkCandidate,
  buildArtworkCandidates,
  cachedArtworkAspect,
  initialArtworkCandidateIndex,
  rememberArtworkFailed,
  rememberArtworkLoaded,
  squareArtworkUrl,
} from '../utils/artworkUrl';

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
  transparentPlaceholder = false,
  recordFailures = true,
  children,
}) {
  const candidates = useMemo(() => {
    const list = buildArtworkCandidates(uri, videoId, extraUris, highResolution);
    if (!squareCrop) return list;
    const square = squareArtworkUrl(uri);
    return square ? [square, ...list.filter(item => item !== square)] : list;
  }, [uri, videoId, extraUris, highResolution, squareCrop]);
  // Candidate state is keyed by the exact candidate list and reset
  // SYNCHRONOUSLY during render when it changes. The old useEffect
  // reset rendered one frame of the new track with the previous
  // track's exhausted index (grey placeholder), and a stale onError
  // from the previous image could then advance the new list to the
  // placeholder permanently (Davi 0.1.1Testing: cover <1s, then grey
  // cover + backdrop while queue covers loaded fine).
  const signature = candidates.join('|');
  // Start at the candidate another LomaMix layer already proved
  // (preload/current/outgoing are separate instances): restarting
  // at 0 retried a nonexistent maxresdefault on the outgoing layer,
  // which mounted transparent during the fade. Known-failed URIs
  // are skipped the same way.
  const initialIndex = initialArtworkCandidateIndex(candidates);
  const [attempt, setAttempt] = useState(
    { signature, index: initialIndex, loaded: null });
  if (attempt.signature !== signature) {
    setAttempt({ signature, index: initialIndex, loaded: null });
  }
  const index = attempt.signature === signature ? attempt.index : initialIndex;
  // Aspect proven by the preload layer applies before paint, so a
  // rectangular cover keeps its frame size through the whole
  // transition instead of resetting square until the load lands.
  useLayoutEffect(() => {
    const aspect = cachedArtworkAspect(candidates);
    if (aspect) onAspectRatio?.(aspect);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
  const loaded = attempt.signature === signature ? attempt.loaded : null;
  // A candidate that already loaded stays on screen if later
  // candidates fail; placeholder only when nothing ever loaded.
  const current = candidates[index] || loaded;
  useEffect(() => { if (!current) onArtworkError?.(null); }, [current, onArtworkError]);
  const advanceFrom = (candidate) => {
    setAttempt(previous => {
      if (previous.signature !== signature) return previous;
      const nextIndex = advanceArtworkCandidate(previous.index, candidates, candidate);
      return nextIndex === previous.index ? previous : { ...previous, index: nextIndex };
    });
  };

  if (!current) {
    return (
      <View style={[styles.fill, style, styles.clip, styles.placeholder,
        transparentPlaceholder && styles.transparentPlaceholder]} pointerEvents="none">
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
            if (recordFailures) rememberArtworkFailed(current);
            advanceFrom(current);
            return;
          }
          const aspect = width > 0 && height > 0 ? width / height : null;
          rememberArtworkLoaded(current, aspect);
          if (aspect) onAspectRatio?.(aspect);
          setAttempt(previous => (previous.signature === signature && previous.loaded !== current
            ? { ...previous, loaded: current } : previous));
          onArtworkLoad?.(current);
        }}
        onError={() => {
          // Stale error from a previous track/URL must not advance
          // (or exhaust) the current candidate list.
          if (candidates[index] !== current) return;
          if (recordFailures) rememberArtworkFailed(current);
          if (index + 1 >= candidates.length && !loaded) onArtworkError?.(current);
          advanceFrom(current);
        }}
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
  // Hidden LomaMix preload/outgoing layers must never paint the
  // grey placeholder over the current cover/backdrop (Davi
  // 0.1.3Testing: entering the Player, cover+backdrop went grey
  // when the queue arrived and the preload layer mounted).
  transparentPlaceholder: {
    backgroundColor: 'transparent',
  },
  placeholderText: {
    fontSize: 24,
    color: '#727272',
    textAlign: 'center',
  },
};
