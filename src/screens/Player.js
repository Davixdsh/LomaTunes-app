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
import { Video } from 'expo-av';

import PlayerControls from '../components/PlayerControls';
import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';
import { getUserId } from '../services/userService';
import { reportPlay } from '../services/musicService';
import {
  setupAudioMode,
  playAudio,
  pauseAudio,
  resumeAudio,
  stopAudio,
  seekTo,
  onPlaybackStatusChange,
  getPlaybackStatus,
  getCurrentTrack,
  getCurrentSound,
  getCurrentStreamDiagnostics,
  invalidateStreamCache,
  getVideoFile,
} from '../services/mediaService';
import { searchTracks } from '../services/searchService';
import * as YtDlpBridge from '../native/YtDlpBridge';
import {
  createStreamDiagnostic,
  formatStreamDebug,
  getHttpStatus,
  withRetryContext,
} from '../utils/errors';

const HUD_TIMEOUT_MS = 3500;

function isForbiddenPlayerError(error) {
  return getHttpStatus(error) === 403 || /403|Forbidden|InvalidResponseCode/i.test(String(error?.message || error || ''));
}

export default function PlayerScreen({ route, navigation }) {
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const isTVLayout = screenWidth >= 800 && screenWidth > screenHeight;
  const artworkSize = isTVLayout
    ? Math.min(520, Math.max(220, screenHeight * 0.68), screenWidth * 0.38)
    : Math.min(520, Math.max(160, screenWidth - 80), Math.max(160, screenHeight * 0.62));

  const initialTrack = route.params?.track || null;
  const searchQuery = route.params?.searchQuery || null;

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
  const [errorDiagnostic, setErrorDiagnostic] = useState(null);
  const [mediaType, setMediaType] = useState('audio');
  const [controlsVisible, setControlsVisible] = useState(true);

  const mediaTypeRef = useRef('audio');
  const userIdRef = useRef(null);
  const isPlayingRef = useRef(false);
  const queueRef = useRef([]);
  const queueIndexRef = useRef(0);
  const positionRef = useRef(0);
  const currentTrackRef = useRef(initialTrack);
  const isLoadingRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const hasRetriedRef = useRef(false);
  const controlsVisibleRef = useRef(true);
  const controlsTimerRef = useRef(null);
  const hudOpacity = useRef(new Animated.Value(1)).current;
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);
  const diagnosticScrollRef = useRef(null);
  const diagnosticOffsetRef = useRef(0);
  const diagnosticContentHeightRef = useRef(0);
  const diagnosticViewportHeightRef = useRef(0);
  const [diagnosticScrollInfo, setDiagnosticScrollInfo] = useState({
    offset: 0,
    contentHeight: 0,
    viewportHeight: 0,
  });

  useEffect(() => {
    isPlayingRef.current = isPlaying;
    queueRef.current = queue;
    queueIndexRef.current = queueIndex;
    positionRef.current = position;
    mediaTypeRef.current = mediaType;
  }, [isPlaying, queue, queueIndex, position, mediaType]);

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

  // O limite acompanha o espaço disponível em portrait, landscape e TV. O
  // diagnóstico continua completo; somente sua viewport fica limitada.
  const diagnosticMaxHeight = Math.max(1, Math.floor(screenHeight * 0.38));

  const handleDiagnosticDirection = useCallback((direction) => {
    if (direction !== 'UP' && direction !== 'DOWN') return false;

    const contentHeight = diagnosticContentHeightRef.current;
    const viewportHeight = diagnosticViewportHeightRef.current || diagnosticMaxHeight;
    const maxOffset = Math.max(0, contentHeight - viewportHeight);
    if (maxOffset <= 0) return false;

    const currentOffset = Math.min(Math.max(0, diagnosticOffsetRef.current), maxOffset);
    const step = Math.max(48, viewportHeight * 0.72);
    const nextOffset = Math.min(
      maxOffset,
      Math.max(0, currentOffset + (direction === 'DOWN' ? step : -step)),
    );
    if (nextOffset === currentOffset) return false;

    diagnosticOffsetRef.current = nextOffset;
    setDiagnosticScrollInfo((previous) => ({
      ...previous,
      offset: nextOffset,
    }));
    diagnosticScrollRef.current?.scrollTo({ y: nextOffset, animated: true });
    return true;
  }, [diagnosticMaxHeight]);

  useEffect(() => {
    // Cada erro começa no topo, sem reaproveitar a posição de um diagnóstico
    // anterior que já foi desmontado.
    diagnosticOffsetRef.current = 0;
    diagnosticContentHeightRef.current = 0;
    diagnosticViewportHeightRef.current = 0;
    setDiagnosticScrollInfo({ offset: 0, contentHeight: 0, viewportHeight: 0 });
    diagnosticScrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [errorDiagnostic, error]);

  const loadUserId = async () => {
    userIdRef.current = await getUserId();
  };

  const showPlaybackDiagnostic = useCallback((diagnostic) => {
    setErrorDiagnostic(diagnostic || null);
    setError(diagnostic?.message || 'Não foi possível reproduzir a mídia. Diagnóstico não disponível.');
  }, []);

  /**
   * Carrega e reproduz uma faixa. Para áudio, delega à instância global do
   * MediaService (sobrevive à desmontagem da tela); para vídeo, usa o player
   * local ligado à tela.
   */
  const loadAndPlay = async (track, requestedMediaType = mediaTypeRef.current, opts = {}) => {
    const isRetry = opts.retry === true;
    const retryAttempt = opts.retryAttempt || (isRetry ? 2 : 1);
    if (!isRetry) hasRetriedRef.current = false;

    if (isLoadingRef.current) {
      await YtDlpBridge.cancelCurrentRequest();
      isLoadingRef.current = false;
    }
    const generation = ++loadGenerationRef.current;
    isLoadingRef.current = true;

    try {
      setIsLoading(true);
      setError(null);
      setErrorDiagnostic(null);
      currentTrackRef.current = track;
      controlsVisibleRef.current = true;
      setControlsVisible(true);
      hudOpacity.stopAnimation();
      hudOpacity.setValue(1);

      // Limpar qualquer vídeo anterior (o vídeo é ligado à tela).
      if (videoRef.current) {
        await videoRef.current.unloadAsync();
        videoRef.current = null;
        setVideoSource(null);
      }

      if (requestedMediaType === 'video') {
        // Vídeo requer a tela; encerra o áudio global antes. O yt-dlp local
        // baixa video+audio e gera UM arquivo MP4 (merge via ffmpeg embarcado)
        // compatível com o ExoPlayer; o player toca o arquivo local.
        await stopAudio();
        const videoResult = await getVideoFile(track.uri, '720p');
        if (!videoResult.success) {
          const videoError = new Error(videoResult.error || 'Falha ao preparar o vídeo.');
          videoError.code = videoResult.code;
          videoError.diagnostic = videoResult.diagnostic;
          throw videoError;
        }
        if (generation !== loadGenerationRef.current) return;
        setVideoSource({ uri: `file://${videoResult.filePath}` });
      } else {
        // Áudio usa a instância global e continua ao sair do Player.
        const result = await playAudio(track, null, isRetry ? 'initial-retry' : 'initial', {
          retryAttempt,
          attempts: opts.attempts,
          cacheInvalidated: opts.cacheInvalidated,
        });
        if (!result.success) {
          const playbackError = new Error(result.error || 'Falha ao reproduzir áudio.');
          playbackError.code = result.code;
          playbackError.diagnostic = result.diagnostic;
          throw playbackError;
        }
        if (generation !== loadGenerationRef.current) return;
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
      if (generation !== loadGenerationRef.current) return;
      const diagnostic = err.diagnostic || createStreamDiagnostic(err, {
        stage: requestedMediaType === 'video' ? 'PLAYER_LOAD' : 'PLAYER_LOAD',
        source: requestedMediaType === 'video' ? 'EXOPLAYER_OKHTTP' : 'MEDIA_SERVICE',
        mediaType: requestedMediaType,
        retryAttempt,
        retryPerformed: isRetry,
        cacheInvalidated: opts.cacheInvalidated,
      });
      const attempts = [...(opts.attempts || []), diagnostic];

      if (isForbiddenPlayerError(diagnostic) && !hasRetriedRef.current && track?.uri) {
        // A abertura inicial pode rejeitar a Promise sem emitir status.error.
        // Preservar a primeira tentativa, invalidar o cache e tentar somente uma vez.
        hasRetriedRef.current = true;
        const cacheInvalidated = invalidateStreamCache(track.uri, requestedMediaType);
        await loadAndPlay(track, requestedMediaType, {
          retry: true,
          retryAttempt: 2,
          attempts,
          cacheInvalidated,
        });
        return;
      }

      const finalDiagnostic = withRetryContext(diagnostic, {
        attempts,
        retryAttempt,
        retryPerformed: isRetry,
        cacheInvalidated: opts.cacheInvalidated,
      });
      console.error('[Player] Erro ao reproduzir:', finalDiagnostic.code);
      showPlaybackDiagnostic(finalDiagnostic);
    } finally {
      if (generation === loadGenerationRef.current) {
        setIsLoading(false);
        isLoadingRef.current = false;
      }
    }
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

  // Controles chamados pelo RemoteControlProvider. A visibilidade é exposta
  // por ref para que OK revele o HUD sem depender de um render intermediário.
  const togglePlayPause = useCallback(async () => {
    touchVisibleControls();
    if (mediaTypeRef.current === 'video') {
      const currentVideo = videoRef.current;
      try {
        if (isPlayingRef.current) {
          if (currentVideo) await currentVideo.pauseAsync();
        } else if (currentVideo) {
          await currentVideo.playAsync();
        }
      } catch (error) {
        showPlaybackDiagnostic(createStreamDiagnostic(error, {
          stage: 'PLAYER_PLAY',
          source: 'EXOPLAYER_OKHTTP',
          mediaType: 'video',
          streamDiagnostics: getCurrentStreamDiagnostics(),
          range: null,
        }));
      }
    } else if (isPlayingRef.current) {
      const pauseResult = await pauseAudio();
      if (!pauseResult?.success) showPlaybackDiagnostic(pauseResult.diagnostic);
    } else {
      const result = await resumeAudio();
      if (!result?.success) {
        const diagnostic = result?.diagnostic || createStreamDiagnostic(result || { code: 'PLAYER_RESUME_ERROR' }, {
          stage: 'PLAYER_RESUME',
          source: 'EXOPLAYER_OKHTTP',
          mediaType: 'audio',
        });
        if (isForbiddenPlayerError(diagnostic) && !hasRetriedRef.current && currentTrackRef.current?.uri) {
          // playAsync() pode falhar após pausa longa. Preservar a tentativa,
          // invalidar o cache e reextrair no máximo uma vez.
          hasRetriedRef.current = true;
          const cacheInvalidated = invalidateStreamCache(currentTrackRef.current.uri, 'audio');
          await loadAndPlay(currentTrackRef.current, 'audio', {
            retry: true,
            retryAttempt: 2,
            attempts: [diagnostic],
            cacheInvalidated,
          });
        } else {
          showPlaybackDiagnostic(withRetryContext(diagnostic, { attempts: [diagnostic] }));
        }
      }
    }
  }, [touchVisibleControls, showPlaybackDiagnostic]);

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
    const idx = queueIndexRef.current;
    const q = queueRef.current;
    if (pos > 3000) {
      if (mediaTypeRef.current === 'video') {
        if (videoRef.current) await videoRef.current.setPositionAsync(0);
      } else {
        const result = await seekTo(0);
        if (!result?.success) showPlaybackDiagnostic(result.diagnostic || createStreamDiagnostic(result, {
          stage: 'PLAYER_SEEK',
          source: 'EXOPLAYER_OKHTTP',
          mediaType: 'audio',
        }));
      }
    } else if (idx > 0) {
      const previousIndex = idx - 1;
      queueIndexRef.current = previousIndex;
      setQueueIndex(previousIndex);
      await loadAndPlay(q[previousIndex]);
    }
  }, [touchVisibleControls]);

  // Handler de status (áudio global e vídeo local). Normaliza os dois formatos
  // e aplica a recuperação limitada em caso de HTTP 403.
  const statusHandlerRef = useRef(() => {});
  statusHandlerRef.current = (status) => {
    if (status.isLoaded) {
      setPosition(status.positionMillis || 0);
      setDuration(status.durationMillis || 0);
      setIsPlaying(status.isPlaying);
      isPlayingRef.current = status.isPlaying;
      if (status.didJustFinish) next();
    } else if (status.error || status.diagnostic) {
      const diagnostic = status.diagnostic || createStreamDiagnostic(status.error, {
        stage: 'PLAYER_LOAD',
        source: 'EXOPLAYER_OKHTTP',
        mediaType: mediaTypeRef.current,
        streamDiagnostics: getCurrentStreamDiagnostics(),
        range: null,
      });
      if (isForbiddenPlayerError(diagnostic) && !hasRetriedRef.current) {
        hasRetriedRef.current = true;
        const track = currentTrackRef.current;
        const type = mediaTypeRef.current;
        if (track?.uri) {
          const cacheInvalidated = invalidateStreamCache(track.uri, type);
          loadAndPlay(track, type, {
            retry: true,
            retryAttempt: 2,
            attempts: [diagnostic],
            cacheInvalidated,
          });
        }
      } else {
        showPlaybackDiagnostic(withRetryContext(diagnostic, { attempts: [diagnostic] }));
      }
    }
  };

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

    // Reanexar à reprodução global em andamento (continuidade ao voltar).
    const existingTrack = getCurrentTrack();
    const existingStatus = getPlaybackStatus();

    // O áudio global usa { position, duration, error }; o handler espera o
    // formato do expo-av. Normalizar aqui.
    const unsubscribe = onPlaybackStatusChange((status) => {
      statusHandlerRef.current({
        isLoaded: status.isLoaded,
        isPlaying: status.isPlaying,
        positionMillis: status.position || 0,
        durationMillis: status.duration || 0,
        didJustFinish: status.didJustFinish,
        error: status.error,
        diagnostic: status.diagnostic,
      });
    });

    if (searchQuery) {
      performSearch(searchQuery);
    } else if (initialTrack) {
      loadAndPlay(initialTrack);
    } else if (existingTrack && existingStatus.isLoaded) {
      // Restaurar interface com o estado da reprodução em andamento.
      currentTrackRef.current = existingTrack;
      setCurrentTrack(existingTrack);
      setMediaType('audio');
      mediaTypeRef.current = 'audio';
      setIsPlaying(existingStatus.isPlaying);
      isPlayingRef.current = existingStatus.isPlaying;
      setPosition(existingStatus.position || 0);
      setDuration(existingStatus.duration || 0);
      setQueue([existingTrack]);
      setQueueIndex(0);
      queueRef.current = [existingTrack];
      queueIndexRef.current = 0;
      restartControlsTimer();
    }

    return () => {
      unsubscribe();
      clearControlsTimer();
      loadGenerationRef.current += 1;
      YtDlpBridge.cancelCurrentRequest();
      // IMPORTANTE: não descarregar o áudio global. A música deve continuar
      // tocando quando o usuário sai do Player. Só o vídeo (ligado à tela) é
      // liberado.
      if (videoRef.current) {
        videoRef.current.unloadAsync().catch(() => {});
        videoRef.current = null;
      }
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

  const handleMediaTypeChange = async (nextType) => {
    if (nextType === mediaType || !currentTrackRef.current) return;
    showControls();
    setMediaType(nextType);
    await loadAndPlay(currentTrackRef.current, nextType);
  };

  const toggleMute = async () => {
    touchVisibleControls();
    if (mediaTypeRef.current === 'audio') {
      const sound = getCurrentSound();
      if (sound) {
        const status = await sound.getStatusAsync();
        await sound.setIsMutedAsync(!status.isMuted);
      }
    } else if (videoRef.current) {
      const status = await videoRef.current.getStatusAsync();
      await videoRef.current.setIsMutedAsync(!status.isMuted);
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

  const hasDiagnosticScroll = diagnosticScrollInfo.contentHeight > diagnosticScrollInfo.viewportHeight + 2;
  const canScrollDiagnosticDown = diagnosticScrollInfo.offset < Math.max(
    0,
    diagnosticScrollInfo.contentHeight - diagnosticScrollInfo.viewportHeight - 2,
  );

  const playbackErrorPanel = (errorDiagnostic || error) ? (
    <Focusable
      id="player-diagnostic"
      group="player"
      order={6}
      {...scrollProps}
      onFocus={touchVisibleControls}
      onDirection={handleDiagnosticDirection}
      focusStyle={styles.diagnosticFocusStyle}
      style={styles.diagnosticFocusTarget}
    >
      <View style={styles.errorContainer}>
        <ScrollView
          ref={diagnosticScrollRef}
          style={[styles.debugErrorScroll, { maxHeight: diagnosticMaxHeight }]}
          contentContainerStyle={styles.debugErrorContent}
          nestedScrollEnabled
          focusable={false}
          showsVerticalScrollIndicator
          persistentScrollbar
          scrollEventThrottle={16}
          onLayout={(event) => {
            const viewportHeight = event.nativeEvent.layout.height;
            diagnosticViewportHeightRef.current = viewportHeight;
            setDiagnosticScrollInfo((previous) => ({
              ...previous,
              viewportHeight,
            }));
          }}
          onContentSizeChange={(...dimensions) => {
            const contentHeight = dimensions[1];
            diagnosticContentHeightRef.current = contentHeight;
            setDiagnosticScrollInfo((previous) => ({
              ...previous,
              contentHeight,
            }));
          }}
          onScroll={(event) => {
            const offset = Math.max(0, event.nativeEvent.contentOffset.y);
            diagnosticOffsetRef.current = offset;
            setDiagnosticScrollInfo((previous) => ({
              ...previous,
              offset,
            }));
          }}
        >
          <Text style={styles.errorText}>{errorDiagnostic?.message || error}</Text>
          {__DEV__ && errorDiagnostic && (
            <Text selectable style={styles.debugErrorText}>{formatStreamDebug(errorDiagnostic)}</Text>
          )}
        </ScrollView>
        {hasDiagnosticScroll && (
          <Text style={styles.diagnosticScrollIndicator} accessibilityLabel="Indicador de rolagem">
            {canScrollDiagnosticDown ? '▼' : '▲'}
          </Text>
        )}
      </View>
    </Focusable>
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
          onPlaybackStatusUpdate={statusHandlerRef.current}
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
            {playbackErrorPanel}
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
                {isLoading && mediaType === 'video' && (
                  <Text style={styles.preparingText}>Preparando vídeo (download local)…</Text>
                )}
                {isLoading && mediaType === 'audio' && (
                  <Text style={styles.preparingText}>Preparando áudio (download local)…</Text>
                )}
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
                {playbackErrorPanel}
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
  preparingText: { color: '#ffd1d1', fontSize: 14, textAlign: 'center', marginBottom: 14 },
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
  diagnosticFocusTarget: { width: '100%' },
  diagnosticFocusStyle: { borderColor: '#1DB954', borderRadius: 10 },
  errorContainer: { backgroundColor: '#3d1f1f', padding: 15, borderRadius: 8, marginTop: 20, width: '100%' },
  debugErrorScroll: { width: '100%', flexGrow: 0 },
  debugErrorContent: { paddingBottom: 4 },
  errorText: { color: '#ff6b6b', lineHeight: 20 },
  debugErrorText: { color: '#ffd1d1', fontSize: 12, lineHeight: 17, marginTop: 12, fontFamily: 'monospace' },
  diagnosticScrollIndicator: { color: '#ffd1d1', fontSize: 14, lineHeight: 18, textAlign: 'center', marginTop: 2 },
  videoContainer: { flex: 1, backgroundColor: '#000' },
  videoHud: { position: 'absolute', left: 30, right: 30, bottom: 34, maxWidth: 1200, alignSelf: 'center', padding: 22, borderRadius: 16, backgroundColor: 'rgba(18,18,18,0.94)' },
  videoTrackInfo: { alignItems: 'flex-start', marginBottom: 10 },
  videoTitle: { color: '#fff', fontSize: 22, fontWeight: '700', marginBottom: 4 },
  videoArtist: { color: '#b3b3b3', fontSize: 16 },
});
