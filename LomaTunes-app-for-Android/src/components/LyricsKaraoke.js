/**
 * Progressive karaoke fill (word/syllable sync) for LyricsView: timed
 * segments painted imperatively from the real player clock. Split from
 * LyricsView; the width-registry and per-frame painting rules that the
 * comments below describe are unchanged.
 */

import React, { useRef, useEffect, useMemo, useCallback, useState } from 'react';
import { View, Text, Animated, Easing } from 'react-native';

import { monotonicNowMs, logEvent } from '../services/diagnosticsService';
import { cancelFrame, requestFrame, smoothDisplayPosition } from '../utils/playbackClock';
import {
  segmentProgress, layoutSegments, groupSegmentsIntoWords,
  karaokeDisplayPosition,
} from '../services/lyricsEngine';
import { lyricsViewStyles as styles } from './LyricsView.styles';
import { LYRICS_ANIMATION, wordEmphasisIntervals, wordEmphasisLayout } from '../utils/lyricsAnimation';

// painted bright left-to-right following the REAL player position. Line
// sync never reaches this component (current visual behavior preserved).
//
// Word spaces are an explicit margin (measured space width), never a
// trailing space inside the Text: RN trims trailing whitespace when
// measuring, which collapsed "Quaking reality" into one word. Syllable
// segments inside a word (Latin or Korean) get no margin and stay joined.
//
// The fill is painted imperatively: SegmentText's rAF clock writes clip
// widths straight into per-segment Animated values, so a fill frame never
// re-renders React (the displayMs state version re-rendered the whole
// active line every frame and the lyrics felt like low FPS on Windows).
// Segment widths are registered from onLayout and painted immediately on
// registration; nothing ever clears that registry from an effect — that
// was the b2cc900 bug that left every green clip at width 0 (gray lyric).
const SegmentWord = React.memo(function SegmentWord({ segment, segmentIndex, fillValue, registerWidth, fontSize, color, spaceWidth }) {
  const [width, setWidth] = useState(0);
  const lineHeight = Math.round(fontSize * 1.38);
  const onLayout = useCallback((event) => {
    const measured = Math.ceil(event.nativeEvent.layout.width);
    if (measured > 0) {
      setWidth((previous) => (Math.abs(previous - measured) > 0.5 ? measured : previous));
      registerWidth(segmentIndex, measured);
    }
  }, [registerWidth, segmentIndex]);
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
  return (
    <View style={containerStyle} onLayout={onLayout}>
      <Text style={baseStyle} allowFontScaling={false}>{segment.text}</Text>
      {/* Always mounted (width 0 until sung): mounting the green overlay
          mid-word was a visible hitch. No numberOfLines: it truncates
          with a tail ellipsis on Android/Windows. The fixed-width fill
          text is clipped by the overflow-hidden Animated.View. */}
      <Animated.View style={[styles.segmentClip, { width: fillValue }]}>
        <Text style={fillStyle} allowFontScaling={false}>{segment.text}</Text>
      </Animated.View>
    </View>
  );
});

