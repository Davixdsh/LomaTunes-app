import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Image,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Animated,
  useWindowDimensions,
} from 'react-native';
import { Audio, Video } from 'expo-av';

import PlayerControls from '../components/PlayerControls';
import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';
import { getUserId } from '../services/userService';
import { reportPlay } from '../services/musicService';
import { getStreamUrl, setupAudioMode } from '../services/mediaService';
import { searchTracks } from '../services/searchService';
import * as YtDlpBridge from '../native/YtDlpBridge';

const HUD_TIMEOUT_MS = 3500;

export default function PlayerScreen({ route, navigation }) {
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const isTVLayout = screenWidth >= 800 && screenWidth > screenHeight;
  const artworkSize = isTVLayout
    ? Math.min(520, Math.max(220, screenHeight * 0.68), screenWidth * 0.38)
    : Math.min(520, Math.max(160, screenWidth - 80), Math.max(160, screenHeight * 0.62));

  const initialTrack = route.params?.track || null;
  const searchQuery = route.params?.searchQuery || null;

  const [sound, setSound] = useState(null);
  const [videoSource, setVideoSource] = useState(null);
  const videoRef = useRef(null);
  const [currentTrack, setCurrentTrack] = useState(initialTrack);
  const [queue, setQueue] = useState(initialTrack ? [initialTrack] : []);
  const [queueIndex, setQueueIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [mediaType, setMediaType] = useState('audio');
  const [controlsVisible, setControlsVisible] = useState(true);

  const mediaTypeRef = useRef('audio');
  const userIdRef = useRef(null);
  const soundRef = useRef(null);
  const isPlayingRef = useRef(false);
  const queueRef = useRef([]);
  const queueIndexRef = useRef(0);
  const positionRef = useRef(0);
  const currentTrackRef = useRef(initialTrack);
  const isLoadingRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const controlsVisibleRef = useRef(true);
  const controlsTimerRef = useRef(null);
  const hudOpacity = useRef(new Animated.Value(1)).current;
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  useEffect(() => {
    soundRef.current = sound;
    isPlayingRef.current = isPlaying;
    queueRef.current = queue;
    queueIndexRef.current = queueIndex;
    positionRef.current = position;
    mediaTypeRef.current = mediaType;
  }, [sound, isPlaying, queue, queueIndex, position, mediaType]);

  const clearControlsTimer = useCallback(() => {
    if (controlsTimerRef.current) {
      clearTimeout(controlsTimerRef.current);
      controlsTimerRef.current = null;
    }
  }, []);

  const hideControls = useCallback(() => {
    controlsVisibleRef.current = false;
    Animated.timing(hudOpacity, {
      toValue: 0,
      duration: 180,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && !controlsVisibleRef.current) setControlsVisible(false);
    });
  }, [hudOpacity]);

  const restartControlsTimer = useCallback(() => {
    clearControlsTimer();
    if (!currentTrackRef.current || !isPlayingRef.current) return;
    controlsTimerRef.current = setTimeout(hideControls, HUD_TIMEOUT_MS);
  }, [clearControlsTimer, hideControls]);

  const showControls = useCallback(() => {
    clearControlsTimer();
    controlsVisibleRef.current = true;
    setControlsVisible(true);
    hudOpacity.stopAnimation();
    hudOpacity.setValue(0);
    Animated.timing(hudOpacity, {
      toValue: 1,
      duration: 180,
      useNativeDriver: true,
    }).start();
    restartControlsTimer();
  }, [clearControlsTimer, hudOpacity, restartControlsTimer]);

  const touchVisibleControls = useCallback(() => {
    if (controlsVisibleRef.current) restartControlsTimer();
  }, [restartControlsTimer]);

  // Controles chamados pelo RemoteControlProvider. A visibilidade é exposta
  // por ref para que OK revele o HUD sem depender de um render intermediário.
  const togglePlayPause = useCallback(async () => {
    touchVisibleControls();
    const currentSound = soundRef.current;
    const currentVideo = videoRef.current;
    if (isPlayingRef.current) {
      if (currentSound) await currentSound.pauseAsync();
      else if (currentVideo) await currentVideo.pauseAsync();
    } else {
      if (currentSound) await currentSound.playAsync();
      else if (currentVideo) await currentVideo.playAsync();
    }
  }, [touchVisibleControls]);

  const next = useCallback(async () => {
    touchVisibleControls();
    const idx = queueIndexRef.current;
    const q = queueRef.current;
    if (idx < q.length - 1) {
      const nextIndex = idx + 1;
      queueIndexRef.current = nextIndex;
      setQueueIndex(nextIndex);
      await loadAndPlay(q[nextIndex]);
    }
  }, [touchVisibleControls]);

  const previous = useCallback(async () => {
    touchVisibleControls();
    const pos = positionRef.current;
    const currentSound = soundRef.current;
    const idx = queueIndexRef.current;
    const q = queueRef.current;
    if (pos > 3000) {
      if (currentSound) await currentSound.setPositionAsync(0);
      else if (videoRef.current) await videoRef.current.setPositionAsync(0);
    } else if (idx > 0) {
      const previousIndex = idx - 1;
      queueIndexRef.current = previousIndex;
      setQueueIndex(previousIndex);
      await loadAndPlay(q[previousIndex]);
    }
  }, [touchVisibleControls]);

  useEffect(() => {
    global.__playerControls = {
      togglePlayPause,
      next,
      previous,
      revealControls: showControls,
      touchControls: touchVisibleControls,
      isControlsVisible: () => controlsVisibleRef.current,
    };
    return () => {
      delete global.__playerControls;
    };
  }, [togglePlayPause, next, previous, showControls, touchVisibleControls]);

  useEffect(() => {
    setupAudioMode();
    loadUserId();
    if (searchQuery) performSearch(searchQuery);
    else if (initialTrack) loadAndPlay(initialTrack);

    return () => {
      clearControlsTimer();
      loadGenerationRef.current += 1;
      YtDlpBridge.cancelCurrentRequest();
      soundRef.current?.unloadAsync().catch(() => {});
      videoRef.current?.unloadAsync().catch(() => {});
    };
    // A rota monta uma vez por faixa; os callbacks usam refs para o restante.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (currentTrack && isPlaying) restartControlsTimer();
    else clearControlsTimer();
    return clearControlsTimer;
  }, [currentTrack, isPlaying, restartControlsTimer, clearControlsTimer]);

  useEffect(() => {
    if (!controlsVisible) return undefined;
    const timer = setTimeout(() => {
      if (FocusManager.getGroup() === 'player') FocusManager.focus('player-play-pause');
    }, 0);
    return () => clearTimeout(timer);
  }, [controlsVisible]);

  const loadUserId = async () => {
    userIdRef.current = await getUserId();
  };

  const performSearch = async (query) => {
    try {
      setIsLoading(true);
      const result = await searchTracks(query);
      if (result.tracks?.length > 0) {
        setQueue(result.tracks);
        setQueueIndex(0);
        queueIndexRef.current = 0;
        setCurrentTrack(result.tracks[0]);
        currentTrackRef.current = result.tracks[0];
        loadAndPlay(result.tracks[0]);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setIsLoading(false);
    }
  };

  const loadAndPlay = async (track, requestedMediaType = mediaTypeRef.current) => {
    if (isLoadingRef.current) {
      await YtDlpBridge.cancelCurrentRequest();
      isLoadingRef.current = false;
    }
    const generation = ++loadGenerationRef.current;
    isLoadingRef.current = true;

    try {
      setIsLoading(true);
      setError(null);
      currentTrackRef.current = track;
      controlsVisibleRef.current = true;
      setControlsVisible(true);
      hudOpacity.stopAnimation();
      hudOpacity.setValue(1);

      const prevSound = soundRef.current;
      if (prevSound) {
        await prevSound.unloadAsync();
        soundRef.current = null;
        setSound(null);
      }
      if (videoRef.current) {
        await videoRef.current.unloadAsync();
        videoRef.current = null;
        setVideoSource(null);
      }

      const streamResult = await getStreamUrl(track.uri, requestedMediaType);
      if (!streamResult.success) throw new Error(streamResult.error || 'Falha ao obter stream');
      if (generation !== loadGenerationRef.current) return;

      if (requestedMediaType === 'video') {
        setSound(null);
        setVideoSource({ uri: streamResult.url, headers: streamResult.headers });
      } else {
        const { sound: newSound } = await Audio.Sound.createAsync(
          { uri: streamResult.url, headers: streamResult.headers },
          { shouldPlay: true },
          onPlaybackStatusUpdate
        );
        if (generation !== loadGenerationRef.current) {
          await newSound.unloadAsync();
          return;
        }
        soundRef.current = newSound;
        setSound(newSound);
        setVideoSource(null);
      }
      setCurrentTrack(track);
      setMediaType(requestedMediaType);
      mediaTypeRef.current = requestedMediaType;
      setIsPlaying(true);
      isPlayingRef.current = true;
      restartControlsTimer();

      if (userIdRef.current) reportPlay(userIdRef.current, track);
    } catch (err) {
      if (generation === loadGenerationRef.current) {
        console.error('[Player] Erro ao reproduzir:', err);
        setError(err.message);
      }
    } finally {
      if (generation === loadGenerationRef.current) {
        setIsLoading(false);
        isLoadingRef.current = false;
      }
    }
  };

  const onPlaybackStatusUpdate = useCallback((status) => {
    if (status.isLoaded) {
      setPosition(status.positionMillis || 0);
      setDuration(status.durationMillis || 0);
      setIsPlaying(status.isPlaying);
      isPlayingRef.current = status.isPlaying;
      if (status.didJustFinish) next();
    } else if (status.error) {
      setError(`Erro do player: ${status.error}`);
    }
  }, [next]);

  const handleMediaTypeChange = async (nextType) => {
    if (nextType === mediaType || !currentTrackRef.current) return;
    showControls();
    setMediaType(nextType);
    await loadAndPlay(currentTrackRef.current, nextType);
  };

  const toggleMute = async () => {
    touchVisibleControls();
    if (soundRef.current) {
      const status = await soundRef.current.getStatusAsync();
      await soundRef.current.setIsMutedAsync(!status.isMuted);
    }
  };

  const playQueueTrack = (track, index) => {
    touchVisibleControls();
    queueIndexRef.current = index;
    setQueueIndex(index);
    loadAndPlay(track);
  };

  const formatTime = (ms) => {
    if (!ms || !isFinite(ms)) return '0:00';
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };

  const progressPercent = duration > 0 ? (position / duration) * 100 : 0;
  const scrollProps = {
    scrollRef: pageScrollRef,
    scrollOffsetRef: pageOffsetRef,
  };

  const progressBar = (
    <View style={styles.progressContainer}>
      <Text style={styles.time}>{formatTime(position)}</Text>
      <View style={styles.progressBar}>
        <View style={[styles.progressFill, { width: `${progressPercent}%` }]} />
      </View>
      <Text style={styles.time}>{formatTime(duration)}</Text>
    </View>
  );

  const muteControl = (
    <Focusable id="player-mute" group="player" order={5} {...scrollProps} onPress={toggleMute}>
      <TouchableOpacity focusable={false} onPress={toggleMute} style={styles.muteButton}>
        <Text style={styles.muteButtonText}>🔊</Text>
      </TouchableOpacity>
    </Focusable>
  );

  const queueContent = queue.length > 1 ? (
    <View style={styles.queueSection}>
      <Text style={styles.queueTitle}>Fila</Text>
      {queue.slice(0, 50).map((track, index) => (
        <Focusable
          key={track.id || index}
          id={`queue-item-${index}`}
          group="player"
          order={10 + index}
          {...scrollProps}
          onPress={() => playQueueTrack(track, index)}
        >
          <TouchableOpacity
            focusable={false}
            style={[styles.queueItem, index === queueIndex && styles.queueItemActive]}
            onPress={() => playQueueTrack(track, index)}
          >
            <Text style={[styles.queueItemTitle, index === queueIndex && styles.queueItemTitleActive]} numberOfLines={1}>
              {track.title}
            </Text>
            <Text style={styles.queueItemArtist} numberOfLines={1}>{track.artist}</Text>
          </TouchableOpacity>
        </Focusable>
      ))}
    </View>
  ) : null;

  if (isLoading && !currentTrack) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
        <Text style={styles.loadingText}>Carregando...</Text>
      </View>
    );
  }

  if (mediaType === 'video' && videoSource) {
    return (
      <View style={styles.videoContainer}>
        <Video
          ref={videoRef}
          source={videoSource}
          style={StyleSheet.absoluteFillObject}
          shouldPlay
          useNativeControls={false}
          resizeMode="contain"
          onPlaybackStatusUpdate={onPlaybackStatusUpdate}
        />
        {controlsVisible && (
          <Animated.View style={[styles.videoHud, { opacity: hudOpacity }]}>
            <View style={styles.videoTrackInfo}>
              <Text style={styles.videoTitle} numberOfLines={1}>{currentTrack?.title || '—'}</Text>
              <Text style={styles.videoArtist} numberOfLines={1}>{currentTrack?.artist || 'Desconhecido'}</Text>
            </View>
            {progressBar}
            <PlayerControls
              isPlaying={isPlaying}
              onBack={() => navigation.goBack()}
              onPlayPause={togglePlayPause}
              onNext={next}
              onPrevious={previous}
              onMediaTypeChange={handleMediaTypeChange}
              mediaType={mediaType}
              isLoading={isLoading}
              {...scrollProps}
              onInteraction={touchVisibleControls}
            />
            {muteControl}
          </Animated.View>
        )}
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <ScrollView
        ref={pageScrollRef}
        contentContainerStyle={[styles.content, isTVLayout && styles.contentTV]}
        onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
        scrollEventThrottle={16}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.audioLayout, isTVLayout && styles.audioLayoutTV]}>
          <View style={[styles.artworkContainer, { width: artworkSize, height: artworkSize }]}>
            {currentTrack?.artworkUrl ? (
              <Image source={{ uri: currentTrack.artworkUrl }} style={styles.artwork} />
            ) : (
              <View style={styles.artworkPlaceholder}><Text style={styles.artworkPlaceholderText}>♪</Text></View>
            )}
          </View>

          <View style={[styles.audioPanel, isTVLayout && styles.audioPanelTV]}>
            <View style={[styles.trackInfo, isTVLayout && styles.trackInfoTV]}>
              <Text style={styles.title} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
              <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
            </View>

            {controlsVisible && (
              <Animated.View style={{ opacity: hudOpacity }}>
                {progressBar}
                <PlayerControls
                  isPlaying={isPlaying}
                  onBack={() => navigation.goBack()}
                  onPlayPause={togglePlayPause}
                  onNext={next}
                  onPrevious={previous}
                  onMediaTypeChange={handleMediaTypeChange}
                  mediaType={mediaType}
                  isLoading={isLoading}
                  {...scrollProps}
                  onInteraction={touchVisibleControls}
                />
                <View style={styles.bottomControls}>{muteControl}</View>
                {queueContent}
                {error && <View style={styles.errorContainer}><Text style={styles.errorText}>{error}</Text></View>}
              </Animated.View>
            )}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  content: { padding: 20, paddingBottom: 46, alignItems: 'center' },
  contentTV: { paddingHorizontal: 34, paddingTop: 30, width: '100%', maxWidth: 1700, alignSelf: 'center' },
  audioLayout: { width: '100%', alignItems: 'center' },
  audioLayoutTV: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'center', gap: 44 },
  audioPanel: { width: '100%', alignItems: 'center' },
  audioPanelTV: { flex: 1, maxWidth: 980, alignItems: 'stretch', paddingTop: 28 },
  loadingContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#121212' },
  loadingText: { color: '#fff', marginTop: 10, fontSize: 16 },
  artworkContainer: { borderRadius: 16, overflow: 'hidden', marginBottom: 28, maxWidth: '100%', backgroundColor: '#282828' },
  artwork: { width: '100%', height: '100%' },
  artworkPlaceholder: { width: '100%', height: '100%', backgroundColor: '#282828', justifyContent: 'center', alignItems: 'center' },
  artworkPlaceholderText: { fontSize: 80, color: '#b3b3b3' },
  trackInfo: { alignItems: 'center', marginBottom: 25, width: '100%' },
  trackInfoTV: { alignItems: 'flex-start' },
  title: { fontSize: 26, fontWeight: 'bold', color: '#fff', textAlign: 'center', marginBottom: 7 },
  artist: { fontSize: 19, color: '#b3b3b3', textAlign: 'center' },
  progressContainer: { flexDirection: 'row', alignItems: 'center', width: '100%', marginBottom: 20 },
  time: { color: '#b3b3b3', fontSize: 13, width: 48, textAlign: 'center' },
  progressBar: { flex: 1, height: 5, backgroundColor: '#3d3d3d', borderRadius: 3, marginHorizontal: 10 },
  progressFill: { height: '100%', backgroundColor: '#1DB954', borderRadius: 3 },
  bottomControls: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', marginBottom: 24 },
  muteButton: { width: 58, height: 50, justifyContent: 'center', alignItems: 'center' },
  muteButtonText: { fontSize: 24 },
  queueSection: { width: '100%', marginTop: 14 },
  queueTitle: { fontSize: 20, fontWeight: 'bold', color: '#fff', marginBottom: 10 },
  queueItem: { padding: 14, borderBottomWidth: 1, borderBottomColor: '#282828' },
  queueItemActive: { backgroundColor: '#1a1a1a', borderLeftWidth: 3, borderLeftColor: '#1DB954' },
  queueItemTitle: { color: '#fff', fontSize: 15, marginBottom: 3 },
  queueItemTitleActive: { color: '#1DB954' },
  queueItemArtist: { color: '#727272', fontSize: 13 },
  errorContainer: { backgroundColor: '#3d1f1f', padding: 15, borderRadius: 8, marginTop: 20, width: '100%' },
  errorText: { color: '#ff6b6b' },
  videoContainer: { flex: 1, backgroundColor: '#000' },
  videoHud: { position: 'absolute', left: 30, right: 30, bottom: 34, maxWidth: 1200, alignSelf: 'center', padding: 22, borderRadius: 16, backgroundColor: 'rgba(18,18,18,0.94)' },
  videoTrackInfo: { alignItems: 'flex-start', marginBottom: 10 },
  videoTitle: { color: '#fff', fontSize: 22, fontWeight: '700', marginBottom: 4 },
  videoArtist: { color: '#b3b3b3', fontSize: 16 },
});
