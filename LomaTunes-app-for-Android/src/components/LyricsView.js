/**
 * LyricsView - LomaTunes Mobile
 *
 * Synchronized lyrics (LRC) view for the Player. The current line (the one
 * matching the real media position) is highlighted in the center; past and
 * future lines stay discreet above/below; the list scrolls smoothly
 * only when the active line changes (never every frame).
 *
 * It also exposes an imperative API (forwardRef) so the Player's Focusable
 * can scroll the list with D-pad/remote control ↑/↓.
 *
 * Supports:
 *  - synchronized lyrics (lines with { time, text });
 *  - plain lyrics (plainText, synced=false) — no invented timestamps;
 *  - loading / unavailable / error states.
 */

import React, {
  useRef,
  useEffect,
  useMemo,
  useCallback,
  useImperativeHandle,
  useState,
  forwardRef,
} from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  ActivityIndicator,
  Animated,
  Easing,
  AccessibilityInfo,
  useWindowDimensions,
} from 'react-native';

import Focusable, { useFocusTarget } from './Focusable';
import { normalizeLyricsDisplay } from '../utils/lyricsPreferences';
import { romanizeLyricsData } from '../services/lyricsService';
import { monotonicNowMs } from '../services/diagnosticsService';
import { cancelFrame, reanchorPosition, requestFrame, smoothDisplayPosition } from '../utils/playbackClock';
import { getAdaptiveLayout, lyricsFontSize } from '../utils/adaptiveLayout';
import { Linking } from 'react-native';
import {
  segmentProgress,
  layoutSegments,
  groupSegmentsIntoWords,
  activeLineIndex,
  karaokeDisplayPosition,
} from '../services/lyricsEngine';

const RETRY_CENTER_ATTEMPTS = 5;
const RETRY_CENTER_DELAY_MS = 60;

// Same size and weight on every line: highlighting does not change geometry.
// Memoized with stable props (see SyncedLines): a position update that does
// not change the active line re-renders no row at all.
const LineRow = React.memo(function LineRow({ text, romanized, script, active, fontSize, highContrast, reduceMotion, leftAligned, onLayout, segments, clockRef, isPlaying, pausedPositionMs }) {
  const target = active || highContrast ? 1 : 0.30;
  const opacity = useRef(new Animated.Value(target)).current;
  useEffect(() => {
    if (reduceMotion || highContrast) { opacity.setValue(target); return undefined; }
    const animation = Animated.timing(opacity, { toValue: target, duration: 300, easing: Easing.bezier(0.26, 0.86, 0.44, 0.985), useNativeDriver: true, isInteraction: false });
    animation.start();
    return () => animation.stop();
  }, [target, opacity, reduceMotion, highContrast]);
  const alignment = leftAligned ? 'left' : 'center';
  const color = highContrast && active ? '#fff500' : '#ffffff';
  return (
    <View style={styles.lineWrap} onLayout={onLayout}>
      <Animated.View style={{ opacity }}>
        {active && segments?.length && script !== 'romanized' ? (
          <SegmentText segments={segments} lineText={text} clockRef={clockRef} isPlaying={isPlaying} pausedPositionMs={pausedPositionMs} fontSize={fontSize} color={color} alignment={alignment} />
        ) : (
          <Text style={[styles.line, { fontSize, lineHeight: Math.round(fontSize * 1.38), textAlign: alignment, color }]}>
            {script === 'romanized' && romanized ? romanized : text}
          </Text>
        )}
        {script === 'both' && romanized && romanized !== text && (
          <Text style={{ color, fontSize: Math.round(fontSize * 0.67), lineHeight: Math.round(fontSize * 0.95), textAlign: alignment, marginTop: 4 }}>{romanized}</Text>
        )}
      </Animated.View>
    </View>
  );
});