export const SegmentText = React.memo(function SegmentText({ segments, lineText, clockRef, isPlaying, pausedPositionMs, fontSize, color, alignment, syncLevel, wordEmphasisEnabled = false, declaredWordTiming = false }) {
  const laidOut = useMemo(() => layoutSegments(segments, lineText), [segments, lineText]);
  const hasSpace = useMemo(() => laidOut.some((segment) => segment.spaceAfter), [laidOut]);
  const words = useMemo(() => groupSegmentsIntoWords(laidOut), [laidOut]);
  const segmentIndexByObject = useMemo(
    () => new Map(laidOut.map((segment, index) => [segment, index])),
    [laidOut]
  );
  // One Animated.Value per segment clip; the rAF clock writes widths
  // directly to these values and React never re-renders for a fill frame.
  const fillValues = useMemo(
    () => laidOut.map(() => new Animated.Value(0)),
    [laidOut]
  );
  const emphasisIntervals = useMemo(
    () => (wordEmphasisEnabled ? wordEmphasisIntervals(words, syncLevel, declaredWordTiming) : []),
    [wordEmphasisEnabled, words, syncLevel, declaredWordTiming]
  );
  const emphasisValues = useMemo(
    () => words.map(() => new Animated.Value(0)),
    [words]
  );
  const emphasizedWordRef = useRef(-1);
  const emphasisIntervalRef = useRef(null);
  const emphasisAnimationRef = useRef(null);
  const updateWordEmphasis = useCallback((displayMs) => {
    // Per-frame: the cached interval covers almost every
    // frame of a word; only search again outside it.
    const cached = emphasisIntervalRef.current;
    const interval = cached && displayMs >= cached.startMs
      && displayMs < cached.endMs
      ? cached
      : emphasisIntervals.find(
        (item) => displayMs >= item.startMs && displayMs < item.endMs
      );
    emphasisIntervalRef.current = interval || null;
    const next = interval ? interval.wordIndex : -1;
    if (next === emphasizedWordRef.current) return;
    const previous = emphasizedWordRef.current;
    emphasizedWordRef.current = next;
    emphasisAnimationRef.current?.stop();
    // Snap every other word: stopping a parallel descent must never
    // leave an earlier word partly lifted for the rest of the line.
    emphasisValues.forEach((value, index) => {
      if (index !== previous && index !== next) value.setValue(0);
    });
    const animations = [];
    if (previous >= 0 && emphasisValues[previous]) {
      animations.push(Animated.timing(emphasisValues[previous], {
        toValue: 0, duration: 220, easing: Easing.out(Easing.ease),
        useNativeDriver: true, isInteraction: false,
      }));
    }
    if (next >= 0 && emphasisValues[next]) {
      animations.push(Animated.timing(emphasisValues[next], {
        toValue: 1, duration: 320, easing: Easing.out(Easing.ease),
        useNativeDriver: true, isInteraction: false,
      }));
    }
    if (!animations.length) return;
    emphasisAnimationRef.current = Animated.parallel(animations);
    emphasisAnimationRef.current.start();
  }, [emphasisIntervals, emphasisValues]);
  useEffect(() => {
    emphasizedWordRef.current = -1;
    emphasisValues.forEach((value) => value.setValue(0));
  }, [words, emphasisValues]);
  useEffect(() => () => {
    emphasisAnimationRef.current?.stop();
    emphasisValues.forEach((value) => value.stopAnimation());
  }, [emphasisValues]);
  // Measured word geometry (layout x/y/width, unaffected by the lift
  // transform) so a long lifted word can slide its same-row neighbours
  // apart instead of overlapping them. Collected in a ref and flushed
  // once per layout pass — never a React update per frame, and tagged
  // with the words array so a previous line's geometry is never reused.
  const measureWords = wordEmphasisEnabled && emphasisIntervals.length > 0;
  // Remount word views when the words identity or measuring turns on:
  // a reused view whose frame did not change never fires onLayout,
  // which would leave its geometry missing forever.
  const wordsEpochRef = useRef({ forWords: null, measure: false, epoch: 0 });
  if (wordsEpochRef.current.forWords !== words
    || wordsEpochRef.current.measure !== measureWords) {
    wordsEpochRef.current = {
      forWords: words, measure: measureWords,
      epoch: wordsEpochRef.current.epoch + 1,
    };
  }
  const wordsEpoch = wordsEpochRef.current.epoch;
  const layoutTag = `${fontSize}|${alignment}`;
  const wordLayoutRef = useRef({ forWords: null, tag: '', layouts: [], scheduled: false });
  const [wordLayoutState, setWordLayoutState] = useState({ forWords: null, tag: '', layouts: [] });
  const [rowWidth, setRowWidth] = useState(0);
  const onWordLayout = useCallback((wordIndex, event) => {
    const { x, y, width } = event.nativeEvent.layout;
    const store = wordLayoutRef.current;
    if (store.forWords !== words || store.tag !== layoutTag) {
      store.forWords = words;
      store.tag = layoutTag;
      store.layouts = [];
    }
    const previous = store.layouts[wordIndex];
    if (previous && Math.abs(previous.x - x) <= 0.5
      && Math.abs(previous.y - y) <= 0.5
      && Math.abs(previous.width - width) <= 0.5) return;
    store.layouts[wordIndex] = { x, y, width };
    if (store.scheduled) return;
    store.scheduled = true;
    Promise.resolve().then(() => {
      store.scheduled = false;
      // Publish only complete geometry: a partial set overestimates
      // row slack and could push neighbours past the edge. The last
      // word's onLayout re-schedules the flush that completes it.
      if (wordLayoutRef.current.forWords === words
        && wordLayoutRef.current.tag === layoutTag
        && store.layouts.length === words.length
        && store.layouts.every(Boolean)) {
        setWordLayoutState({ forWords: words, tag: layoutTag, layouts: [...store.layouts] });
      }
    });
  }, [words, layoutTag]);
  const onRowLayout = useCallback((event) => {
    const measured = event.nativeEvent.layout.width;
    setRowWidth((previous) => (Math.abs(previous - measured) > 0.5 ? measured : previous));
  }, []);
  const widthsRef = useRef(new Map());
  const paintedWidthsRef = useRef(new Map());
  const displayMsRef = useRef(pausedPositionMs != null
    ? pausedPositionMs
    : karaokeDisplayPosition(clockRef.current, monotonicNowMs(), isPlaying));

  const paintSegment = useCallback((index, displayMs) => {
    const segment = laidOut[index];
    const width = widthsRef.current.get(index) || 0;
    const value = fillValues[index];
    if (!segment || !value) return;
    const target = width * segmentProgress(segment, displayMs);
    // Main's 0.5px paint threshold (branch 0.25px doubled Animated
    // width writes/layout per frame and lyrics froze then jumped
    // ahead, Davi 0.1.16Testing).
    if (Math.abs((paintedWidthsRef.current.get(index) || 0) - target) > 0.5) {
      paintedWidthsRef.current.set(index, target);
      value.setValue(target);
    }
  }, [laidOut, fillValues]);

  const paintedIndexRef = useRef(-1);
  const paintAll = useCallback((displayMs) => {
    displayMsRef.current = displayMs;
    updateWordEmphasis(displayMs);
    // Reference behaviour (JSON): only the ACTIVE word's --p changes per
    // frame; finished words flip to a done class once. Painting every
    // segment every frame was wasted Animated writes/layout on RNW.
    // Scan from the last painted segment: singing moves
    // forward, so the active segment is almost always the
    // same or the next one (a seek falls back to a full scan
    // via the transition branch below).
    let active = -1;
    const scanFrom = paintedIndexRef.current >= 0
      && displayMs >= (Number(laidOut[paintedIndexRef.current]?.startMs) || 0)
      ? paintedIndexRef.current : 0;
    for (let index = scanFrom; index < laidOut.length; index += 1) {
      if (displayMs < (Number(laidOut[index].endMs) || 0)) { active = index; break; }
    }
    if (active === -1) active = laidOut.length - 1;
    const previous = paintedIndexRef.current;
    if (previous !== active) {
      // Transition (or seek/line mount): settle every segment once.
      for (let index = 0; index < laidOut.length; index += 1) {
        paintSegment(index, displayMs);
      }
      paintedIndexRef.current = active;
      return;
    }
    if (active >= 0) paintSegment(active, displayMs);
  }, [laidOut, paintSegment, updateWordEmphasis]);

  // Widths arrive from each segment's onLayout; painting right away with
  // the current clock position is what makes already-sung segments show
  // green on the first frame of a line. The registry is keyed by index
  // and overwritten on every layout, so a new line never needs clearing.
  const widthsForRef = useRef(null);
  const registerWidth = useCallback((index, width) => {
    // First layout of a new line drops the previous line's widths here,
    // synchronously with registration — never from an effect, which ran
    // after registration in b2cc900 and erased the widths just measured.
    if (widthsForRef.current !== laidOut) {
      widthsForRef.current = laidOut;
      widthsRef.current = new Map();
      paintedWidthsRef.current = new Map();
    }
    if (Math.abs((widthsRef.current.get(index) || 0) - width) <= 0.5) return;
    widthsRef.current.set(index, width);
    paintedWidthsRef.current.delete(index);
    paintSegment(index, displayMsRef.current);
  }, [laidOut, paintSegment]);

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

  // The karaoke clock: anchored on real position samples (clockRef, updated
  // by LyricsView on every player status), interpolated here per frame and
  // painted straight into the Animated clip widths — no React state, so
  // the active line does not re-render at 60fps while it is sung.
  useEffect(() => {
    if (!isPlaying) {
      paintAll(pausedPositionMs != null
        ? pausedPositionMs
        : karaokeDisplayPosition(clockRef.current, monotonicNowMs(), false));
      return undefined;
    }
    // Frame-gap diagnostics (aggregated in refs, one log entry
    // per line only when a gap was actually visible): matches a
    // stutter report against the scheduler's job log for the same
    // seconds. No per-frame logging or state.
    const gaps = { frames: 0, over34: 0, over50: 0, over100: 0, maxMs: 0 };
    let lastFrameAt = null;
    let frame;
    const loop = () => {
      const now = monotonicNowMs();
      if (lastFrameAt !== null) {
        const gap = now - lastFrameAt;
        gaps.frames += 1;
        if (gap > 34) gaps.over34 += 1;
        if (gap > 50) gaps.over50 += 1;
        if (gap > 100) gaps.over100 += 1;
        if (gap > gaps.maxMs) gaps.maxMs = gap;
      }
      const previousFrameAt = lastFrameAt;
      lastFrameAt = now;
      if (previousFrameAt === null || now - previousFrameAt >= 8) {
        paintAll(smoothDisplayPosition(displayMsRef.current, clockRef.current, now, true));
      }
      frame = requestFrame(loop);
    };
    frame = requestFrame(loop);
    return () => {
      cancelFrame(frame);
      if (gaps.over50 > 0) {
        logEvent('LYRICS', 'Karaokê: intervalos de quadro', {
          level: 'warn',
          detail: {
            positionMs: Math.round(displayMsRef.current || 0),
            frames: gaps.frames,
            over34: gaps.over34,
            over50: gaps.over50,
            over100: gaps.over100,
            maxGapMs: Math.round(gaps.maxMs),
          },
        });
      }
    };
  }, [isPlaying, pausedPositionMs, clockRef, paintAll]);

  // Per-word lift geometry: effective scale plus a translateX node
  // that slides same-row neighbours away from whichever eligible word
  // is lifting. Each neighbour sums the contributions of every
  // eligible word (only one lifts at a time; during a hand-off both
  // partial values compose), driven by the same native-driver values
  // as the lift itself, so spacing and lift stay in sync with no
  // React work per frame. Words on another visual row never move.
  const wordLiftGeometry = useMemo(() => {
    const layouts = wordLayoutState.forWords === words && wordLayoutState.tag === layoutTag
      ? wordLayoutState.layouts : [];
    const complete = layouts.length === words.length && layouts.every(Boolean);
    const plans = new Map();
    for (const interval of emphasisIntervals) {
      const index = interval.wordIndex;
      const layout = complete ? layouts[index] : null;
      if (!layout || rowWidth <= 0) {
        // Geometry not measured yet: lift only, no scale growth that
        // could cover a neighbour before the row is known.
        plans.set(index, { scale: 1, wordShiftPx: 0, spreadLeftPx: 0, spreadRightPx: 0 });
        continue;
      }
      const sameRow = layouts
        .map((item, itemIndex) => ({ item, itemIndex }))
        .filter(({ item }) => Math.abs(item.y - layout.y) <= 2);
      const rowLeft = Math.min(...sameRow.map(({ item }) => item.x));
      const rowRight = Math.max(...sameRow.map(({ item }) => item.x + item.width));
      // The line wrap's horizontal padding (10px) is borrowable room
      // outside the measured row box; keep 2px of it in reserve.
      const borrowPx = 8;
      plans.set(index, wordEmphasisLayout({
        wordWidth: layout.width,
        spaceWidth,
        targetScale: interval.scale,
        hasLeft: sameRow.some(({ itemIndex }) => itemIndex < index),
        hasRight: sameRow.some(({ itemIndex }) => itemIndex > index),
        slackLeftPx: rowLeft + borrowPx,
        slackRightPx: Math.max(0, rowWidth - rowRight) + borrowPx,
        edgeLeftPx: layout.x + borrowPx,
        edgeRightPx: Math.max(0, rowWidth - (layout.x + layout.width)) + borrowPx,
      }));
    }
    return words.map((word, wordIndex) => {
      const contributions = [];
      for (const interval of emphasisIntervals) {
        const other = interval.wordIndex;
        const plan = plans.get(other);
        if (!plan) continue;
        if (other === wordIndex) {
          if (plan.wordShiftPx) {
            contributions.push(emphasisValues[other].interpolate({
              inputRange: [0, 1], outputRange: [0, plan.wordShiftPx],
            }));
          }
          continue;
        }
        const spread = wordIndex < other ? plan.spreadLeftPx : plan.spreadRightPx;
        if (!spread) continue;
        const mine = layouts[wordIndex];
        const theirs = layouts[other];
        if (!mine || !theirs || Math.abs(mine.y - theirs.y) > 2) continue;
        contributions.push(emphasisValues[other].interpolate({
          inputRange: [0, 1],
          outputRange: [0, wordIndex < other ? -spread : spread],
        }));
      }
      const interval = emphasisIntervals.find((item) => item.wordIndex === wordIndex);
      return {
        scale: plans.get(wordIndex)?.scale ?? LYRICS_ANIMATION.wordScale,
        liftPx: interval?.liftPx ?? LYRICS_ANIMATION.wordLiftPx,
        translateX: contributions.length
          ? contributions.reduce((sum, node) => Animated.add(sum, node))
          : null,
        eligible: plans.has(wordIndex),
      };
    });
  }, [words, emphasisIntervals, emphasisValues, wordLayoutState, layoutTag, spaceWidth, rowWidth]);

  const rowStyle = useMemo(
    () => ({ flexDirection: 'row', flexWrap: 'wrap', justifyContent: alignment === 'left' ? 'flex-start' : 'center' }),
    [alignment]
  );
  return (
    <View style={rowStyle} onLayout={measureWords ? onRowLayout : undefined}>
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
        <Animated.View
          key={`w${wordsEpoch}-${wordIndex}-${word.segments[0].startMs}`}
          onLayout={measureWords ? (event) => onWordLayout(wordIndex, event) : undefined}
          style={wordEmphasisEnabled ? {
            flexDirection: 'row', flexShrink: 0,
            marginRight: word.spaceAfter ? spaceWidth : 0,
            // A lifting word paints above the neighbours it is making
            // room from, never underneath them.
            zIndex: wordLiftGeometry[wordIndex]?.eligible ? 1 : 0,
            transform: [
              ...(wordLiftGeometry[wordIndex]?.translateX
                ? [{ translateX: wordLiftGeometry[wordIndex].translateX }]
                : []),
              { translateY: emphasisValues[wordIndex].interpolate({ inputRange: [0, 1], outputRange: [0, -(wordLiftGeometry[wordIndex]?.liftPx ?? LYRICS_ANIMATION.wordLiftPx)] }) },
              { scale: emphasisValues[wordIndex].interpolate({ inputRange: [0, 1], outputRange: [1, wordLiftGeometry[wordIndex]?.scale ?? LYRICS_ANIMATION.wordScale] }) },
            ],
          } : {
            flexDirection: 'row', flexShrink: 0,
            marginRight: word.spaceAfter ? spaceWidth : 0,
          }}
        >
          {word.segments.map((segment) => {
            const segmentIndex = segmentIndexByObject.get(segment) || 0;
            return (
              <SegmentWord
                key={`${segmentIndex}-${segment.startMs}-${segment.text}-${fontSize}`}
                segment={segment}
                segmentIndex={segmentIndex}
                fillValue={fillValues[segmentIndex]}
                registerWidth={registerWidth}
                fontSize={fontSize}
                color={color}
                spaceWidth={spaceWidth}
              />
            );
          })}
        </Animated.View>
      ))}
    </View>
  );
});
