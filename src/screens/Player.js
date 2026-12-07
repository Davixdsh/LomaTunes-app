import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Animated,
  useWindowDimensions,
} from 'react-native';
import { Video } from 'expo-av';
import styles from './player/Player.styles';
import usePlayerControls from './player/usePlayerControls';
import usePlayerQueue from './player/usePlayerQueue';
import usePlayerPlayback from './player/usePlayerPlayback';

import PlaybackReadiness from '../components/PlaybackReadiness';
import MusicPreferencesModal from '../components/MusicPreferencesModal';
import { getPlayerPreferences, onMusicPreferencesChange } from '../services/musicPreferencesService';
import PlayerControls from '../components/PlayerControls';
import Focusable from '../components/Focusable';
import TrackArtwork from '../components/TrackArtwork';
import AddToPlaylistModal from '../components/AddToPlaylistModal';
import LyricsView from '../components/LyricsView';
import {
  trackIdentityKey,
} from '../services/recommendationService';
import {
  cancelPrefetch,
} from '../services/prefetchService';
import { fetchLyricsForTrack } from '../services/lyricsService';
import * as cacheMaintenance from '../services/cacheMaintenanceService';
import { getUserId } from '../services/userService';
import {
  setupAudioMode,
  onPlaybackStatusChange,
  getPlaybackStatus,
  getCurrentTrack,
  getActiveAudioSource,
} from '../services/mediaService';
import { logEvent } from '../services/diagnosticsService';
import * as YtDlpBridge from '../native/YtDlpBridge';
import {
  formatStreamDebug,
} from '../utils/errors';

// Passo mínimo e granularidade da barra de progresso ao usar o D-pad.


/** Chave estável de uma faixa (vídeo/URI) usada pelas letras. */
function trackKeyOf(track) {
  if (!track) return null;
  return trackIdentityKey(track) || track.uri || (track.title ? `t:${String(track.title)}` : null);
}