// Progressive karaoke fill for word/syllable sync: each timed segment is
// painted bright left-to-right following the REAL player position. Line
// sync never reaches this component (current visual behavior preserved).
//
// Word spaces are an explicit margin (measured space width), never a
// trailing space inside the Text: RN trims trailing whitespace when
// measuring, which collapsed "Quaking reality" into one word. Syllable
// segments inside a word (Latin or Korean) get no margin and stay joined.
//
// Rendering is isolated to the filling segment: the rAF clock lives in
// SegmentText (active line only), and SegmentWord's memo comparator skips
// segments whose fill state (empty / full) did not change, so per frame
// only the one segment being sung re-renders and only its absolute overlay
// width changes — no whole-lyric re-render, no sibling relayout.
const SegmentWord = React.memo(function SegmentWord({ segment, displayMs, fontSize, color, spaceWidth }) {
  const [width, setWidth] = useState(0);
  const progress = segmentProgress(segment, displayMs);
  const lineHeight = Math.round(fontSize * 1.38);
  const onLayout = useCallback((event) => {
    const measured = event.nativeEvent.layout.width;
    setWidth((previous) => (Math.abs(previous - measured) > 0.5 ? Math.ceil(measured) : previous));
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
  return (
    <View style={containerStyle} onLayout={onLayout}>
      <Text style={baseStyle} allowFontScaling={false}>{segment.text}</Text>
      {progress > 0 && width > 0 && (
        <View style={[styles.segmentClip, { width: Math.max(1, width * progress) }]}>
          {/* No numberOfLines: it truncates with a tail ellipsis on Android/Windows
              (the clip ellipsize mode is iOS-only), which is exactly the "..." seen
              mid-word while the clip width is a fraction of the segment. The
              fixed-width fill text is clipped by the overflow-hidden parent. */}
          <Text style={fillStyle} allowFontScaling={false}>{segment.text}</Text>
        </View>
      )}
    </View>
  );
}, (previous, next) => {
  if (previous.segment !== next.segment
    || previous.fontSize !== next.fontSize
    || previous.color !== next.color
    || previous.spaceWidth !== next.spaceWidth) return false;
  const before = segmentProgress(previous.segment, previous.displayMs);
  const after = segmentProgress(next.segment, next.displayMs);
  return before === after || (before === 0 && after === 0) || (before === 1 && after === 1);
});

const SegmentText = React.memo(function SegmentText({ segments, lineText, clockRef, isPlaying, pausedPositionMs, fontSize, color, alignment }) {
  const laidOut = useMemo(() => layoutSegments(segments, lineText), [segments, lineText]);
  const hasSpace = useMemo(() => laidOut.some((segment) => segment.spaceAfter), [laidOut]);
  const words = useMemo(() => groupSegmentsIntoWords(laidOut), [laidOut]);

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
  // by LyricsView on every player status), interpolated here per frame.
  // Only this active-line component re-renders per frame.
  const [displayMs, setDisplayMs] = useState(() => (pausedPositionMs != null
    ? pausedPositionMs
    : karaokeDisplayPosition(clockRef.current, monotonicNowMs(), isPlaying)));
  useEffect(() => {
    if (!isPlaying) {
      if (pausedPositionMs != null) setDisplayMs(pausedPositionMs);
      return undefined;
    }
    let frame;
    const loop = () => {
      // Every display frame, like the reference player (~16-17ms between
      // fill updates in Davi's JSON). SegmentWord's memo still skips every
      // segment except the one being sung, and the monotonic guard keeps a
      // late sample from stepping the green fill backwards.
      const now = monotonicNowMs();
      setDisplayMs((previous) => smoothDisplayPosition(previous, clockRef.current, now, true));
      frame = requestFrame(loop);
    };
    frame = requestFrame(loop);
    return () => cancelFrame(frame);
  }, [isPlaying, pausedPositionMs, clockRef]);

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
          {word.segments.map((segment, index) => (
            <SegmentWord
              key={`${index}-${segment.startMs}-${segment.text}-${fontSize}`}
              segment={segment}
              displayMs={displayMs}
              fontSize={fontSize}
              color={color}
              spaceWidth={spaceWidth}
            />
          ))}
        </View>
      ))}
    </View>
  );
});

// All synced rows. Memoized so position updates that keep the same active
// line (the common case while playing) skip mapping the whole lyric; the
// active row's fill is driven by SegmentText's own clock, not by props.
const SyncedLines = React.memo(function SyncedLines({
  lines, activeIndex, romanized, script, fontSize, leftAligned, reduceMotion,
  highContrast, karaoke, clockRef, isPlaying, pausedPositionMs, lineLayoutHandler,
}) {
  return lines.map((line, index) => {
    const isActive = index === activeIndex;
    return (
      <LineRow
        key={`${index}-${line.time}`}
        text={line.text}
        romanized={line.romanized || (romanized?.success ? romanized.lines[index] : null)}
        script={script}
        active={isActive}
        fontSize={fontSize}
        leftAligned={leftAligned}
        reduceMotion={reduceMotion}
        highContrast={highContrast}
        segments={karaoke ? line.segments : null}
        clockRef={clockRef}
        isPlaying={isActive && isPlaying}
        pausedPositionMs={isActive ? pausedPositionMs : null}
        onLayout={lineLayoutHandler(index)}
      />
    );
  });
});

