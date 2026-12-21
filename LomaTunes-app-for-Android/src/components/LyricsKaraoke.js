/**
 * Progressive karaoke fill (word/syllable sync) for LyricsView: timed
 * segments painted from the real player clock. Split from LyricsView.
 *
 * The fill is a native-driver transform animation, never a JS-driven
 * width: animating clip width from a JS rAF loop forced a Fabric
 * shadow-tree commit + Yoga layout on every display frame while
 * playing (Davi's 0.6.3 test: 40-50% CPU playing, 0-0.7% paused;
 * the earlier per-frame setState cuts never touched this). Each
 * segment now gets one Animated.timing (linear, native driver) for
 * its own start/end window, scheduled once per line; the reveal is
 * a counter-translated clip (clip moves right, green text moves
 * left by the same amount, so glyphs never move or deform and no
 * layout property changes per frame). A 500ms drift check
 * reschedules only when the real clock disagrees (seek/buffering).
 */

import React, { useRef, useEffect, useMemo, useCallback, useState } from 'react';
import { View, Text, Animated, Easing } from 'react-native';

import { monotonicNowMs } from '../services/diagnosticsService';
import {
  segmentProgress, layoutSegments, groupSegmentsIntoWords,
  karaokeDisplayPosition,
} from '../services/lyricsEngine';
import { lyricsViewStyles as styles } from './LyricsView.styles';

// painted bright left-to-right following the REAL player position. Line
// sync never reaches this component (current visual behavior preserved).
//
// Word spaces are an explicit margin (measured space width), never a
// trailing space inside the Text: RN trims trailing whitespace when
// measuring, which collapsed "Quaking reality" into one word. Syllable
// segments inside a word (Latin or Korean) get no margin and stay joined.
//
// fillValue is segment PROGRESS (0..1), not pixels. The green text is
// revealed by two opposite translateX transforms driven by that one
// value: the clip window slides in from the left while the text
// counter-slides, so the visible green region is exactly [0, p*width]
// with the glyphs fixed -- identical pixels to the old width clip,
// but transform-only, so the native driver can run it on the
// compositor with zero JS/layout/commit work per frame.
const SegmentWord = React.memo(function SegmentWord({ segment, fillValue, fontSize, color }) {
  const [width, setWidth] = useState(0);
  const lineHeight = Math.round(fontSize * 1.38);
  const onLayout = useCallback((event) => {
    const measured = Math.ceil(event.nativeEvent.layout.width);
    if (measured > 0) {
      setWidth((previous) => (Math.abs(previous - measured) > 0.5 ? measured : previous));
    }
  }, []);
  const containerStyle = useMemo(
    () => ({ position: 'relative', flexShrink: 0 }),
    []
  );
  const baseStyle = useMemo(
    () => ({ fontSize, lineHeight, fontWeight: '800', color, opacity: 0.35 }),
    [fontSize, lineHeight, color]
  );
  const fillStyle = useMemo(
    () => ({ fontSize, lineHeight, fontWeight: '800', color: '#1db954', width: width + 4, flexShrink: 0 }),
    [fontSize, lineHeight, width]
  );
  const clipStyle = useMemo(() => ({
    width,
    height: '100%',
    overflow: 'hidden',
    transform: [{
      translateX: fillValue.interpolate({
        inputRange: [0, 1],
        outputRange: [-width, 0],
        extrapolate: 'clamp',
      }),
    }],
  }), [fillValue, width]);
  const fillTextStyle = useMemo(() => ({
    width: width + 4,
    transform: [{
      translateX: fillValue.interpolate({
        inputRange: [0, 1],
        outputRange: [width, 0],
        extrapolate: 'clamp',
      }),
    }],
  }), [fillValue, width]);
  return (
    <View style={containerStyle} onLayout={onLayout}>
      <Text style={baseStyle} allowFontScaling={false}>{segment.text}</Text>
      {/* Always mounted (progress 0 until sung): mounting the green
          overlay mid-word was a visible hitch. No numberOfLines: it
          truncates with a tail ellipsis on Android/Windows. */}
      <View style={styles.segmentClip} pointerEvents="none">
        <Animated.View style={clipStyle}>
          <Animated.View style={fillTextStyle}>
            <Text style={fillStyle} allowFontScaling={false}>{segment.text}</Text>
          </Animated.View>
        </Animated.View>
      </View>
    </View>
  );
});

