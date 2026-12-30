import React from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import TrackArtwork from '../../components/TrackArtwork';
import { backdropArtworkUrl } from '../../utils/artworkUrl';
import styles from './Player.styles';

/**
 * Cover/lyrics/loading shown over the clip surface until the first
 * frame is actually ready for display (Davi: while the clip cannot
 * play it stayed on a grey screen). The native surface mounts and
 * loads underneath; this opaque layer is what the user sees, so a
 * slow manifest/segment load — or a failure that returns to audio —
 * never exposes the empty grey WebView2/ExoPlayer surface. It is
 * removed only by the first-frame signal, never by a timer, and it
 * does not intercept touches (the HUD above it stays usable).
 */
export default function PlayerVideoLoadingOverlay({
  currentTrack, autoLyrics, progressPercent = null, buffering = false,
}) {
  return (
    <View pointerEvents="none" style={overlayStyles.root}>
      {currentTrack && (
        <View pointerEvents="none" style={StyleSheet.absoluteFillObject}>
          <View style={styles.backdropOverscan}>
            <TrackArtwork
              uri={backdropArtworkUrl(currentTrack.artworkUrl)}
              extraUris={backdropArtworkUrl(currentTrack.artworkFallbackUrl)}
              videoId={currentTrack.videoId || currentTrack.id}
              blurRadius={24}
              resizeMode="cover"
              placeholderText=""
            />
          </View>
          <View style={[styles.backdropOverscan, styles.lyricsBackdropTint]} />
        </View>
      )}
      <View style={overlayStyles.content}>
        <View style={overlayStyles.artwork}>
          <TrackArtwork
            uri={currentTrack?.artworkUrl}
            extraUris={currentTrack?.artworkFallbackUrl}
            videoId={currentTrack?.videoId || currentTrack?.id}
            highResolution
            style={styles.artwork}
            resizeMode="cover"
            placeholderText="♪"
          />
        </View>
        <Text style={overlayStyles.title} numberOfLines={2}>
          {currentTrack?.title || '—'}
        </Text>
        <Text style={overlayStyles.artist} numberOfLines={1}>
          {currentTrack?.artist || 'Desconhecido'}
        </Text>
        <ActivityIndicator size="large" color="#1DB954" style={overlayStyles.spinner} />
        <Text style={overlayStyles.loadingText}>
          {buffering ? 'Carregando…' : 'Carregando videoclipe…'}
          {Number.isFinite(progressPercent)
            ? ` ${Math.max(0, Math.min(100, Math.round(progressPercent)))}%`
            : ''}
        </Text>
        {!!autoLyrics && (
          <View style={overlayStyles.lyrics}>{autoLyrics}</View>
        )}
      </View>
    </View>
  );
}

const overlayStyles = StyleSheet.create({
  root: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#121212',
    overflow: 'hidden',
    // Above the video surface (zIndex 1 on Windows), below HUD (3).
    zIndex: 2,
  },
  content: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingBottom: 120,
  },
  artwork: {
    width: 220,
    height: 220,
    maxWidth: '70%',
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#282828',
    marginBottom: 20,
  },
  title: {
    color: '#fff',
    fontSize: 24,
    fontWeight: 'bold',
    textAlign: 'center',
    maxWidth: 720,
  },
  artist: {
    color: '#b3b3b3',
    fontSize: 17,
    textAlign: 'center',
    marginTop: 6,
    maxWidth: 720,
  },
  spinner: { marginTop: 22 },
  loadingText: { color: '#fff', fontSize: 15, marginTop: 10 },
  lyrics: {
    width: '100%',
    maxWidth: 900,
    maxHeight: 180,
    marginTop: 18,
    overflow: 'hidden',
  },
});
