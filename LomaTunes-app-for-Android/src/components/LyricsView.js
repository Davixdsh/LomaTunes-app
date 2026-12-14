/**
 * LyricsView - LomaTunes Mobile
 *
 * Visualização de letras sincronizadas (LRC) do Player. A linha atual (a que
 * corresponde à posição real da mídia) fica em destaque no centro; linhas
 * passadas e futuras ficam discretas acima/abaixo; a lista rola suavemente
 * apenas quando a linha ativa muda (nunca a cada frame).
 *
 * Também expõe uma API imperativa (forwardRef) para o Focusable do Player
 * rolar a lista com ↑/↓ do D-pad/controle remoto.
 *
 * Suporta:
 *  - letra sincronizada (lines com { time, text });
 *  - letra simples (plainText, synced=false) — sem timestamps inventados;
 *  - estados de carregamento / indisponível / erro.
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

const RETRY_CENTER_ATTEMPTS = 5;
const RETRY_CENTER_DELAY_MS = 60;

// Mesmo tamanho e peso em todas as linhas: destacar não altera a geometria.
const LineRow = React.memo(function LineRow({ text, romanized, script, active, fontSize, highContrast, reduceMotion, leftAligned, onLayout }) {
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
        <Text style={[styles.line, { fontSize, lineHeight: Math.round(fontSize * 1.38), textAlign: alignment, color }]}>
          {script === 'romanized' && romanized ? romanized : text}
        </Text>
        {script === 'both' && romanized && romanized !== text && (
          <Text style={{ color, fontSize: Math.round(fontSize * 0.67), lineHeight: Math.round(fontSize * 0.95), textAlign: alignment, marginTop: 4 }}>{romanized}</Text>
        )}
      </Animated.View>
    </View>
  );
});

const LyricsView = forwardRef(function LyricsView(
  {
    data = null,
    status = 'loading', // 'loading' | 'ready' | 'unavailable' | 'error'
    positionMs = 0,
    style,
    onPressRetry,
    displayPreferences,
  },
  ref
) {
  const { width, height } = useWindowDimensions();
  const isTV = width >= 800 && width > height;
  const scrollRef = useRef(null);
  const [viewportHeight, setViewportHeight] = useState(0);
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
    viewportRef.current = h;
    setViewportHeight(previous => Math.abs(previous - h) > 1 ? h : previous);
  });

  const synced = !!(data && data.synced === true && Array.isArray(data.lines));
  const lines = synced ? data.lines : [];

  // Linha ativa = última cujo timestamp já passou (referência: posição real).
  const activeIndex = useMemo(() => {
    if (!synced || !lines.length) return -1;
    const seconds = Math.max(0, (Number(positionMs) || 0) / 1000);
    let index = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].time <= seconds + 0.05) index = i;
      else break;
    }
    return index;
  }, [synced, lines, positionMs]);

  const baseFont = Math.round((isTV ? Math.max(24, Math.min(42, width * 0.035)) : Math.max(21, Math.min(28, width * 0.065))) * display.fontScale);

  // -------------------------------------------------------------------------
  // Medição das linhas (para centralizar a linha ativa com precisão)
  // -------------------------------------------------------------------------

  const captureLineMetrics = useCallback((index, event) => {
    const layout = event?.nativeEvent?.layout;
    if (!layout) return;
    lineMetricsRef.current.set(index, { y: layout.y, height: layout.height });
  }, []);

  // Reseta o cache de métricas quando a música/letra muda.
  useEffect(() => {
    stopScrollAnimation();
    manualUntilRef.current = 0;
    if (scrollRef.current?.scrollTo) {
      offsetRef.current = 0;
      scrollRef.current.scrollTo({ y: 0, animated: false });
    }
  }, [data, stopScrollAnimation]);

  // -------------------------------------------------------------------------
  // Rolagem automática — somente quando a linha ATIVA muda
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
      toValue: desired, duration: 380, easing: Easing.bezier(0.22, 0.61, 0.36, 1),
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
  // API imperativa: rolagem manual pelo D-pad / controle remoto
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
  // Renderização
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

  // Letra simples (sem timestamps): texto normal rolável.
  if (!synced) {
    const paragraphs = String(data?.plainText || '').trim();
    return (
      <ScrollView
        ref={scrollRef}
        style={surfaceStyle}
        contentContainerStyle={styles.plainContent}
        onLayout={onSurfaceLayout}
        onContentSizeChange={(contentWidth, contentHeight) => {
          contentHeightRef.current = contentHeight;
        }}
        onScroll={(event) => {
          offsetRef.current = Math.max(0, event.nativeEvent.contentOffset.y);
        }}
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
      </ScrollView>
    );
  }

  return (
    <ScrollView
      ref={scrollRef}
      style={surfaceStyle}
      contentContainerStyle={[styles.syncedContent, { paddingBottom: viewportHeight / 2 }]}
      onScrollBeginDrag={() => { stopScrollAnimation(); manualUntilRef.current = monotonicNowMs() + 5000; }}
      onLayout={onSurfaceLayout}
      onContentSizeChange={(contentWidth, contentHeight) => {
        contentHeightRef.current = contentHeight;
      }}
      onScroll={(event) => {
        offsetRef.current = Math.max(0, event.nativeEvent.contentOffset.y);
      }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      showsVerticalScrollIndicator={false}
    >
      {romanized?.success === false && <Text style={styles.stateText}>Romanização indisponível · exibindo o original</Text>}
      {lines.map((line, index) => {
        const isActive = index === activeIndex;
        return (
          <LineRow
            key={`${index}-${line.time}`}
            text={line.text}
            romanized={romanized?.success ? romanized.lines[index] : null}
            script={display.script}
            active={isActive}
            fontSize={baseFont}
            leftAligned={isTV}
            reduceMotion={reduceMotion}
            highContrast={highContrast}
            onLayout={(event) => captureLineMetrics(index, event)}
          />
        );
      })}
    </ScrollView>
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
});

export default LyricsView;
