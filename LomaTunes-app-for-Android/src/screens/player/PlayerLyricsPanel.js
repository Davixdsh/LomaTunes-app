import React from 'react';
import {
  View,
} from 'react-native';

import Focusable from '../../components/Focusable';
import LyricsView from '../../components/LyricsView';
import styles from './Player.styles';

/**
 * Lyrics Mode over the Player: synchronized lyrics (or loading/error state)
 * for the CURRENT song, inside a height-limited panel.
 */
export default function PlayerLyricsPanel({
  height,
  lyricsKey,
  lyricsData,
  lyricsStatus,
  positionMs,
  playbackClockRef,
  isPlaying,
  lyricsDisplay,
  lyricsViewRef,
  onRetry,
  onFocus,
  interactive = true,
}) {
  if (!interactive) {
    return (
      <View style={[styles.autoLyrics, { height }]} pointerEvents="none">
        <LyricsView key={lyricsKey || 'next'} data={lyricsData} status={lyricsStatus}
          positionMs={positionMs} playbackClockRef={playbackClockRef}
          isPlaying={isPlaying} style={styles.lyricsViewFill}
          displayPreferences={lyricsDisplay} />
      </View>
    );
  }
  return (
    <View style={[styles.autoLyrics, { height }]}>
      <Focusable
        id="player-lyrics-scroll"
        group="player"
        order={3}
        style={styles.lyricsScrollFocusable}
        focusStyle={styles.lyricsScrollFocusStyle}
        onDirection={(direction) => {
          const handled = lyricsViewRef.current?.scrollPage(direction) === true;
          return handled;
        }}
        onFocus={onFocus}
      >
        <LyricsView
          key={lyricsKey || 'no-track'}
          ref={lyricsViewRef}
          data={lyricsData}
          status={lyricsStatus}
          positionMs={positionMs}
          playbackClockRef={playbackClockRef}
          isPlaying={isPlaying}
          style={styles.lyricsViewFill}
          onPressRetry={onRetry}
          displayPreferences={lyricsDisplay}
        />
      </Focusable>
    </View>
  );
}
