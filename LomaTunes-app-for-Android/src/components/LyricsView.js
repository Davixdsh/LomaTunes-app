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
 * Line rows, the karaoke fill and styles live in sibling modules
 * (LyricsLines, LyricsKaraoke, LyricsView.styles); this component
 * keeps scrolling, the active-line clock and the public props/ref API.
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
  ActivityIndicator,
  AccessibilityInfo,
  Platform,
  useWindowDimensions,
} from 'react-native';

import Focusable, { useFocusTarget } from './Focusable';
import { normalizeLyricsDisplay } from '../utils/lyricsPreferences';
import { romanizeLyricsData } from '../services/lyricsService';
import { translateLyricsLines } from '../services/lyricsTranslation';
import { monotonicNowMs, logEvent } from '../services/diagnosticsService';
import { reanchorPosition } from '../utils/playbackClock';
import { getAdaptiveLayout, lyricsFontSize } from '../utils/adaptiveLayout';
import { activeLineIndex, karaokeDisplayPosition } from '../services/lyricsEngine';
import { SyncedLines, CreditLine } from './LyricsLines';
import {
  anchoredScrollOffset,
  interludeAt,
  interludeGaps,
  resolveLyricsAnimation,
} from '../utils/lyricsAnimation';
import { lyricsViewStyles as styles } from './LyricsView.styles';

const RETRY_CENTER_ATTEMPTS = 5;
const RETRY_CENTER_DELAY_MS = 60;

