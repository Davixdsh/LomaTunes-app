import React from 'react';
import {
  View,
} from 'react-native';

import Focusable from '../../components/Focusable';
import LyricsView from '../../components/LyricsView';
import styles from './Player.styles';

/**
 * Modo Letras sobre o Player: letra sincronizada (ou estado de carga/erro)
 * da música ATUAL, dentro de um painel com altura limitada.
 */
export default function PlayerLyricsPanel({
  height,
  lyricsKey,
  lyricsData,
  lyricsStatus,
  positionMs,
  lyricsDisplay,
  lyricsViewRef,
  onRetry,
  onFocus,
}) {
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
          style={styles.lyricsViewFill}
          onPressRetry={onRetry}
          displayPreferences={lyricsDisplay}
        />
      </Focusable>
    </View>
  );
}
