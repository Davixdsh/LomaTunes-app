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
  useWindowDimensions,
} from 'react-native';

import Focusable, { useFocusTarget } from './Focusable';
import { normalizeLyricsDisplay } from '../utils/lyricsPreferences';
import { romanizeLyricsData } from '../services/lyricsService';

const RETRY_CENTER_ATTEMPTS = 5;
const RETRY_CENTER_DELAY_MS = 60;

const LineRow = React.memo(function LineRow({ text, romanized, script, active, tone, fontSize, highContrast, onLayout }) {
  return (
    <View style={styles.lineWrap} onLayout={onLayout}>
      <Text
        style={[
          styles.line,
          { fontSize },
          active
            ? styles.lineActive
            : tone === 'past'
              ? styles.linePast
              : styles.lineFuture,
          { lineHeight: Math.round(fontSize * 1.45) },
          highContrast && { color: active ? '#fff500' : '#ffffff', textShadowRadius: 0 },
        ]}
      >
        {script === 'romanized' && romanized ? romanized : text}
      </Text>
      {script === 'both' && romanized && romanized !== text && <Text style={{ color: highContrast ? '#ffffff' : '#b3b3b3', fontSize: Math.round(fontSize * 0.8), lineHeight: Math.round(fontSize * 1.2), textAlign: 'center' }}>{romanized}</Text>}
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
  const offsetRef = useRef(0);
  const viewportRef = useRef(0);
  const contentHeightRef = useRef(0);
  const lineMetricsRef = useRef(new Map());
  const activeRef = useRef(-1);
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
    viewportRef.current = event.nativeEvent.layout.height;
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

  const baseFont = Math.round((isTV ? 21 : 18) * display.fontScale);
  const activeFont = Math.round((isTV ? 27 : 22) * display.fontScale);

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
    lineMetricsRef.current = new Map();
    activeRef.current = -1;
    if (scrollRef.current?.scrollTo) {
      offsetRef.current = 0;
      scrollRef.current.scrollTo({ y: 0, animated: false });
    }
  }, [data, display.fontScale, display.contrast, display.script, romanized]);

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
    if (Math.abs(desired - offsetRef.current) < 2) return true;
    scroll.scrollTo({ y: desired, animated: true });
    offsetRef.current = desired;
    return true;
  }, [activeIndex, synced, display.fontScale, display.contrast, display.script, romanized]);

  useEffect(() => {
    if (!synced || activeIndex < 0) return;
    if (activeRef.current === activeIndex) return;
    activeRef.current = activeIndex;

    let attempts = 0;
    let timer = null;
    const attempt = () => {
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
    scroll.scrollTo({ y: next, animated: true });
    offsetRef.current = next;
    return true;
  }, []);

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
      contentContainerStyle={styles.syncedContent}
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
      {lines.map((line, index) => {
        const isActive = index === activeIndex;
        const tone = index < activeIndex ? 'past' : 'future';
        return (
          <LineRow
            key={`${index}-${line.time}`}
            text={line.text}
            romanized={romanized?.success ? romanized.lines[index] : null}
            script={display.script}
            active={isActive}
            tone={tone}
            fontSize={isActive ? activeFont : baseFont}
            highContrast={highContrast}
            onLayout={(event) => captureLineMetrics(index, event)}
          />
        );
      })}
      {/* Espaço final para a última linha poder centralizar. */}
      <View style={{ height: Math.min(160, Math.max(0, viewportRef.current * 0.3)) }} />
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
    paddingVertical: 7,
    paddingHorizontal: 6,
  },
  line: {
    lineHeight: 30,
    textAlign: 'center',
  },
  lineActive: {
    color: '#fff',
    fontWeight: '800',
    textShadowColor: 'rgba(29,185,84,0.55)',
    textShadowRadius: 12,
  },
  linePast: {
    color: '#8f8f8f',
  },
  lineFuture: {
    color: '#5c5c5c',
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
