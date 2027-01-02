/**
 * Synced lyric rows and the source credit line for LyricsView.
 *
 * Subtle animation (opt-in per profile) is transform/opacity only.
 * Each row owns two Animated values: one progress value interpolated
 * to opacity+scale, and one cascade offset. Rows outside the cascade
 * window receive no cascade metadata and do not animate for it.
 */

import React, { useRef, useEffect } from 'react';
import { View, Text, Animated, Easing, Linking } from 'react-native';

import Focusable from './Focusable';
import { SegmentText } from './LyricsKaraoke';
import { lyricsViewStyles as styles } from './LyricsView.styles';
import {
  LYRICS_ANIMATION,
  cascadeForDistance,
  lineVisualTarget,
} from '../utils/lyricsAnimation';

const EASING = Easing.bezier(0.26, 0.86, 0.44, 0.985);

const LineRow = React.memo(function LineRow({
  text, romanized, translation, showTranslation, script, active, fontSize,
  highContrast, reduceMotion, leftAligned, onLayout, segments, syncLevel,
  clockRef, isPlaying, pausedPositionMs, effects, cascade, cascadeKey, declaredWordTiming,
}) {
  const target = lineVisualTarget({ active, effects, highContrast });
  const progress = useRef(new Animated.Value(active ? 1 : 0)).current;
  const cascadeY = useRef(new Animated.Value(0)).current;
  const shownRef = useRef(null);
  const cascadeKeyRef = useRef(cascadeKey);
  const cascadeRef = useRef(cascade);
  cascadeRef.current = cascade;
  const cascadeEnabled = !!cascade;

  useEffect(() => {
    const signature = `${active ? 1 : 0}|${target.opacity}|${target.scale}|${effects?.lineEmphasis ? 1 : 0}`;
    if (shownRef.current === null) {
      // Mount already starts at the correct visual state; animating
      // every row of a long lyric at track start is wasted work.
      shownRef.current = signature;
      progress.setValue(active ? 1 : 0);
      return undefined;
    }
    if (shownRef.current === signature) return undefined;
    shownRef.current = signature;
    progress.stopAnimation();
    if (reduceMotion || highContrast) {
      progress.setValue(active ? 1 : 0);
      return undefined;
    }
    const animation = Animated.timing(progress, {
      toValue: active ? 1 : 0,
      duration: LYRICS_ANIMATION.opacityDurationMs,
      easing: EASING,
      useNativeDriver: true,
      isInteraction: false,
    });
    animation.start();
    return () => animation.stop();
  }, [active, target.opacity, target.scale, effects?.lineEmphasis, progress, reduceMotion, highContrast]);

  useEffect(() => {
    if (cascadeKeyRef.current === cascadeKey && cascadeEnabled) return undefined;
    cascadeKeyRef.current = cascadeKey;
    cascadeY.stopAnimation();
    const currentCascade = cascadeRef.current;
    if (!currentCascade || reduceMotion || highContrast) {
      cascadeY.setValue(0);
      return undefined;
    }
    cascadeY.setValue(currentCascade.fromYPx);
    const animation = Animated.timing(cascadeY, {
      toValue: 0,
      duration: currentCascade.durationMs,
      delay: currentCascade.delayMs,
      easing: EASING,
      useNativeDriver: true,
      isInteraction: false,
    });
    animation.start();
    return () => animation.stop();
  }, [cascadeEnabled, cascadeKey, cascadeY, reduceMotion, highContrast]);

  useEffect(() => () => {
    progress.stopAnimation();
    cascadeY.stopAnimation();
  }, [progress, cascadeY]);

  const alignment = leftAligned ? 'left' : 'center';
  const color = highContrast && active ? '#fff500' : '#ffffff';
  const inactive = lineVisualTarget({ active: false, effects, highContrast });
  const activeTarget = lineVisualTarget({ active: true, effects, highContrast });
  const opacity = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [inactive.opacity, 1],
  });
  const scale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [inactive.scale, activeTarget.scale],
  });
  const showOriginal = showTranslation && translation ? true : script !== 'romanized';
  return (
    <View style={styles.lineWrap} onLayout={onLayout}>
      <Animated.View style={effects?.lineEmphasis ? { opacity, transformOrigin: leftAligned ? 'left center' : 'center', transform: [{ scale }, { translateY: cascadeY }] } : { opacity }}>
        {active && segments?.length && showOriginal ? (
          <SegmentText
            segments={segments}
            lineText={text}
            clockRef={clockRef}
            isPlaying={isPlaying}
            pausedPositionMs={pausedPositionMs}
            fontSize={fontSize}
            color={color}
            alignment={alignment}
            syncLevel={syncLevel}
            wordEmphasisEnabled={!!effects?.wordEmphasis}
            declaredWordTiming={declaredWordTiming}
          />
        ) : (
          <Text style={[styles.line, { fontSize, lineHeight: Math.round(fontSize * 1.38), textAlign: alignment, color }]}>
            {showOriginal ? text : (romanized || text)}
          </Text>
        )}
        {showTranslation && translation && translation !== text && (
          <Text style={{ color, fontSize: Math.round(fontSize * 0.67), lineHeight: Math.round(fontSize * 0.95), textAlign: alignment, marginTop: 4 }}>
            {translation}
          </Text>
        )}
        {(script === 'both' || (showTranslation && script === 'romanized')) && romanized && romanized !== text && romanized !== translation && (
          <Text style={{ color, fontSize: Math.round(fontSize * 0.67), lineHeight: Math.round(fontSize * 0.95), textAlign: alignment, marginTop: 4 }}>{romanized}</Text>
        )}
      </Animated.View>
    </View>
  );
});

