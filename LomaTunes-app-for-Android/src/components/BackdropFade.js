/**
 * BackdropFade - LomaTunes
 *
 * Smooth gradient from a backdrop image into the page background
 * (Davi 2026-12-26: the old stack of a few alpha bands showed
 * visible lines/marks where the image met the black). No gradient
 * library ships in the bundle, so the fade is many thin bands
 * whose alpha follows a smoothstep curve: with 96 bands the step
 * between neighbours is under 1.6% alpha and each band is ~2-3px,
 * so no band edge is visible on Windows or Android.
 */
import React from 'react';
import { View, StyleSheet } from 'react-native';

const BAND_COUNT = 96;
// Page background the image fades into (#121212).
const FADE_RGB = '18,18,18';

const BAND_ALPHAS = Array.from({ length: BAND_COUNT }, (_, index) => {
  const t = (index + 1) / BAND_COUNT;
  // Smoothstep: gentle at both ends, steeper in the middle, so the
  // image dissolves instead of ending at a visible edge.
  return t * t * (3 - 2 * t);
});

export default function BackdropFade({ style, reverse = false, maxAlpha = 1 }) {
  const alphas = (reverse ? [...BAND_ALPHAS].reverse() : BAND_ALPHAS)
    .map((alpha) => alpha * maxAlpha);
  return (
    <View style={[styles.fade, style]} pointerEvents="none"
      accessible={false} importantForAccessibility="no-hide-descendants">
      {alphas.map((alpha, index) => (
        <View
          key={index}
          style={[styles.band, {
            backgroundColor: `rgba(${FADE_RGB},${alpha.toFixed(3)})`,
          }]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  fade: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  band: { flex: 1 },
});
