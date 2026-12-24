/**
 * Synced lyric rows and the source credit line for LyricsView. Split
 * from LyricsView; row memoization and geometry rules are unchanged.
 */

import React, { useRef, useEffect } from 'react';
import { View, Text, Animated, Easing, Linking } from 'react-native';

import Focusable from './Focusable';
import { SegmentText } from './LyricsKaraoke';
import { lyricsViewStyles as styles } from './LyricsView.styles';

// Same size and weight on every line: highlighting does not change geometry.
// Memoized with stable props (see SyncedLines): a position update that does
// not change the active line re-renders no row at all.
const LineRow = React.memo(function LineRow({ text, romanized, script, active, fontSize, highContrast, reduceMotion, leftAligned, onLayout, segments, clockRef, isPlaying, pausedPositionMs }) {
  const target = active || highContrast ? 1 : 0.30;
  const opacity = useRef(new Animated.Value(target)).current;
  const shownTargetRef = useRef(target);
  useEffect(() => {
    // Mount: the value already starts at target, so starting a
    // 300ms timing per row (every line of the song, at track
    // start) was pure mount work competing with the first
    // karaoke frames. Only animate real target changes.
    if (shownTargetRef.current === target) return undefined;
    shownTargetRef.current = target;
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


// All synced rows. Memoized so position updates that keep the same active
// line (the common case while playing) skip mapping the whole lyric; the
// active row's fill is driven by SegmentText's own clock, not by props.
export const SyncedLines = React.memo(function SyncedLines({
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