const InterludeDots = React.memo(function InterludeDots({ fontSize, alignment, pulse, visible = true, highContrast = false }) {
  const opacity = useRef(new Animated.Value(highContrast ? 1 : 0.45)).current;
  useEffect(() => {
    opacity.stopAnimation();
    if (!visible) {
      opacity.setValue(0);
      return undefined;
    }
    if (!pulse) {
      opacity.setValue(highContrast ? 1 : 0.45);
      return undefined;
    }
    const animation = Animated.loop(Animated.sequence([
      Animated.timing(opacity, { toValue: 0.9, duration: 700, easing: Easing.inOut(Easing.ease), useNativeDriver: true, isInteraction: false }),
      Animated.timing(opacity, { toValue: 0.35, duration: 700, easing: Easing.inOut(Easing.ease), useNativeDriver: true, isInteraction: false }),
    ]));
    animation.start();
    return () => animation.stop();
  }, [opacity, pulse, visible, highContrast]);
  return (
    <View
      accessibilityLabel="Intervalo instrumental"
      style={{ alignItems: alignment === 'left' ? 'flex-start' : 'center', height: Math.round(fontSize * 1.2), justifyContent: 'center' }}
    >
      <Animated.Text style={{ color: '#ffffff', opacity, fontSize: Math.round(fontSize * 0.8), letterSpacing: 6 }}>
        •••
      </Animated.Text>
    </View>
  );
});

export const SyncedLines = React.memo(function SyncedLines({
  lines, activeIndex, romanized, translations, showTranslation, script,
  fontSize, leftAligned, reduceMotion, highContrast, karaoke, syncLevel,
  clockRef, isPlaying, pausedPositionMs, lineLayoutHandler, effects,
  cascadeKey, interludeAfterIndex, interludeGapAfterIndices, declaredWordTiming,
}) {
  const rows = [];
  if (effects?.interludeDots && interludeGapAfterIndices?.includes(-1)) {
    rows.push(
      <InterludeDots
        key="interlude-intro"
        fontSize={fontSize}
        alignment={leftAligned ? 'left' : 'center'}
        pulse={!!effects?.interludePulse && interludeAfterIndex === -1}
        visible={interludeAfterIndex === -1}
        highContrast={highContrast}
      />,
    );
  }
  lines.forEach((line, index) => {
    const isActive = index === activeIndex;
    rows.push(
      <LineRow
        key={`${index}-${line.time}`}
        text={line.text}
        romanized={line.romanized || (romanized?.success ? romanized.lines[index] : null)}
        translation={line.translation || translations?.[index] || null}
        showTranslation={showTranslation}
        script={script}
        active={isActive}
        fontSize={fontSize}
        leftAligned={leftAligned}
        reduceMotion={reduceMotion}
        highContrast={highContrast}
        segments={karaoke ? line.segments : null}
        syncLevel={syncLevel}
        clockRef={clockRef}
        isPlaying={isActive && isPlaying}
        pausedPositionMs={isActive ? pausedPositionMs : null}
        onLayout={lineLayoutHandler(index)}
        effects={effects}
        cascade={cascadeForDistance(index - activeIndex, effects)}
        cascadeKey={cascadeKey}
        declaredWordTiming={declaredWordTiming}
      />,
    );
    if (effects?.interludeDots && interludeGapAfterIndices?.includes(index)) {
      rows.push(
        <InterludeDots
          key={`interlude-${index}`}
          fontSize={fontSize}
          alignment={leftAligned ? 'left' : 'center'}
          pulse={!!effects?.interludePulse && interludeAfterIndex === index}
          visible={interludeAfterIndex === index}
          highContrast={highContrast}
        />,
      );
    }
  });
  return rows;
});

export const CreditLine = React.memo(function CreditLine({ attribution }) {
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