export default function PlayerScreen({ route, navigation }) {
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const [artworkRatio, setArtworkRatio] = useState(1);
  const isTVLayout = screenWidth >= 800 && screenWidth > screenHeight;
  const artworkSize = isTVLayout
    ? Math.min(520, Math.max(220, screenHeight * 0.68), screenWidth * 0.38)
    : Math.min(520, Math.max(160, screenWidth - 80), Math.max(160, screenHeight * 0.62));
  // Altura máxima do painel de controles sobre o vídeo: ancorado embaixo, o
  // painel nunca ultrapassa a área visível (a fila rola/encolhe antes de os
  // controles saírem da tela).
  const videoHudMaxHeight = Math.max(240, screenHeight - 56);

  const artworkWidth = isTVLayout ? Math.min(artworkSize, Math.max(160, screenWidth - 68 - 44 - 540)) : artworkSize;
  const artworkDisplayWidth = Math.min(artworkWidth, screenHeight * 0.62 * Math.max(0.4, artworkRatio));
  const artworkBounds = { width: artworkDisplayWidth, height: artworkDisplayWidth / Math.max(0.4, artworkRatio), flexShrink: 0 };

  const initialQueue = Array.isArray(route.params?.queue) ? route.params.queue.filter(Boolean) : [];
  const isPlaylistQueue = Array.isArray(route.params?.queue);
  const initialTrack = route.params?.track || initialQueue[0] || null;

  const [videoSource, setVideoSource] = useState(null);
  const videoRef = useRef(null);
  const videoRefreshLoggedRef = useRef(null);
  // URL de mídia usada no modo VÍDEO (pode diferir do track.uri); invalida no 403.
  const videoStreamMediaUrlRef = useRef(null);
  const [currentTrack, setCurrentTrack] = useState(initialTrack);
  const [isPlaying, setIsPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [errorDiagnostic, setErrorDiagnostic] = useState(null);
  const [mediaType, setMediaType] = useState('audio');
  // Letras sincronizadas (LRCLIB): { status, key, data }.
  const [lyrics, setLyrics] = useState(null);
  const [lyricsDisplay, setLyricsDisplay] = useState({ fontScale: 1, contrast: 'normal' });
  // Pré-visualização de seek (posição escolhida com ← → antes do OK).
  const [seekPreviewMs, setSeekPreviewMs] = useState(null);

  const mediaTypeRef = useRef('audio');
  const seekPreviewRef = useRef(null);
  const seekBarWidthRef = useRef(0);
  // IDs já reproduzidos nesta sessão do Player (para nunca re-recomendar).
  const isPlayingRef = useRef(false);
  const positionRef = useRef(0);
  const currentTrackRef = useRef(initialTrack);
  const isLoadingRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const hasRetriedRef = useRef(false);
  const pendingVideoLoadRef = useRef(null);
  // Identificador da requisição de letras: respostas atrasadas de uma música
  // anterior nunca substituem a letra da música atual.
  const lyricsReqIdRef = useRef(0);
  const lyricsQuerySigRef = useRef('');
  const lyricsViewRef = useRef(null);
  // Rolagem da fila dentro do HUD de vídeo (a área pode encolher/rolar para os
  // controles nunca saírem da área visível).
  const videoQueueRef = useRef(null);
  const videoQueueOffsetRef = useRef(0);
  // Posição de destino (ms) para sincronização quando o usuário troca entre
  // ÁUDIO ↔ VÍDEO. Capturada antes da troca e aplicada assim que a nova mídia
  // estiver pronta. Null = sem seek pendente (carregamento normal).
  const modeSwitchSeekRef = useRef(null);
  // Proteção contra trocas concorrentes: quando uma troca está em andamento,
  // novas solicitações são ignoradas até a troca atual terminar.
  const modeSwitchingRef = useRef(false);
  // Identificação de artista em segundo plano (uma por faixa selecionada).
  const identifyCancelRef = useRef(null);
  const identifyKeyRef = useRef(null);
  // Metadados da fila automática (artista que originou a fila).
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

  const {
    controlsVisible,
    setControlsVisible,
    controlsVisibleRef,
    hudOpacity,
    showAddToPlaylist,
    showMusicPreferences,
    lyricsVisible,
    setLyricsVisible,
    lyricsVisibleRef,
    clearControlsTimer,
    restartControlsTimer,
    showControls,
    touchVisibleControls,
    openAddToPlaylist,
    closeAddToPlaylist,
    openMusicPreferences,
    closeMusicPreferences,
    requestBack,
  } = usePlayerControls({ isLoadingRef, mediaTypeRef, currentTrackRef, isPlayingRef, isPlaying });

  // Ref para playQueueTrack (definido abaixo): o hook da fila usa-o em
  // renderQueueItem sem criar dependência circular com loadAndPlay.
  const playQueueTrackRef = useRef(null);
  const {
    queue,
    setQueue,
    queueIndex,
    setQueueIndex,
    queueRef,
    queueIndexRef,
    playlistQueueRef,
    queueMetaRef,
    userIdRef,
    videoFilePathRef,
    markTrackPlayed,
    rebuildQueueAround,
    maybeExtendQueue,
    scheduleQueuePrefetch,
    renderQueueItem,
    onQueueScroll,
    preferencesChanged,
  } = usePlayerQueue({
    initialQueue,
    initialTrack,
    isPlaylistQueue,
    playQueueTrackRef,
    touchVisibleControls,
    pageScrollRef,
    pageOffsetRef,
    isLoadingRef,
    isPlayingRef,
    mediaTypeRef,
    mediaType,
    isLoading,
    isPlaying,
  });

  useEffect(() => {
    isPlayingRef.current = isPlaying;
    positionRef.current = position;
    mediaTypeRef.current = mediaType;
  }, [isPlaying, position, mediaType]);







  // ---------------------------------------------------------------------------

  // Oculta imediatamente os controles (sem animação): usado ao entrar no modo
  // Letras para liberar espaço e liberar o foco para os elementos da letra.
  // ---------------------------------------------------------------------------
  // Modo Letras (LRCLIB): abre sobre o Player sem interromper a reprodução.
  // ---------------------------------------------------------------------------

  // Busca (com cache LRCLIB) a letra da faixa em segundo plano. Respostas
  // atrasadas de uma música anterior são descartadas pelo número da requisição.
  const requestLyrics = useCallback(async (track, options = {}) => {
    if (!track || (!track.title && !track.uri)) return;
    const key = trackKeyOf(track);
    if (!key) return;
    const artist = track?.artist && track.artist !== 'Desconhecido' ? String(track.artist) : '';
    const sig = `${key}::${artist}::${String(track.title || '').trim()}`;
    if (!options.force && lyricsQuerySigRef.current === sig) return;
    lyricsQuerySigRef.current = sig;
    const requestId = ++lyricsReqIdRef.current;

    // Só altera o estado exibido quando a faixa ainda é a atual do Player.
    const displayedTrack = currentTrackRef.current;
    const displayed = !!displayedTrack && key === trackKeyOf(displayedTrack);
    if (displayed) {
      setLyrics((previous) => {
        if (previous && previous.key === key &&
            (previous.status === 'loading' || previous.status === 'ready')) return previous;
        return { status: 'loading', key, data: null };
      });
    }

    const result = await fetchLyricsForTrack(track, { force: options.force === true });
    // Resposta de uma requisição antiga/troca de música: nunca aplicar.
    if (lyricsReqIdRef.current !== requestId || !displayed) return;
    if (result.ok) setLyrics({ status: 'ready', key, data: result.data });
    else if (result.status === 'unavailable') setLyrics({ status: 'unavailable', key, data: null });
    else setLyrics({ status: 'error', key, data: null });
  }, []);

  // Ao trocar de música — ou quando a identificação (MusicBrainz/parse)
  // atualiza o artista/título — (re)busca a letra em segundo plano. Nunca
  // bloqueia o início da reprodução.
  useEffect(() => {
    if (currentTrack) requestLyrics(currentTrack);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack, requestLyrics]);


  // ---------------------------------------------------------------------------
  // Identificação automática do artista (sem bloquear a reprodução)
  // ---------------------------------------------------------------------------









  // Limpeza periódica leve enquanto o Player está aberto (o app em uso baixa
  // mídia apenas a partir daqui). Nunca interrompe a reprodução.

  // Toda mudança de fila/posição/tipo — e também quando a faixa atual termina
  // de carregar (isLoading false) — recalcula a janela de pré-carga (3
  // próximas), estende a fila quando necessário e verifica o cache em segundo
  // plano, sempre sem bloquear nada.


  useEffect(() => onMusicPreferencesChange(event => {
    if (event.displayChanged) getPlayerPreferences({ cloud: false }).then(settings => setLyricsDisplay(settings.lyricsDisplay)).catch(error => logEvent('LYRICS', 'Aparência indisponível', { level: 'warn', detail: { error: error.message } }));
    if (event.lyricsChanged && currentTrackRef.current) requestLyrics(currentTrackRef.current, { force: true });
  }), [requestLyrics]);

  // O limite acompanha o espaço disponível em portrait, landscape e TV. O
  // diagnóstico continua completo; somente sua viewport fica limitada.
  const diagnosticMaxHeight = Math.max(1, Math.floor(screenHeight * 0.38));



  const loadUserId = async () => {
    userIdRef.current = await getUserId();
    const preferences = await getPlayerPreferences();
    setLyricsDisplay(preferences.lyricsDisplay || { fontScale: 1, contrast: 'normal' });
  };

  const statusHandlerRef = useRef(() => {});

  const {
    loadAndPlay,
    togglePlayPause,
    next,
    previous,
    handleMediaTypeChange,
    playQueueTrack,
    formatTime,
    commitSeek,
    handleSeekDirection,
    clearSeekPreview,
    handleBarTouchSeek,
    beginIdentification,
    handleDiagnosticDirection,
  } = usePlayerPlayback({
    videoSource,
    setVideoSource,
    setCurrentTrack,
    currentTrackRef,
    setIsPlaying,
    isPlayingRef,
    setPosition,
    positionRef,
    setDuration,
    duration,
    setIsLoading,
    isLoadingRef,
    setError,
    setErrorDiagnostic,
    error,
    errorDiagnostic,
    mediaType,
    setMediaType,
    mediaTypeRef,
    setSeekPreviewMs,
    seekPreviewRef,
    videoRef,
    videoRefreshLoggedRef,
    videoStreamMediaUrlRef,
    seekBarWidthRef,
    loadGenerationRef,
    hasRetriedRef,
    pendingVideoLoadRef,
    modeSwitchSeekRef,
    modeSwitchingRef,
    identifyCancelRef,
    identifyKeyRef,
    statusHandlerRef,
    diagnosticScrollRef,
    diagnosticOffsetRef,
    diagnosticContentHeightRef,
    diagnosticViewportHeightRef,
    setDiagnosticScrollInfo,
    diagnosticMaxHeight,
    setQueue,
    setQueueIndex,
    queueRef,
    queueIndexRef,
    playlistQueueRef,
    queueMetaRef,
    videoFilePathRef,
    userIdRef,
    controlsVisibleRef,
    lyricsVisibleRef,
    markTrackPlayed,
    rebuildQueueAround,
    maybeExtendQueue,
    scheduleQueuePrefetch,
    showControls,
    restartControlsTimer,
    clearControlsTimer,
    touchVisibleControls,
    hudOpacity,
    setControlsVisible,
    setLyricsVisible,
  });
  playQueueTrackRef.current = playQueueTrack;






  // Handler de status (áudio global e vídeo local). Normaliza os dois formatos
  // e aplica a recuperação limitada em caso de HTTP 403.
  useEffect(() => {
    global.__playerControls = {
      togglePlayPause,
      next,
      previous,
      revealControls: showControls,
      touchControls: touchVisibleControls,
      isControlsVisible: () => controlsVisibleRef.current,
      // Consumido no BACK quando uma janela interna do Player está aberta.
      requestBack,
    };
    return () => {
      delete global.__playerControls;
    };
  }, [togglePlayPause, next, previous, showControls, touchVisibleControls, requestBack]);

  useEffect(() => {
    setupAudioMode();
    loadUserId();

    // Reanexar à reprodução global em andamento (continuidade ao voltar).
    const existingTrack = getCurrentTrack();
    const existingStatus = getPlaybackStatus();

    // O áudio global usa { position, duration, error }; o handler espera o
    // formato do expo-av. Normalizar aqui.
    const unsubscribe = onPlaybackStatusChange((status) => {
      if (pendingVideoLoadRef.current) return;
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

    if (initialTrack) {
      // Quando a navegação veio de uma playlist, preservar integralmente sua
      // ordem e reproduzir todas as faixas; não construir fila automática.
      const seedQueue = initialQueue.length ? initialQueue : [initialTrack];
      setQueue(seedQueue);
      setQueueIndex(0);
      queueRef.current = seedQueue;
      queueIndexRef.current = 0;
      const kickOff = async () => {
        const queueBuild = initialQueue.length ? Promise.resolve() : rebuildQueueAround(initialTrack, 1);
        await loadAndPlay(initialTrack);
        await queueBuild;
        scheduleQueuePrefetch();
      };
      kickOff();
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
      queueMetaRef.current.seedKey = trackIdentityKey(existingTrack) || existingTrack.uri || null;
      queueMetaRef.current.seedTrack = existingTrack;
      queueMetaRef.current.generation += 1;
      beginIdentification(existingTrack);
      restartControlsTimer();
    }

    return () => {
      unsubscribe();
      clearControlsTimer();
      loadGenerationRef.current += 1;
      pendingVideoLoadRef.current?.reject(Object.assign(new Error('Tela fechada.'), { code: 'SUPERSEDED' }));
      pendingVideoLoadRef.current = null;
      // Interrompe prefetch/identificação ainda em andamento ao sair do Player.
      cancelPrefetch();
      queueMetaRef.current.generation += 1;
      if (identifyCancelRef.current) {
        identifyCancelRef.current();
        identifyCancelRef.current = null;
      }
      identifyKeyRef.current = null;
      // Respostas de letras atrasadas não podem vazar para a próxima visita.
      lyricsReqIdRef.current += 1;
      lyricsVisibleRef.current = false;
      lyricsQuerySigRef.current = '';
      YtDlpBridge.cancelCurrentRequest();
      // IMPORTANTE: não descarregar o áudio global. A música deve continuar
      // tocando quando o usuário sai do Player. Só o vídeo (ligado à tela) é
      // liberado.
      if (videoFilePathRef.current) {
        cacheMaintenance.releaseInUse({ filePath: videoFilePathRef.current }).catch(() => {});
        videoFilePathRef.current = null;
      }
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





  // ---------------------------------------------------------------------------
  // Barra de progresso interativa (áudio e vídeo)
  // ---------------------------------------------------------------------------

  // Aplica um seek à mídia atualmente reproduzida.

  // ← → na barra focada ajustam a posição; OK (onPress) confirma o seek.


  // Toque em uma posição da barra: converte a coordenada X em tempo e aplica.

  const progressPercent = duration > 0 ? (position / duration) * 100 : 0;
  const previewMs = seekPreviewMs != null ? seekPreviewMs : null;
  const displayMs = previewMs != null ? previewMs : position;
  const displayPercent = duration > 0
    ? Math.min(100, Math.max(0, (displayMs / duration) * 100))
    : progressPercent;
  const scrollProps = {
    scrollRef: pageScrollRef,
    scrollOffsetRef: pageOffsetRef,
  };

  // A barra permanece na árvore (e focável) mesmo durante o carregamento;
  // só executa o seek quando a duração já é conhecida.
  const progressBar = (
    <View style={styles.progressContainer}>
      <Text style={styles.time}>{formatTime(displayMs)}</Text>
      <Focusable
        id="player-seek-bar"
        group="player"
        order={5}
        style={styles.seekFocusable}
        {...scrollProps}
        focusStyle={styles.seekFocusStyle}
        onPress={() => {
          // OK confirma a posição pré-visualizada com ← →.
          const target = seekPreviewRef.current != null ? seekPreviewRef.current : positionRef.current;
          if (duration > 0) commitSeek(target);
        }}
        onDirection={handleSeekDirection}
        onFocus={clearSeekPreview}
        onBlur={clearSeekPreview}
      >
        <TouchableOpacity
          focusable={false}
          style={styles.progressTouch}
          activeOpacity={0.9}
          disabled={!(duration > 0)}
          onPress={handleBarTouchSeek}
          onLayout={(event) => {
            seekBarWidthRef.current = event.nativeEvent.layout.width;
          }}
        >
          <View style={styles.progressBar}>
            <View style={[styles.progressFill, { width: `${displayPercent}%` }]} />
          </View>
        </TouchableOpacity>
      </Focusable>
      <Text style={styles.time}>{formatTime(duration)}</Text>
    </View>
  );

  // Botão "Adicionar à playlist" (substitui o antigo botão de mudo). Abre uma
  // janela 100% interna do LomaTunes, mantendo a música em reprodução.
  const addToPlaylistControl = (
    <Focusable
      id="player-add-playlist"
      group="player"
      order={5}
      {...scrollProps}
      onPress={openAddToPlaylist}
    >
      <TouchableOpacity
        focusable={false}
        onPress={openAddToPlaylist}
        style={styles.muteButton}
        accessibilityLabel="Adicionar à playlist"
      >
        <Text style={styles.muteButtonText}>＋</Text>
      </TouchableOpacity>
    </Focusable>
  );

  // Botão "LETRAS": abre o modo de letras sincronizadas sobre o Player (a
  // música continua tocando normalmente). Funciona por toque e D-pad/OK.
  const musicPreferencesControl = (
    <Focusable id="player-music-preferences" group="player" order={8} {...scrollProps} onPress={openMusicPreferences}>
      <TouchableOpacity focusable={false} style={styles.lyricsButton} onPress={openMusicPreferences}>
        <Text style={styles.lyricsButtonText}>VERSÕES / GOSTOS</Text>
      </TouchableOpacity>
    </Focusable>
  );
  const readiness = <PlaybackReadiness track={currentTrack} mediaType={mediaType} loading={isLoading} />;
  const preferencesModal = <MusicPreferencesModal visible={showMusicPreferences} track={currentTrack} playingAudioSource={getActiveAudioSource(currentTrack)} onClose={closeMusicPreferences} onChanged={preferencesChanged} />;


  // Lista de próximas músicas gerada automaticamente (parte do Player).
  const upcomingQueue = queue.slice(queueIndex + 1);
  const queueContent = upcomingQueue.length ? (
    <View style={styles.queueSection}>
      <View style={styles.queueHeader}>
        <Text style={styles.queueTitle}>Próximas músicas</Text>
        {queueMetaRef.current.seedTrack?.artist ? (
          <Text style={styles.queueSubtitle} numberOfLines={1}>
            relacionadas a {queueMetaRef.current.seedTrack.artist}
          </Text>
        ) : null}
      </View>
      {/* IMPORTANTE: passar (track, index) explicitamente. `map(renderQueueItem)`
          passava o ARRAY como terceiro argumento (scrollProps), então a fila de
          áudio ficava sem scrollRef e o foco não rolava a tela. */}
      {upcomingQueue.map((track, index) => renderQueueItem(track, queueIndex + 1 + index))}
    </View>
  ) : null;

  // Rolagem própria da fila dentro do HUD de vídeo: quando a tela é baixa, a
  // lista encolhe e rola internamente para os controles nunca ficarem fora da
  // área visível (o foco e a rolagem continuam sincronizados pelo FocusManager).
  const videoQueueScrollProps = {
    scrollRef: videoQueueRef,
    scrollOffsetRef: videoQueueOffsetRef,
  };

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

  // ---------------------------------------------------------------------------
  // Modo Letras — blocos reutilizados no layout de áudio e sobre o vídeo
  // ---------------------------------------------------------------------------

  // Letra exibida pertence à música ATUAL (evita flash de letra anterior).
  const lyricsKeyNow = trackKeyOf(currentTrack);
  const lyricsReadyForCurrent = !!(lyrics && lyricsKeyNow && lyrics.key === lyricsKeyNow);
  const lyricsStatusNow = lyricsReadyForCurrent
    ? lyrics.status
    : (lyricsKeyNow ? 'loading' : 'unavailable');
  const lyricsDataNow = lyricsReadyForCurrent ? lyrics.data : null;

  const lyricsScrollBlock = (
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
      onFocus={touchVisibleControls}
    >
      <LyricsView
        key={lyricsKeyNow || 'no-track'}
        ref={lyricsViewRef}
        data={lyricsDataNow}
        status={lyricsStatusNow}
        positionMs={position}
        style={styles.lyricsViewFill}
        onPressRetry={() => requestLyrics(currentTrack, { force: true })}
        displayPreferences={lyricsDisplay}
      />
    </Focusable>
  );

  const audioLyricsMode = lyricsVisible && !controlsVisible && mediaType !== 'video';
  const autoLyrics = <View style={[styles.autoLyrics, { height: isTVLayout ? Math.max(150, screenHeight * 0.75) : Math.max(140, screenHeight * 0.44) }]}>{lyricsScrollBlock}</View>;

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
      <View style={styles.videoContainer} onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}>
        <Video
          key={videoSource.loadGeneration}
          ref={videoRef}
          source={videoSource}
          style={StyleSheet.absoluteFillObject}
          shouldPlay={false}
          useNativeControls={false}
          resizeMode="contain"
          onLoad={status => {
            const pending = pendingVideoLoadRef.current;
            if (pending?.generation === videoSource.loadGeneration) pending.resolve(status);
          }}
          onError={message => {
            const pending = pendingVideoLoadRef.current;
            if (pending?.generation === videoSource.loadGeneration) pending.reject(Object.assign(new Error(String(message)), { code: 'PLAYER_LOAD_ERROR' }));
            else if (!pending && videoSource.loadGeneration === loadGenerationRef.current) statusHandlerRef.current({ isLoaded: false, error: String(message) });
          }}
          onPlaybackStatusUpdate={status => {
            const pending = pendingVideoLoadRef.current;
            if (pending?.generation === videoSource.loadGeneration) {
              if (status.error) pending.reject(Object.assign(new Error(String(status.error)), { code: 'PLAYER_LOAD_ERROR' }));
              else if (status.isLoaded) pending.resolve(status);
              return;
            }
            if (!pending && videoSource.loadGeneration === loadGenerationRef.current) statusHandlerRef.current(status);
          }}
        />
        {controlsVisible && (
            <Animated.View style={[styles.videoHud, { opacity: hudOpacity, maxHeight: videoHudMaxHeight }]}>
              {/* Área flexível (topo do painel): a fila rola/encolhe quando a
                  tela é baixa; os controles fixos abaixo nunca saem da tela. */}
              {(playbackErrorPanel || upcomingQueue.length > 0) && (
                <View style={styles.videoQueueArea}>
                  {playbackErrorPanel || (
                    <ScrollView
                      ref={videoQueueRef}
                      style={styles.videoQueueScroll}
                      contentContainerStyle={styles.videoQueueContent}
                      onScroll={event => onQueueScroll(event, videoQueueRef, videoQueueOffsetRef)}
                      scrollEventThrottle={16}
                      nestedScrollEnabled
                      keyboardShouldPersistTaps="handled"
                    >
                      <Text style={styles.queueTitleVideo}>Próximas músicas</Text>
                      {upcomingQueue.map((track, index) => renderQueueItem(track, queueIndex + 1 + index, videoQueueScrollProps))}
                    </ScrollView>
                  )}
                </View>
              )}
              {screenHeight >= 470 && (
                <View style={styles.videoTrackInfo}>
                  <Text style={styles.videoTitle} numberOfLines={1}>{currentTrack?.title || '—'}</Text>
                  <Text style={styles.videoArtist} numberOfLines={1}>{currentTrack?.artist || 'Desconhecido'}</Text>
                </View>
              )}
              {readiness}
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
                compact
                onInteraction={touchVisibleControls}
              />
              <View style={[styles.bottomControls, styles.bottomControlsVideo]}>
                {addToPlaylistControl}
                {musicPreferencesControl}
              </View>
            </Animated.View>
        )}
        {preferencesModal}
        <AddToPlaylistModal
          visible={showAddToPlaylist}
          track={currentTrack}
          onClose={closeAddToPlaylist}
        />
      </View>
    );
  }

  return (
    <View style={styles.container} onTouchEnd={() => { if (!controlsVisibleRef.current) showControls(); }}>
      {currentTrack && (
        <View pointerEvents="none" style={StyleSheet.absoluteFillObject}>
          <TrackArtwork uri={currentTrack.artworkUrl} videoId={currentTrack.videoId || currentTrack.id}
            highResolution blurRadius={24} resizeMode="cover" placeholderText="" />
          <View style={[StyleSheet.absoluteFillObject, styles.lyricsBackdropTint]} />
        </View>
      )}
      {(
      <ScrollView
        ref={pageScrollRef}
        contentContainerStyle={[styles.content, isTVLayout && styles.contentTV, audioLyricsMode && isTVLayout && styles.lyricsContentTV]}
        onScroll={event => onQueueScroll(event, pageScrollRef, pageOffsetRef)}
        scrollEventThrottle={16}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.audioLayout, isTVLayout && styles.audioLayoutTV, audioLyricsMode && isTVLayout && styles.lyricsLayoutTV]}>
          <View style={audioLyricsMode && isTVLayout ? styles.lyricsArtworkColumn : undefined}>
          <View style={[styles.artworkContainer, artworkBounds, audioLyricsMode && isTVLayout && styles.lyricsArtwork]}>
            {/* Capa sempre ocupa o espaço reservado (stretch), com fallback de
                URLs e placeholder se nada carregar. */}
            <TrackArtwork
              uri={currentTrack?.artworkUrl}
              videoId={currentTrack?.videoId || currentTrack?.id}
              highResolution
              style={styles.artwork}
              resizeMode="contain"
              onAspectRatio={setArtworkRatio}
              placeholderText="♪"
            />
          </View>
          {audioLyricsMode && isTVLayout && (
            <View style={[styles.trackInfo, styles.trackInfoTV, { width: artworkDisplayWidth }]}>
              <Text style={[styles.title, styles.lyricsTrackTitle]} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
              <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
            </View>
          )}
          </View>

          <View style={[styles.audioPanel, isTVLayout && styles.audioPanelTV, audioLyricsMode && isTVLayout && styles.lyricsPanelTV]}>
            {!(audioLyricsMode && isTVLayout) && <View style={[styles.trackInfo, isTVLayout && styles.trackInfoTV]}>
              <Text style={styles.title} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
              <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
            </View>}

            {lyricsVisible && !controlsVisible && autoLyrics}
            {controlsVisible && (
              <Animated.View style={{ opacity: hudOpacity }}>
                {isLoading && mediaType === 'video' && (
                  <Text style={styles.preparingText}>Preparando URL do clipe…</Text>
                )}
                {isLoading && mediaType === 'audio' && (
                  <Text style={styles.preparingText}>Preparando URL do áudio…</Text>
                )}
                {readiness}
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
                <View style={styles.bottomControls}>
                  {addToPlaylistControl}
                    {musicPreferencesControl}
                </View>
                {queueContent}
                {playbackErrorPanel}
              </Animated.View>
            )}
          </View>
        </View>
      </ScrollView>
      )}
      {preferencesModal}
      <AddToPlaylistModal
        visible={showAddToPlaylist}
        track={currentTrack}
        onClose={closeAddToPlaylist}
      />
    </View>
  );
}