const LyricsView = forwardRef(function LyricsView(
  {
    data = null,
    status = 'loading', // 'loading' | 'ready' | 'unavailable' | 'error'
    positionMs = 0,
    playbackClockRef = null,
    isPlaying = false,
    style,
    onPressRetry,
    displayPreferences,
  },
  ref
) {
  const { width, height } = useWindowDimensions();
  const adaptiveLayout = getAdaptiveLayout(width, height, { isTV: Platform.isTV === true, platformOS: Platform.OS });
  const sideBySide = adaptiveLayout.playerSideBySide;
  // Real device detection for the reduced TV mode. A wide Windows
  // window is side-by-side layout, not a television.
  const isTV = Platform.OS === 'android' && Platform.isTV === true;
  const scrollRef = useRef(null);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(true);
  const manualUntilRef = useRef(0);
  const [manualNavigation, setManualNavigation] = useState(false);
  const manualTimerRef = useRef(null);
  const markManualNavigation = useCallback(() => {
    manualUntilRef.current = monotonicNowMs() + 5000;
    setManualNavigation(true);
    if (manualTimerRef.current) clearTimeout(manualTimerRef.current);
    manualTimerRef.current = setTimeout(() => setManualNavigation(false), 5000);
  }, []);
  useEffect(() => () => {
    if (manualTimerRef.current) clearTimeout(manualTimerRef.current);
  }, []);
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
  const stopScrollAnimation = useCallback(() => {
    // Native scroll animation: jumping to the current offset stops it.
    // The old JS-driver Animated listener called scrollTo every frame
    // for 300ms on every line change, exactly when the karaoke fill and
    // line opacity also animate — a visible hitch at each line.
    scrollRef.current?.scrollTo({ y: offsetRef.current, animated: false });
  }, []);
  const display = normalizeLyricsDisplay(displayPreferences);
  const [romanized, setRomanized] = useState(null);
  useEffect(() => {
    let active = true; setRomanized(null);
    if (!data || display.script === 'original') return undefined;
    romanizeLyricsData(data, display.language).then(result => { if (active) setRomanized(result); });
    return () => { active = false; };
  }, [data, display.script, display.language]);
  const [googleTranslation, setGoogleTranslation] = useState(null);
  const [translationFailed, setTranslationFailed] = useState(false);
  useEffect(() => {
    let active = true; setGoogleTranslation(null); setTranslationFailed(false);
    if (!data?.lines?.length || !display.showTranslation) return undefined;
    const providerLang = String(data.translation?.lang || '').toLowerCase();
    const target = display.translationLanguage;
    if (data.translation?.lines?.length && providerLang && (providerLang === target.toLowerCase() || providerLang.startsWith(`${target.toLowerCase()}-`))) return undefined;
    translateLyricsLines(data.lines, target).then(result => {
      if (!active) return;
      if (result) setGoogleTranslation(result); else setTranslationFailed(true);
    });
    return () => { active = false; };
  }, [data, display.showTranslation, display.translationLanguage]);
  const highContrast = display.contrast === 'high';
  const effects = useMemo(() => resolveLyricsAnimation({
    enabled: display.subtleAnimation,
    reduceMotion,
    highContrast,
    isTV,
    manualNavigation,
  }), [display.subtleAnimation, reduceMotion, highContrast, isTV, manualNavigation]);
  const surfaceStyle = [(status === 'loading' || status === 'unavailable' || status === 'error') ? styles.centerState : styles.scroll, highContrast && { backgroundColor: '#000000' }, style];
  const onSurfaceLayout = useFocusTarget(surfaceStyle, (event) => {
    const h = event.nativeEvent.layout.height;
    const w = event.nativeEvent.layout.width;
    viewportRef.current = h;
    setViewportHeight(previous => Math.abs(previous - h) > 1 ? h : previous);
    setViewportWidth(previous => Math.abs(previous - w) > 1 ? w : previous);
  });

  // Timed lines are synced even if a provider/cache entry forgot
  // the flag; plain display is only for truly untimed text.
  const synced = !!(data && Array.isArray(data.lines)
    && data.lines.length > 1
    && data.lines.some((line) => Number.isFinite(line?.time) && line.time > 0));
  const lines = synced ? data.lines : [];

  // Karaoke clock anchor: the last REAL position sample. SegmentText (active
  // line only) interpolates from this per frame.
  const localClockRef = useRef({ pos: positionMs, at: monotonicNowMs() });
  // Shared clock anchored by the Player on every native sample; the
  // 500ms position prop alone made sync start late and fill jump.
  const clockRef = playbackClockRef || localClockRef;
  useEffect(() => {
    if (playbackClockRef) return;
    clockRef.current = reanchorPosition(clockRef.current, positionMs, monotonicNowMs(), isPlaying);
  }, [positionMs, isPlaying, playbackClockRef, clockRef]);

  // Active line follows the SAME interpolated clock as the green fill.
  // Position samples arrive only a few times a second; deriving the active
  // line from the raw sample made the line change (and the scroll) lag
  // behind the singing, so the green fill was already mid-line when the
  // list finally moved. This checks the interpolated clock every display
  // frame but only re-renders when the active INDEX actually changes:
  // SyncedLines/LineRow are memoized, so it is not the old whole-list
  // per-frame re-render that caused the ~15 FPS karaoke bottleneck.
  const [tickMs, setTickMs] = useState(positionMs);
  const positionMsRef = useRef(positionMs);
  positionMsRef.current = positionMs;
  const tickIndexRef = useRef(-1);
  const tickLinesRef = useRef(null);
  useEffect(() => {
    if (!isPlaying || !synced) {
      tickIndexRef.current = activeLineIndex(lines, positionMsRef.current);
      setTickMs(positionMsRef.current);
      return undefined;
    }
    // New lyrics object (same source upgrading line->word sync, or data
    // arriving mid-song): recompute the active line immediately from
    // the shared clock instead of waiting for the next position publish.
    if (tickLinesRef.current !== lines) {
      tickLinesRef.current = lines;
      tickIndexRef.current = -1;
    }
    let timer = null;
    let cancelled = false;
    const step = () => {
      if (cancelled) return;
      const candidate = karaokeDisplayPosition(clockRef.current, monotonicNowMs(), true);
      const index = activeLineIndex(lines, candidate);
      if (index !== tickIndexRef.current) {
        tickIndexRef.current = index;
        setTickMs(candidate);
      }
      const nextLine = lines[index + 1];
      if (!nextLine) return;
      // Wake at the next line boundary (activeLineIndex applies +50ms),
      // capped at 1s because interpolation itself caps at 1s past the
      // last real sample. No per-frame loop just to watch for a line
      // change: three rAF loops (fill, progress, active line) were
      // competing for the JS thread.
      const delay = (Number(nextLine.time) || 0) * 1000 - 50 - candidate;
      timer = setTimeout(step, Math.min(1000, Math.max(16, delay)));
    };
    step();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isPlaying, synced, lines]);

  // Active line = last one whose timestamp has passed (reference: real
  // position, interpolated between samples). Binary search.
  const activeIndex = useMemo(
    () => (synced ? activeLineIndex(lines, isPlaying
      ? Math.max(tickMs, positionMs, karaokeDisplayPosition(clockRef.current, monotonicNowMs(), true))
      : positionMs) : -1),
    [synced, lines, tickMs, positionMs, isPlaying, clockRef]
  );
  // One mount diagnostic per lyrics object: line/segment counts
  // are the rendering load the first lines start with.
  useEffect(() => {
    if (!synced) return;
    logEvent('LYRICS', 'Letra montada', {
      detail: {
        lines: lines.length,
        segments: lines.reduce((total, line) => total + (line.segments?.length || 0), 0),
        syncLevel: data?.syncLevel || null,
        script: display.script,
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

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
    markManualNavigation();
  }, [stopScrollAnimation, markManualNavigation]);
  const syncedContentStyle = useMemo(
    // Davi 0.7.0: the song starts with the first line where the
    // third already-sung line sits (three lines above the middle),
    // and the list does not scroll until the green focus reaches
    // the middle; from there it scrolls keeping the active line
    // centered. Half-viewport at the bottom so the last line can
    // still reach the middle.
    () => [styles.syncedContent, {
      paddingTop: viewportHeight * 0.36,
      // Enough trailing room for the last line to reach the same
      // anchor (50% legacy, 38% with subtle animation enabled).
      paddingBottom: viewportHeight * (1 - effects.anchorRatio),
    }],
    [viewportHeight, effects.anchorRatio]
  );

  // Reset the metrics cache when the song/lyrics change.
  useEffect(() => {
    stopScrollAnimation();
    manualUntilRef.current = 0;
    setManualNavigation(false);
    if (manualTimerRef.current) clearTimeout(manualTimerRef.current);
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
    const desired = anchoredScrollOffset({
      lineY: line.y,
      lineHeight: line.height,
      viewportHeight: viewport,
      contentHeight,
      anchorRatio: effects.anchorRatio,
    });
    if (desired === null) return false;
    if (Math.abs(desired - offsetRef.current) < 2) return true;
    offsetRef.current = desired;
    scroll.scrollTo({ y: desired, animated: !reduceMotion });
    return true;
  }, [activeIndex, synced, display.fontScale, display.contrast, display.script, display.showTranslation, romanized, reduceMotion, viewportHeight, stopScrollAnimation, effects.anchorRatio]);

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
    markManualNavigation();
    scroll.scrollTo({ y: next, animated: !reduceMotion });
    offsetRef.current = next;
    return true;
  }, [reduceMotion, stopScrollAnimation, markManualNavigation]);

  useImperativeHandle(ref, () => ({
    scrollPage,
    scrollToTop: () => {
      offsetRef.current = 0;
      scrollRef.current?.scrollTo({ y: 0, animated: true });
    },
    isScrollable: () => contentHeightRef.current > viewportRef.current + 2,
  }), [scrollPage]);

  // Cascade only for a sequential line advance. A seek, track change
  // or first mount gets a stable key with no replayed cascade.
  const cascadeStateRef = useRef({ data: null, activeIndex: -1, key: 0 });
  const cascadeKey = useMemo(() => {
    const previous = cascadeStateRef.current;
    if (previous.data !== data) {
      cascadeStateRef.current = { data, activeIndex, key: previous.key };
    } else if (activeIndex !== previous.activeIndex) {
      const lineStartMs = (Number(lines[activeIndex]?.time) || 0) * 1000;
      const sequential = activeIndex - previous.activeIndex === 1 && isPlaying
        && positionMs >= lineStartMs - 100 && positionMs - lineStartMs < 1500;
      cascadeStateRef.current = {
        data,
        activeIndex,
        key: sequential ? previous.key + 1 : previous.key,
      };
    }
    return cascadeStateRef.current.key;
  }, [data, activeIndex, isPlaying, positionMs, lines]);
  const effectivePositionMs = isPlaying
    ? karaokeDisplayPosition(clockRef.current, monotonicNowMs(), true)
    : positionMs;
  const interludeGapAfterIndices = useMemo(
    () => (effects.interludeDots && synced ? interludeGaps(lines).map((gap) => gap.afterIndex) : []),
    [effects.interludeDots, synced, lines]
  );
  const declaredWordTiming = /word/i.test(String(data?.timing || data?.type || ''))
    || data?.nativeWordTiming === true;
  const interlude = effects.interludeDots && synced
    ? interludeAt(lines, effectivePositionMs)
    : null;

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
      {translationFailed && !data.translation?.lines?.length && <Text style={styles.stateText}>Tradução indisponível · exibindo o original</Text>}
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
      {translationFailed && !data.translation?.lines?.length && <Text style={styles.stateText}>Tradução indisponível · exibindo o original</Text>}
      <SyncedLines
        lines={lines}
        activeIndex={activeIndex}
        romanized={romanized}
        script={display.script}
        fontSize={baseFont}
        leftAligned={sideBySide}
        reduceMotion={reduceMotion}
        highContrast={highContrast}
        karaoke={karaoke}
        syncLevel={data.syncLevel}
        translations={googleTranslation || data.translation?.lines || null}
        showTranslation={display.showTranslation}
        effects={effects}
        cascadeKey={cascadeKey}
        interludeAfterIndex={interlude ? interlude.afterIndex : null}
        interludeGapAfterIndices={interludeGapAfterIndices}
        declaredWordTiming={declaredWordTiming}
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

export default LyricsView;