const CreditLine = React.memo(function CreditLine({ attribution }) {
  if (!attribution?.name) return null;
  const openAttribution = attribution.url
    ? () => Linking.openURL(attribution.url).catch(() => {})
    : undefined;
  if (!openAttribution) {
    return (
      <Text style={{ color: '#8a8a8a', fontSize: 13, textAlign: 'center', marginTop: 18, marginBottom: 8 }}>
        {'Fonte: '}
        <Text>{attribution.name}</Text>
      </Text>
    );
  }
  return (
    <Focusable id="player-lyrics-credit" group="player" order={9} onPress={openAttribution}>
      <Text style={{ color: '#8a8a8a', fontSize: 13, textAlign: 'center', marginTop: 18, marginBottom: 8 }} onPress={openAttribution}>
        {'Fonte: '}
        <Text style={{ textDecorationLine: 'underline' }}>{attribution.name}</Text>
      </Text>
    </Focusable>
  );
});

const LyricsView = forwardRef(function LyricsView(
  {
    data = null,
    status = 'loading', // 'loading' | 'ready' | 'unavailable' | 'error'
    positionMs = 0,
    isPlaying = false,
    style,
    onPressRetry,
    displayPreferences,
  },
  ref
) {
  const { width, height } = useWindowDimensions();
  const adaptiveLayout = getAdaptiveLayout(width, height);
  const isTV = adaptiveLayout.playerSideBySide;
  const scrollRef = useRef(null);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(false);
  const manualUntilRef = useRef(0);
  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled().then(value => { if (mounted) setReduceMotion(value); }).catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    return () => { mounted = false; sub.remove(); };
  }, []);
  const offsetRef = useRef(0);
  const viewportRef = useRef(0);
  const contentHeightRef = useRef(0);
  const lineMetricsRef = useRef(new Map());
  const animationRef = useRef(null);
  const stopScrollAnimation = useCallback(() => {
    const running = animationRef.current;
    if (!running) return;
    animationRef.current = null;
    running.position.removeListener(running.listener);
    running.animation.stop();
  }, []);
  useEffect(() => stopScrollAnimation, [stopScrollAnimation]);
  const display = normalizeLyricsDisplay(displayPreferences);
  const [romanized, setRomanized] = useState(null);
  useEffect(() => {
    let active = true; setRomanized(null);
    if (!data || display.script === 'original') return undefined;
    romanizeLyricsData(data, display.language).then(result => { if (active) setRomanized(result); });
    return () => { active = false; };
  }, [data, display.script, display.language]);
  const highContrast = display.contrast === 'high';
  const surfaceStyle = [(status === 'loading' || status === 'unavailable' || status === 'error') ? styles.centerState : styles.scroll, highContrast && { backgroundColor: '#000000' }, style];
  const onSurfaceLayout = useFocusTarget(surfaceStyle, (event) => {
    const h = event.nativeEvent.layout.height;
    const w = event.nativeEvent.layout.width;
    viewportRef.current = h;
    setViewportHeight(previous => Math.abs(previous - h) > 1 ? h : previous);
    setViewportWidth(previous => Math.abs(previous - w) > 1 ? w : previous);
  });

  const synced = !!(data && data.synced === true && Array.isArray(data.lines));
  const lines = synced ? data.lines : [];

  // Karaoke clock anchor: the last REAL position sample. SegmentText (active
  // line only) interpolates from this per frame.
  const clockRef = useRef({ pos: positionMs, at: monotonicNowMs() });
  useEffect(() => {
    // Re-anchor on the real sample without stepping backwards when it is
    // slightly behind what per-frame interpolation already painted.
    clockRef.current = reanchorPosition(clockRef.current, positionMs, monotonicNowMs(), isPlaying);
  }, [positionMs, isPlaying]);

  // Active line follows the SAME interpolated clock as the green fill.
  // Position samples arrive only a few times a second; deriving the active
  // line from the raw sample made the line change (and the scroll) lag
  // behind the singing, so the green fill was already mid-line when the
  // list finally moved. This checks the interpolated clock every display
  // frame but only re-renders when the active INDEX actually changes:
  // SyncedLines/LineRow are memoized, so it is not the old whole-list
  // per-frame re-render that caused the ~15 FPS karaoke bottleneck.
  const [tickMs, setTickMs] = useState(positionMs);
  const tickIndexRef = useRef(-1);
  useEffect(() => {
    if (!isPlaying || !synced) {
      tickIndexRef.current = activeLineIndex(lines, positionMs);
      setTickMs(positionMs);
      return undefined;
    }
    let frame;
    const step = () => {
      const candidate = karaokeDisplayPosition(clockRef.current, monotonicNowMs(), true);
      const index = activeLineIndex(lines, candidate);
      if (index !== tickIndexRef.current) {
        tickIndexRef.current = index;
        setTickMs(candidate);
      }
      frame = requestFrame(step);
    };
    frame = requestFrame(step);
    return () => cancelFrame(frame);
  }, [isPlaying, synced, lines, positionMs]);

  // Active line = last one whose timestamp has passed (reference: real
  // position, interpolated between samples). Binary search.
  const activeIndex = useMemo(
    () => (synced ? activeLineIndex(lines, isPlaying ? Math.max(tickMs, positionMs) : positionMs) : -1),
    [synced, lines, tickMs, positionMs, isPlaying]
  );
  const karaoke = useMemo(
    () => synced && (data.syncLevel === 'word' || data.syncLevel === 'syllable' || lines.some(l => l.segments?.length)),
    [synced, data, lines]
  );
  const attribution = useMemo(() => (data?.attribution?.name ? data.attribution : (data?.originName || data?.provider || data?.source ? { name: data.originName || ({ 'lrc.red': 'LRC.RED', lyricsplus: 'LyricsPlus', betterlyrics: 'Better Lyrics', lrclib: 'LRCLIB', liriqo: 'LiriQo' })[data.provider || data.source] || data.provider || data.source, url: null } : null)), [data]);

  // Font follows the measured lyrics panel, not the whole window: beside
  // a large cover the panel is much narrower than the window, and using
  // window width there squeezed/cut lines while resizing.
  const baseFont = lyricsFontSize(viewportWidth || width, display.fontScale);

  // -------------------------------------------------------------------------
  // Line measurement (to center the active line precisely)
  // -------------------------------------------------------------------------

  const captureLineMetrics = useCallback((index, event) => {
    const layout = event?.nativeEvent?.layout;
    if (!layout) return;
    lineMetricsRef.current.set(index, { y: layout.y, height: layout.height });
  }, []);

  // One stable onLayout identity per line index, so LineRow's memo can
  // actually skip unchanged rows (a fresh closure per render defeated it).
  const lineLayoutHandlersRef = useRef(new Map());
  const lineLayoutHandler = useCallback((index) => {
    let handler = lineLayoutHandlersRef.current.get(index);
    if (!handler) {
      handler = (event) => captureLineMetrics(index, event);
      lineLayoutHandlersRef.current.set(index, handler);
    }
    return handler;
  }, [captureLineMetrics]);

  const onContentSizeChange = useCallback((contentWidth, contentHeight) => {
    contentHeightRef.current = contentHeight;
  }, []);
  const onScrollOffset = useCallback((event) => {
    offsetRef.current = Math.max(0, event.nativeEvent.contentOffset.y);
  }, []);
  const onScrollBeginDrag = useCallback(() => {
    stopScrollAnimation();
    manualUntilRef.current = monotonicNowMs() + 5000;
  }, [stopScrollAnimation]);
  const syncedContentStyle = useMemo(
    () => [styles.syncedContent, { paddingBottom: viewportHeight / 2 }],
    [viewportHeight]
  );

  // Reset the metrics cache when the song/lyrics change.
  useEffect(() => {
    stopScrollAnimation();
    manualUntilRef.current = 0;
    if (scrollRef.current?.scrollTo) {
      offsetRef.current = 0;
      scrollRef.current.scrollTo({ y: 0, animated: false });
    }
  }, [data, stopScrollAnimation]);

  // -------------------------------------------------------------------------
  // Automatic scrolling — only when the ACTIVE line changes
  // -------------------------------------------------------------------------

  const centerActiveLine = useCallback(() => {
    if (activeIndex < 0 || !synced) return;
    const line = lineMetricsRef.current.get(activeIndex);
    const viewport = viewportRef.current;
    const contentHeight = contentHeightRef.current;
    const scroll = scrollRef.current;
    if (!line || !viewport || !contentHeight || !scroll) return false;
    const maxOffset = Math.max(0, contentHeight - viewport);
    const targetCenter = line.y + line.height / 2;
    const desired = Math.min(maxOffset, Math.max(0, targetCenter - viewport * 0.5));
    if (animationRef.current?.target === desired) return true;
    stopScrollAnimation();
    if (Math.abs(desired - offsetRef.current) < 2) return true;
    if (reduceMotion) {
      scroll.scrollTo({ y: desired, animated: false });
      offsetRef.current = desired;
      return true;
    }
    const position = new Animated.Value(offsetRef.current);
    const listener = position.addListener(({ value }) => {
      offsetRef.current = value;
      scroll.scrollTo({ y: value, animated: false });
    });
    const animation = Animated.timing(position, {
      toValue: desired, duration: 300, easing: Easing.bezier(0.22, 0.61, 0.36, 1),
      useNativeDriver: false, isInteraction: false,
    });
    const running = { position, listener, animation, target: desired };
    animationRef.current = running;
    animation.start(() => {
      if (animationRef.current !== running) return;
      position.removeListener(listener);
      animationRef.current = null;
    });
    return true;
  }, [activeIndex, synced, display.fontScale, display.contrast, display.script, romanized, reduceMotion, viewportHeight, stopScrollAnimation]);

  useEffect(() => {
    if (!synced || activeIndex < 0) return;

    let attempts = 0;
    let timer = null;
    const attempt = () => {
      const remaining = manualUntilRef.current - monotonicNowMs();
      if (remaining > 0) { timer = setTimeout(attempt, remaining + 20); return; }
      attempts += 1;
      if (centerActiveLine()) return;
      if (attempts < RETRY_CENTER_ATTEMPTS) {
        timer = setTimeout(attempt, RETRY_CENTER_DELAY_MS);
      }
    };
    attempt();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [activeIndex, synced, centerActiveLine]);

  // -------------------------------------------------------------------------
  // Imperative API: manual scrolling via D-pad / remote control
  // -------------------------------------------------------------------------

  const scrollPage = useCallback((direction) => {
    if (direction !== 'UP' && direction !== 'DOWN') return false;
    const scroll = scrollRef.current;
    const viewport = viewportRef.current;
    const contentHeight = contentHeightRef.current;
    if (!scroll || !viewport || !contentHeight) return false;
    const maxOffset = Math.max(0, contentHeight - viewport);
    if (maxOffset <= 0) return false;
    const step = Math.max(64, viewport * 0.5);
    const current = Math.min(Math.max(0, offsetRef.current), maxOffset);
    const next = direction === 'DOWN'
      ? Math.min(maxOffset, current + step)
      : Math.max(0, current - step);
    if (Math.abs(next - current) < 2) return false;
    stopScrollAnimation();
    manualUntilRef.current = monotonicNowMs() + 5000;
    scroll.scrollTo({ y: next, animated: !reduceMotion });
    offsetRef.current = next;
    return true;
  }, [reduceMotion, stopScrollAnimation]);

  useImperativeHandle(ref, () => ({
    scrollPage,
    scrollToTop: () => {
      offsetRef.current = 0;
      scrollRef.current?.scrollTo({ y: 0, animated: true });
    },
    isScrollable: () => contentHeightRef.current > viewportRef.current + 2,
  }), [scrollPage]);

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  if (status === 'loading') {
    return (
      <View style={surfaceStyle} onLayout={onSurfaceLayout}>
        <ActivityIndicator size="large" color="#1DB954" />
        <Text style={styles.stateText}>Carregando letras...</Text>
      </View>
    );
  }

  if (status === 'unavailable') {
    return (
      <View style={surfaceStyle} onLayout={onSurfaceLayout}>
        <Text style={styles.stateEmoji}>🎤</Text>
        <Text style={styles.stateText}>Letras não disponíveis</Text>
        {typeof onPressRetry === 'function' && (
          <Focusable id="player-lyrics-retry" group="player" order={2} onPress={onPressRetry}>
            <Text style={styles.retryText} onPress={onPressRetry}>Tentar novamente</Text>
          </Focusable>
        )}
      </View>
    );
  }

  if (status === 'error') {
    return (
      <View style={surfaceStyle} onLayout={onSurfaceLayout}>
        <Text style={styles.stateEmoji}>🎤</Text>
        <Text style={styles.stateText}>Não foi possível carregar as letras.</Text>
        {typeof onPressRetry === 'function' && (
          <Focusable id="player-lyrics-retry" group="player" order={2} onPress={onPressRetry}>
            <Text style={styles.retryText} onPress={onPressRetry}>Tentar novamente</Text>
          </Focusable>
        )}
      </View>
    );
  }

  // Plain lyrics (no timestamps): normal scrollable text.
  if (!synced) {
    const paragraphs = String(data?.plainText || '').trim();
    return (
      <ScrollView
        ref={scrollRef}
        style={surfaceStyle}
        contentContainerStyle={styles.plainContent}
        onLayout={onSurfaceLayout}
        onContentSizeChange={onContentSizeChange}
        onScroll={onScrollOffset}
        scrollEventThrottle={16}
        nestedScrollEnabled
        showsVerticalScrollIndicator
        persistentScrollbar
      >
        {romanized?.success === false && <Text style={styles.stateText}>Romanização indisponível · exibindo o original</Text>}
        {paragraphs ? (
          <View><Text style={[styles.plainText, { fontSize: baseFont, lineHeight: Math.round(baseFont * 1.6) }, highContrast && { color: '#ffffff' }]}>{display.script === 'romanized' && romanized?.success ? romanized.lines.join('\n') : paragraphs}</Text>
          {display.script === 'both' && romanized?.success && romanized.language !== 'original' && <Text style={{ color: '#ffffff', fontSize: Math.round(baseFont * 0.85), lineHeight: Math.round(baseFont * 1.5) }}>{romanized.lines.join('\n')}</Text>}</View>
        ) : (
          <View style={styles.centerState}>
            <Text style={styles.stateEmoji}>🎤</Text>
            <Text style={styles.stateText}>Letras não disponíveis</Text>
          </View>
        )}
        <CreditLine attribution={attribution} />
      </ScrollView>
    );
  }

  return (
    <View style={{ flex: 1 }}>
    <ScrollView
      ref={scrollRef}
      style={surfaceStyle}
      contentContainerStyle={syncedContentStyle}
      onScrollBeginDrag={onScrollBeginDrag}
      onLayout={onSurfaceLayout}
      onContentSizeChange={onContentSizeChange}
      onScroll={onScrollOffset}
      scrollEventThrottle={16}
      nestedScrollEnabled
      showsVerticalScrollIndicator={false}
    >
      {romanized?.success === false && <Text style={styles.stateText}>Romanização indisponível · exibindo o original</Text>}
      <SyncedLines
        lines={lines}
        activeIndex={activeIndex}
        romanized={romanized}
        script={display.script}
        fontSize={baseFont}
        leftAligned={isTV}
        reduceMotion={reduceMotion}
        highContrast={highContrast}
        karaoke={karaoke}
        clockRef={clockRef}
        isPlaying={isPlaying}
        pausedPositionMs={isPlaying ? null : positionMs}
        lineLayoutHandler={lineLayoutHandler}
      />
    </ScrollView>
    <CreditLine attribution={attribution} />
    </View>
  );
});

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  centerState: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 30,
  },
  stateEmoji: {
    fontSize: 40,
    marginBottom: 12,
  },
  stateText: {
    color: '#9b9b9b',
    fontSize: 17,
    textAlign: 'center',
    lineHeight: 24,
  },
  retryText: {
    color: '#1DB954',
    fontSize: 15,
    fontWeight: '700',
    marginTop: 14,
    paddingVertical: 8,
    paddingHorizontal: 18,
  },
  syncedContent: {
    paddingVertical: 0,
  },
  lineWrap: {
    paddingVertical: 12,
    paddingHorizontal: 10,
  },
  line: {
    lineHeight: 30,
    textAlign: 'center',
    fontWeight: '800',
    color: '#fff',
  },
  plainContent: {
    paddingVertical: 12,
    paddingHorizontal: 10,
  },
  plainText: {
    color: '#dcdcdc',
    fontSize: 17,
    lineHeight: 27,
    textAlign: 'center',
  },
  // Green karaoke fill clip: absolute, so per-frame width changes never
  // relayout the segment row or its siblings.
  segmentClip: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    overflow: 'hidden',
    alignItems: 'flex-start',
  },
  // Hidden space-width probe: absolute + transparent, out of flow.
  spaceProbe: {
    position: 'absolute',
    left: 0,
    top: 0,
    height: 0,
    overflow: 'hidden',
    opacity: 0,
  },
});

export default LyricsView;