export const SegmentText = React.memo(function SegmentText({ segments, lineText, clockRef, isPlaying, pausedPositionMs, fontSize, color, alignment }) {
  const laidOut = useMemo(() => layoutSegments(segments, lineText), [segments, lineText]);
  const hasSpace = useMemo(() => laidOut.some((segment) => segment.spaceAfter), [laidOut]);
  const words = useMemo(() => groupSegmentsIntoWords(laidOut), [laidOut]);
  const segmentIndexByObject = useMemo(
    () => new Map(laidOut.map((segment, index) => [segment, index])),
    [laidOut]
  );
  // One Animated.Value (progress 0..1) per segment, seeded at the
  // current clock position so an already-sung segment is green on
  // the line's first frame.
  const fillValues = useMemo(() => {
    const displayMs = pausedPositionMs != null
      ? pausedPositionMs
      : karaokeDisplayPosition(clockRef.current, monotonicNowMs(), isPlaying);
    return laidOut.map((segment) => new Animated.Value(segmentProgress(segment, displayMs)));
    // Seed only: scheduling below owns every later value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laidOut]);

  // Schedule every segment's fill once from the real clock. Playing:
  // one native-driver timing per not-yet-finished segment (delay
  // until its start, linear over its window). Paused/seek preview:
  // values are set once and nothing animates.
  useEffect(() => {
    let animations = [];
    let driftTimer = null;
    let anchor = null;
    const stopAll = () => {
      animations.forEach((animation) => animation.stop());
      animations = [];
    };
    const schedule = (displayMs) => {
      stopAll();
      anchor = { displayMs, at: monotonicNowMs() };
      laidOut.forEach((segment, index) => {
        const value = fillValues[index];
        value.setValue(segmentProgress(segment, displayMs));
        if (!isPlaying) return;
        const startMs = Number(segment.startMs) || 0;
        const endMs = Number(segment.endMs) || startMs;
        if (endMs <= displayMs || endMs <= startMs) return;
        const animation = Animated.timing(value, {
          toValue: 1,
          delay: Math.max(0, startMs - displayMs),
          duration: endMs - Math.max(displayMs, startMs),
          easing: Easing.linear,
          useNativeDriver: true,
          isInteraction: false,
        });
        animations.push(animation);
        animation.start();
      });
    };
    schedule(pausedPositionMs != null
      ? pausedPositionMs
      : karaokeDisplayPosition(clockRef.current, monotonicNowMs(), isPlaying));
    if (isPlaying) {
      // The native animations run on their own clock; the media
      // clock can still jump (seek inside the same line, buffering
      // stall, sample correction). Check twice a second -- no
      // render, no commit unless a real drift forces a reschedule.
      driftTimer = setInterval(() => {
        const now = monotonicNowMs();
        const actual = karaokeDisplayPosition(clockRef.current, now, true);
        const expected = anchor.displayMs + (now - anchor.at);
        if (Math.abs(actual - expected) > 180) schedule(actual);
      }, 500);
    }
    return () => {
      stopAll();
      if (driftTimer) clearInterval(driftTimer);
    };
  }, [isPlaying, pausedPositionMs, laidOut, fillValues, clockRef]);

  // Real space advance for this font size/weight, measured once from a
  // hidden "x x" vs "xx" probe (an internal space is never trimmed);
  // the 0.28em estimate only covers the first frame / a failed probe.
  const [spaceWidth, setSpaceWidth] = useState(() => Math.round(fontSize * 0.28));
  const probeWidthsRef = useRef({});
  useEffect(() => {
    probeWidthsRef.current = {};
    setSpaceWidth(Math.round(fontSize * 0.28));
  }, [fontSize]);
  const measureProbe = useCallback((kind, event) => {
    probeWidthsRef.current[kind] = event.nativeEvent.layout.width;
    const { withSpace, without } = probeWidthsRef.current;
    if (withSpace > 0 && without > 0) {
      const measured = withSpace - without;
      if (measured > 1) {
        setSpaceWidth((previous) => (Math.abs(previous - measured) > 0.5 ? measured : previous));
      }
    }
  }, []);
  const measureWithSpace = useCallback((event) => measureProbe('withSpace', event), [measureProbe]);
  const measureWithout = useCallback((event) => measureProbe('without', event), [measureProbe]);
  const probeStyle = useMemo(
    () => ({ fontSize, lineHeight: Math.round(fontSize * 1.38), fontWeight: '800' }),
    [fontSize]
  );

  const rowStyle = useMemo(
    () => ({ flexDirection: 'row', flexWrap: 'wrap', justifyContent: alignment === 'left' ? 'flex-start' : 'center' }),
    [alignment]
  );
  return (
    <View style={rowStyle}>
      {hasSpace && (
        <View style={styles.spaceProbe} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Text style={probeStyle} onLayout={measureWithSpace}>x x</Text>
          <Text style={probeStyle} onLayout={measureWithout}>xx</Text>
        </View>
      )}
      {words.map((word, wordIndex) => (
        // One flex item per WORD: wrapping happens only between words, so a
        // long word that does not fit moves whole to the next visual line
        // instead of splitting mid-word between its syllable segments.
        <View
          key={`w${wordIndex}-${word.segments[0].startMs}`}
          style={{ flexDirection: 'row', flexShrink: 0, marginRight: word.spaceAfter ? spaceWidth : 0 }}
        >
          {word.segments.map((segment) => {
            const segmentIndex = segmentIndexByObject.get(segment) || 0;
            return (
              <SegmentWord
                key={`${segmentIndex}-${segment.startMs}-${segment.text}-${fontSize}`}
                segment={segment}
                fillValue={fillValues[segmentIndex]}
                fontSize={fontSize}
                color={color}
              />
            );
          })}
        </View>
      ))}
    </View>
  );
});
