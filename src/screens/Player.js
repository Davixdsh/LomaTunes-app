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

import PlaybackReadiness from '../components/PlaybackReadiness';
import MusicPreferencesModal from '../components/MusicPreferencesModal';
import { alignedPlaybackPosition } from '../utils/playbackAlignment';
import { createPlaybackSource } from '../utils/streamMetadata';
import { createVideoLoadGate } from '../utils/videoLoadGate';
import { getSongPreferences, getPlayerPreferences, sourcePairKey, personalizeQueue, onMusicPreferencesChange } from '../services/musicPreferencesService';
import PlayerControls from '../components/PlayerControls';
import Focusable from '../components/Focusable';
import TrackArtwork from '../components/TrackArtwork';
import AddToPlaylistModal from '../components/AddToPlaylistModal';
import LyricsView from '../components/LyricsView';
import LyricsPickerModal from '../components/LyricsPickerModal';
import FocusManager from '../native/FocusManager';
import {
  parseArtistFromTrack,
  enrichTrack,
  sameTrack,
  startTrackIdentification,
} from '../services/artistService';
import { identify as identifyTrackCentral } from '../services/trackIdentificationService';
import {
  buildAutomaticQueue as buildRelatedQueue,
  extendAutomaticQueue as extendRelatedQueue,
  appendUniqueToQueue,
  trackIdentityKey,
} from '../services/recommendationService';
import {
  schedulePrefetch,
  cancelPrefetch,
  getPrefetchStates,
  getPrefetchedStream,
  setPrefetchDataSaver,
} from '../services/prefetchService';
import { fetchLyricsForTrack } from '../services/lyricsService';
import * as cacheMaintenance from '../services/cacheMaintenanceService';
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
  getActiveMediaFilePath,
  getActiveAudioSource,
  getCurrentStreamDiagnostics,
  invalidateStreamCache,
  invalidateActiveStream,
  getStreamUrl,
  getLastMediaTypePreference,
  saveMediaTypePreference,
} from '../services/mediaService';
import { searchTracks } from '../services/searchService';
import { resolveVideoSource, resolveAudioSource, getCachedAudioSource, getCachedVideoSource } from '../services/audioSourceService';
import { logEvent, elapsedSince, monotonicNowMs, redactUrl } from '../services/diagnosticsService';
import * as YtDlpBridge from '../native/YtDlpBridge';
import {
  createStreamDiagnostic,
  formatStreamDebug,
  getHttpStatus,
  withRetryContext,
} from '../utils/errors';

const HUD_TIMEOUT_MS = 3500;
const QUEUE_EXTEND_THRESHOLD = 4;
const INITIAL_QUEUE_LIMIT = 3;
// Passo mínimo e granularidade da barra de progresso ao usar o D-pad.
const SEEK_MIN_STEP_MS = 5000;

function isForbiddenPlayerError(error) {
  return getHttpStatus(error) === 403 || /403|Forbidden|InvalidResponseCode/i.test(String(error?.message || error || ''));
}

/** Chave estável de uma faixa (vídeo/URI) usada pelas letras. */
function trackKeyOf(track) {
  if (!track) return null;
  return trackIdentityKey(track) || track.uri || (track.title ? `t:${String(track.title)}` : null);
}

export default function PlayerScreen({ route, navigation }) {
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const isTVLayout = screenWidth >= 800 && screenWidth > screenHeight;
  const artworkSize = isTVLayout
    ? Math.min(520, Math.max(220, screenHeight * 0.68), screenWidth * 0.38)
    : Math.min(520, Math.max(160, screenWidth - 80), Math.max(160, screenHeight * 0.62));
  // Altura máxima do painel de controles sobre o vídeo: ancorado embaixo, o
  // painel nunca ultrapassa a área visível (a fila rola/encolhe antes de os
  // controles saírem da tela).
  const videoHudMaxHeight = Math.max(240, screenHeight - 56);

  const initialTrack = route.params?.track || null;
  const searchQuery = route.params?.searchQuery || null;

  const [videoSource, setVideoSource] = useState(null);
  const videoRef = useRef(null);
  const videoRefreshLoggedRef = useRef(null);
  // URL de mídia usada no modo VÍDEO (pode diferir do track.uri); invalida no 403.
  const videoStreamMediaUrlRef = useRef(null);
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
  const [showAddToPlaylist, setShowAddToPlaylist] = useState(false);
  const [showMusicPreferences, setShowMusicPreferences] = useState(false);
  const [dataSaver, setDataSaver] = useState(false);
  // Letras sincronizadas (LRCLIB): { status, key, data }.
  const [lyrics, setLyrics] = useState(null);
  const [lyricsVisible, setLyricsVisible] = useState(false);
  const [lyricsPickerVisible, setLyricsPickerVisible] = useState(false);
  const [lyricsDisplay, setLyricsDisplay] = useState({ fontScale: 1, contrast: 'normal' });
  // Pré-visualização de seek (posição escolhida com ← → antes do OK).
  const [seekPreviewMs, setSeekPreviewMs] = useState(null);

  const mediaTypeRef = useRef('audio');
  const seekPreviewRef = useRef(null);
  const seekBarWidthRef = useRef(0);
  // IDs já reproduzidos nesta sessão do Player (para nunca re-recomendar).
  const playedKeysRef = useRef(new Set());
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
  const showAddToPlaylistRef = useRef(false);
  const showMusicPreferencesRef = useRef(false);
  const pendingVideoLoadRef = useRef(null);
  const lyricsVisibleRef = useRef(false);
  const lyricsPickerVisibleRef = useRef(false);
  // Identificador da requisição de letras: respostas atrasadas de uma música
  // anterior nunca substituem a letra da música atual.
  const lyricsReqIdRef = useRef(0);
  const lyricsQuerySigRef = useRef('');
  const lyricsViewRef = useRef(null);
  // Rolagem da fila dentro do HUD de vídeo (a área pode encolher/rolar para os
  // controles nunca saírem da área visível).
  const videoQueueRef = useRef(null);
  const videoQueueOffsetRef = useRef(0);
  // Caminho do arquivo de vídeo em reprodução (protegido da limpeza de cache).
  const videoFilePathRef = useRef(null);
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
  const queueMetaRef = useRef({
    seedKey: null,
    seedTrack: null,
    usedVariants: [],
    generation: 0,
  });
  const queueExtendingRef = useRef(false);
  const queueBuildingRef = useRef(false);
  const queueExtendPromiseRef = useRef(null);
  const queueExtendAttemptedRef = useRef(-1);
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
    if (!currentTrackRef.current || !isPlayingRef.current || showMusicPreferencesRef.current) return;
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

  // ---------------------------------------------------------------------------
  // Janela "Adicionar à playlist" (substitui o botão de mudo)
  // ---------------------------------------------------------------------------

  const closeAddToPlaylist = useCallback(() => {
    showAddToPlaylistRef.current = false;
    setShowAddToPlaylist(false);
    // Garante que os controles apareçam para receber o foco de volta.
    showControls();
  }, [showControls]);

  const openAddToPlaylist = useCallback(() => {
    touchVisibleControls();
    showAddToPlaylistRef.current = true;
    setShowAddToPlaylist(true);
  }, [touchVisibleControls]);

  const closeMusicPreferences = useCallback(() => {
    showMusicPreferencesRef.current = false;
    setShowMusicPreferences(false);
    showControls();
  }, [showControls]);
  const openMusicPreferences = useCallback(() => {
    clearControlsTimer();
    showMusicPreferencesRef.current = true;
    setShowMusicPreferences(true);
  }, [clearControlsTimer]);

  // Oculta imediatamente os controles (sem animação): usado ao entrar no modo
  // Letras para liberar espaço e liberar o foco para os elementos da letra.
  const forceHideControls = useCallback(() => {
    clearControlsTimer();
    controlsVisibleRef.current = false;
    hudOpacity.stopAnimation();
    hudOpacity.setValue(0);
    setControlsVisible(false);
  }, [clearControlsTimer, hudOpacity]);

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

  const openLyrics = useCallback(() => {
    if (lyricsVisibleRef.current || !currentTrackRef.current) return;
    touchVisibleControls();
    lyricsVisibleRef.current = true;
    setLyricsVisible(true);
    forceHideControls();
    // Garante que a letra da música atual esteja em andamento/en cache.
    const current = currentTrackRef.current;
    if (current) requestLyrics(current, { force: true });
  }, [touchVisibleControls, forceHideControls, requestLyrics]);

  const closeLyrics = useCallback(() => {
    if (!lyricsVisibleRef.current) return;
    lyricsVisibleRef.current = false;
    setLyricsVisible(false);
    // Os controles voltam com o foco restaurado (play/pause).
    showControls();
  }, [showControls]);
  const closeLyricsPicker = useCallback(() => { lyricsPickerVisibleRef.current = false; setLyricsPickerVisible(false); }, []);

  // Ao trocar de música — ou quando a identificação (MusicBrainz/parse)
  // atualiza o artista/título — (re)busca a letra em segundo plano. Nunca
  // bloqueia o início da reprodução.
  useEffect(() => {
    if (currentTrack) requestLyrics(currentTrack);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack, requestLyrics]);

  // Consumido pelo RemoteControlProvider no BACK: fecha apenas a janela/modo
  // interno do Player (playlist → letras) sem sair da tela.
  const requestBack = useCallback(() => {
    if (lyricsPickerVisibleRef.current) { closeLyricsPicker(); return true; }
    if (showMusicPreferencesRef.current) { closeMusicPreferences(); return true; }
    if (showAddToPlaylistRef.current) {
      closeAddToPlaylist();
      return true;
    }
    if (lyricsVisibleRef.current) {
      closeLyrics();
      return true;
    }
    return false;
  }, [closeAddToPlaylist, closeLyrics, closeMusicPreferences, closeLyricsPicker]);

  // ---------------------------------------------------------------------------
  // Identificação automática do artista (sem bloquear a reprodução)
  // ---------------------------------------------------------------------------

  const applyIdentifiedTrack = useCallback((identifiedTrack) => {
    if (!identifiedTrack || !identifiedTrack.uri) return;
    setCurrentTrack((prev) => {
      if (!prev || !sameTrack(prev, identifiedTrack)) return prev;
      return { ...prev, ...identifiedTrack };
    });
    setQueue((prev) =>
      prev.map((item) =>
        sameTrack(item, identifiedTrack) ? { ...item, ...identifiedTrack } : item
      )
    );
  }, []);

  const beginIdentification = useCallback((track) => {
    if (!track || (!track.uri && !track.title)) return;
    const key = trackIdentityKey(track) || track.uri || String(track.title);
    if (identifyKeyRef.current === key) return;
    identifyKeyRef.current = key;
    if (identifyCancelRef.current) {
      identifyCancelRef.current();
      identifyCancelRef.current = null;
    }
    identifyCancelRef.current = startTrackIdentification(track, applyIdentifiedTrack);
  }, [applyIdentifiedTrack]);

  // ---------------------------------------------------------------------------
  // Fila automática + pré-carregamento das próximas mídias
  // ---------------------------------------------------------------------------

  // IDs reproduzidos nesta sessão que não estão mais na fila atual (foram
  // descartados em uma reconstrução) não podem voltar como recomendação.
  const computeBlockedKeys = useCallback(() => {
    const queueKeys = new Set(
      queueRef.current.map((track) => trackIdentityKey(track)).filter(Boolean)
    );
    return Array.from(playedKeysRef.current).filter((key) => !queueKeys.has(key));
  }, []);

  // Marca uma faixa como reproduzida nesta sessão do Player (Set idempotente).
  const markTrackPlayed = useCallback((track) => {
    const key = trackIdentityKey(track);
    if (key) playedKeysRef.current.add(key);
  }, []);

  // Recalcula a fila para uma faixa selecionada (mantém o histórico 0..prefix).
  const rebuildQueueAround = useCallback(async (seedTrack, prefixLength = 1) => {
    if (!seedTrack) return;
    // A fila usa busca remota, portanto pode ser montada enquanto o áudio abre.
    const seedKey = trackIdentityKey(seedTrack) || seedTrack.uri || String(seedTrack.id || seedTrack.title || '');
    const meta = queueMetaRef.current;

    // Mesmo artista com fila saudável já construída: não reconstruir do zero.
    if (meta.seedKey && meta.seedKey === seedKey &&
        queueRef.current.length - (prefixLength || 0) >= 3) {
      return;
    }

    const generation = ++meta.generation;
    meta.seedKey = seedKey;
    meta.seedTrack = seedTrack;
    meta.usedVariants = [];

    // Músicas já tocadas (que saíram da fila) não voltam; a faixa escolhida
    // pelo usuário é a exceção e continua permitida como nova semente.
    const queue = queueRef.current;
    const keptKeys = new Set(
      (prefixLength > 0 && prefixLength <= queue.length
        ? queue.slice(0, prefixLength)
        : []
      ).map((track) => trackIdentityKey(track)).filter(Boolean)
    );
    const blockedKeys = computeBlockedKeys().filter(
      (key) => !keptKeys.has(key) && key !== seedKey
    );

    queueBuildingRef.current = true;
    const build = await buildRelatedQueue(seedTrack, {
      userId: userIdRef.current,
      maxResults: INITIAL_QUEUE_LIMIT,
      usedVariants: [],
      blockedKeys,
    }).catch(error => { logEvent('PREFETCH', 'Construção da fila falhou', { level: 'error', detail: { error: error.message } }); return { tracks: [], usedVariants: [] }; });

    // Somente a geração atual pode liberar a construção da fila.
    if (queueMetaRef.current.generation !== generation) return;
    queueBuildingRef.current = false;
    meta.usedVariants = Array.isArray(build.usedVariants) ? build.usedVariants : [];
    meta.seedTrack = seedTrack;

    const nextQueue = appendUniqueToQueue(queueRef.current, build.tracks || []);
    if (nextQueue.length !== queue.length || nextQueue !== queue) {
      queueRef.current = nextQueue;
      setQueue(nextQueue);
    }
  }, [computeBlockedKeys]);

  // Gera novas músicas em segundo plano ao chegar perto do fim da fila.
  // Retorna a quantidade de músicas adicionadas; com force=true ignora os
  // limites de região para o Player nunca ficar parado no fim da fila.
  const maybeExtendQueue = useCallback((options = {}) => {
    const force = options && options.force === true;
    if (force) queueExtendAttemptedRef.current = -1;

    const queueList = queueRef.current;
    const index = queueIndexRef.current;
    if (!queueList.length || queueBuildingRef.current) return Promise.resolve(0);

    if (!force) {
      // Não disputar o módulo nativo com o download/preparação da faixa atual.
      if (isLoadingRef.current) return Promise.resolve(0);
      if (queueList.length - index >= QUEUE_EXTEND_THRESHOLD) {
        queueExtendAttemptedRef.current = -1;
        return Promise.resolve(0);
      }
      // Não repetir a extensão na mesma região se nada novo foi encontrado.
      if (queueExtendAttemptedRef.current >= index) return Promise.resolve(0);
    }

    // Já existe uma extensão em andamento: forçar aguarda a atual terminar.
    if (queueExtendingRef.current) {
      return force && queueExtendPromiseRef.current
        ? queueExtendPromiseRef.current
        : Promise.resolve(0);
    }
    queueExtendAttemptedRef.current = index;

    const meta = queueMetaRef.current;
    const seed = meta.seedTrack || queueList[index] || queueList[0];
    if (!seed) return Promise.resolve(0);
    const generation = meta.generation;
    queueExtendingRef.current = true;

    const run = (async () => {
      try {
        const extension = await extendRelatedQueue(seed, {
          userId: userIdRef.current,
          existingTracks: queueList,
          usedVariants: meta.usedVariants,
          maxResults: Math.max(1, 3 - (queueList.length - index - 1)),
          blockedKeys: computeBlockedKeys(),
        }).catch(error => { logEvent('PREFETCH', 'Extensão da fila falhou', { level: 'error', detail: { error: error.message } }); return { tracks: [], usedVariants: meta.usedVariants }; });
        if (queueMetaRef.current.generation !== generation) return 0;
        meta.usedVariants = Array.isArray(extension.usedVariants)
          ? extension.usedVariants
          : meta.usedVariants;
        if (!extension.tracks?.length) return 0;
        const nextQueue = appendUniqueToQueue(queueRef.current, extension.tracks);
        const added = nextQueue.length - queueRef.current.length;
        if (added > 0) {
          queueRef.current = nextQueue;
          setQueue(nextQueue);
        }
        return added;
      } finally {
        queueExtendingRef.current = false;
        queueExtendPromiseRef.current = null;
      }
    })();
    queueExtendPromiseRef.current = run;
    return run;
  }, [computeBlockedKeys]);

  const scheduleQueuePrefetch = useCallback(() => {
    // A faixa atual toca primeiro; só pré-carrega quando o módulo nativo está
    // livre (nenhum download/preparação da música atual em andamento).
    if (isLoadingRef.current) return;
    schedulePrefetch({
      queue: queueRef.current,
      currentIndex: queueIndexRef.current,
      mediaType: mediaTypeRef.current || 'audio',
    });
  }, []);

  // Verifica/limpa o cache em segundo plano, protegendo a janela atual da fila
  // (faixa atual + próximas 3 + anteriores), os arquivos em preparação/baixando
  // e os arquivos em uso pelo player. Nunca interrompe a reprodução.
  const runCacheMaintenance = useCallback(() => {
    const states = getPrefetchStates() || {};
    const readyKeys = [];
    const downloadingKeys = [];
    Object.keys(states).forEach((key) => {
      const state = states[key];
      if (!state || !state.key) return;
      if (state.status === 'ready') readyKeys.push(state.key);
      else if (state.status === 'downloading') downloadingKeys.push(state.key);
    });
    const inUsePaths = [];
    if (videoFilePathRef.current) inUsePaths.push(videoFilePathRef.current);
    const audioPath = getActiveMediaFilePath();
    if (audioPath) inUsePaths.push(audioPath);
    cacheMaintenance.runCacheCleanup({
      windowTracks: queueRef.current,
      windowIndex: queueIndexRef.current,
      readyKeys,
      downloadingKeys,
      inUsePaths,
    }).catch(() => {});
  }, []);

  // Limpeza periódica leve enquanto o Player está aberto (o app em uso baixa
  // mídia apenas a partir daqui). Nunca interrompe a reprodução.
  useEffect(() => {
    const interval = setInterval(() => runCacheMaintenance(), 10 * 60 * 1000);
    return () => clearInterval(interval);
  }, [runCacheMaintenance]);

  // Toda mudança de fila/posição/tipo — e também quando a faixa atual termina
  // de carregar (isLoading false) — recalcula a janela de pré-carga (3
  // próximas), estende a fila quando necessário e verifica o cache em segundo
  // plano, sempre sem bloquear nada.
  useEffect(() => {
    scheduleQueuePrefetch();
    if (!isLoading) runCacheMaintenance();
    // Evita concorrer com a reconstrução inicial (fila ainda é só a semente).
    const canExtend = queueRef.current.length > 0;
    if (canExtend && queueMetaRef.current.seedKey) maybeExtendQueue().catch(error =>
      logEvent('PREFETCH', 'Extensão da fila falhou', { level: 'error', detail: { error: error.message } }));
  }, [queueIndex, queue, mediaType, isLoading, scheduleQueuePrefetch, maybeExtendQueue, runCacheMaintenance]);

  useEffect(() => {
    if (isLoading || queue.length - queueIndex >= 4) return undefined;
    const timer = setTimeout(() => {
      maybeExtendQueue({ force: true }).catch(error => logEvent('PREFETCH', 'Nova tentativa de fila falhou', { level: 'warn', detail: { error: error.message } }));
    }, 8000);
    return () => clearTimeout(timer);
  }, [isLoading, queue.length, queueIndex, maybeExtendQueue]);

  useEffect(() => onMusicPreferencesChange(event => {
    if (event.displayChanged) getPlayerPreferences({ cloud: false }).then(settings => setLyricsDisplay(settings.lyricsDisplay)).catch(error => logEvent('LYRICS', 'Aparência indisponível', { level: 'warn', detail: { error: error.message } }));
    if (event.lyricsChanged && currentTrackRef.current) requestLyrics(currentTrackRef.current, { force: true });
    if (event.settingsChanged) {
      getPlayerPreferences({ cloud: false }).then(settings => {
        setDataSaver(settings.dataSaver); setPrefetchDataSaver(settings.dataSaver); scheduleQueuePrefetch();
      }).catch(error => logEvent('UI', 'Preferência de dados indisponível', { level: 'warn', detail: { error: error.message } }));
    }
  }), [scheduleQueuePrefetch, requestLyrics]);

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
    const preferences = await getPlayerPreferences();
    setDataSaver(preferences.dataSaver);
    setPrefetchDataSaver(preferences.dataSaver);
    setLyricsDisplay(preferences.lyricsDisplay || { fontScale: 1, contrast: 'normal' });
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
    // Marco do tempo total até começar a tocar (diagnóstico [TOTAL]).
    const loadStartedAtMono = monotonicNowMs();
    if (!isRetry) hasRetriedRef.current = false;

    // Identificação central: UMA consulta define artista + título para
    // áudio, vídeo e letras. O parse local dá o palpite imediato para a UI;
    // MusicBrainz confirma em background e atualiza cache.
    if (track && !track.verified) {
      const enrichedTrack = enrichTrack(track, parseArtistFromTrack(track));
      if (enrichedTrack?.uri) track = enrichedTrack;
    }
    // Dispara identificação central (MusicBrainz) em background.
    // O resultado é compartilhado entre audioSource, lyrics e prefetch.
    identifyTrackCentral(track).catch(() => {});

    // Prioridade absoluta da mídia atual: interromper a janela de pré-carga
    // em segundo plano ANTES de iniciar este carregamento. O módulo nativo
    // executa UMA requisição yt-dlp por vez (uma nova substitui/cancela a
    // anterior); se o prefetch continuasse disparando tarefas, a próxima
    // tarefa da janela cancelaria este carregamento no meio do download.
    cancelPrefetch();
    if (isLoadingRef.current) {
      await YtDlpBridge.cancelCurrentRequest();
      isLoadingRef.current = false;
    }
    const generation = ++loadGenerationRef.current;
    pendingVideoLoadRef.current?.reject(Object.assign(new Error('Carregamento substituído por outra faixa.'), { code: 'SUPERSEDED' }));
    pendingVideoLoadRef.current = null;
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
      console.log(`[PLAYER] carregar modo=${requestedMediaType} id=${track?.id || track?.videoId || ''} retry=${retryAttempt}`);

      // Limpar qualquer vídeo anterior (o vídeo é ligado à tela). O arquivo
      // deixa de estar em reprodução e perde a proteção contra a limpeza.
      if (videoFilePathRef.current) {
        cacheMaintenance.releaseInUse({ filePath: videoFilePathRef.current }).catch(() => {});
        videoFilePathRef.current = null;
      }
      if (videoRef.current) {
        await videoRef.current.unloadAsync();
        videoRef.current = null;
        setVideoSource(null);
      }

      if (requestedMediaType === 'video') {
        // Vídeo requer a tela; mantém o áudio até confirmar o carregamento. O yt-dlp local
        // extrai apenas a URL direta do MP4 progressivo (720p–2K) e o
        // ExoPlayer reproduz por STREAMING — sem baixar/mergear arquivo.
        console.log(`[MODE SWITCH] Preparing video...`);
        console.log(`[MODE SWITCH] URL: ${redactUrl(track.uri)}`);
        const videoStartedMono = monotonicNowMs();
        const previousAudioPosition = getCurrentTrack()?.uri === track?.uri ? getPlaybackStatus().position || 0 : null;

        // VÍDEO: resolve o CLIPE OFICIAL no YouTube normal. Nunca reutiliza o
        // resultado do YouTube Music (canal Topic = vídeo estático do áudio).
        let videoResolution = null;
        try {
          videoResolution = await resolveVideoSource(track);
        } catch (error) {
          logEvent('IDENTIFICATION', 'Resolução de clipe falhou', { level: 'warn', detail: { error: error.message } });
          throw error;
        }
        if (!videoResolution?.uri || (videoResolution.fallback && (/topic/i.test(videoResolution.channel || track.channel || track.artist || '') || /official\s*audio|audio\s*oficial|lyrics?|letra|visualizer|art\s*track/i.test(track.title || '')))) {
          const error = new Error('Nenhum videoclipe foi encontrado para esta música. O áudio pode continuar tocando.');
          error.diagnostic = createStreamDiagnostic({ code: 'STREAM_VIDEO_NOT_FOUND', message: error.message }, { stage: 'IDENTIFICATION', source: 'SEARCH', mediaType: 'video' });
          throw error;
        }
        const videoUri = videoResolution?.uri || track.uri;
        // Prefer HD up to 1440p. Muxed HLS or lower progressive resolution
        // can keep the clip playable when an HD progressive file is absent.
        const prefetchedVideo = opts.cacheInvalidated === true ? null : getPrefetchedStream(track, 'video');
        let videoStream = prefetchedVideo?.url
          ? {
            success: true,
            url: prefetchedVideo.url,
            headers: prefetchedVideo.headers,
            fromCache: true,
            prefetched: true,
            ext: prefetchedVideo.ext,
            protocol: prefetchedVideo.protocol,
            playback_ext: prefetchedVideo.playback_ext,
            mimeType: prefetchedVideo.mimeType,
            obtainedAt: prefetchedVideo.obtainedAt,
            format: { ext: prefetchedVideo.ext },
          }
          : await getStreamUrl(videoUri, 'video', {
            quality: '1440p',
            trackMeta: track,
            bypassCache: opts.cacheInvalidated === true,
          });
        if (!videoStream?.success && videoStream?.code !== 'CANCELLED') {
          // Renovação ÚNICA da URL (expiração/403): nunca baixar o vídeo inteiro.
          console.log(`[MODE SWITCH] Video URL failed (${videoStream?.code || 'UNKNOWN'}) — renewing once`);
          videoStream = await getStreamUrl(videoUri, 'video', {
            quality: '1440p',
            trackMeta: track,
            bypassCache: true,
          });
        }
        console.log(`[URL] type=video ms=${elapsedSince(videoStartedMono)} success=${videoStream?.success === true}`);
        logEvent('PLAYER', `URL de vídeo ${videoStream?.success ? 'recebida; aguardando player' : 'falhou'}`, {
          level: videoStream?.success ? 'info' : 'error',
          durationMs: elapsedSince(videoStartedMono),
          detail: {
            videoId: videoResolution?.videoId || null,
            fonte: videoResolution?.kind || 'original',
            fallback: videoResolution?.fallback === true,
            prefetch: videoStream?.prefetched === true,
          },
        });
        if (!videoStream?.success || !videoStream.url) {
          console.log(`[MODE SWITCH] Video preparation failed: ${videoStream?.code || 'UNKNOWN'}`);
          console.log(`[MODE SWITCH] Error: ${videoStream?.error}`);
          const videoError = new Error(videoStream?.error || 'Falha ao preparar o vídeo.');
          videoError.code = videoStream?.code;
          videoError.diagnostic = videoStream?.diagnostic;
          throw videoError;
        }
        if (generation !== loadGenerationRef.current) return;
        videoStreamMediaUrlRef.current = videoUri;
        const videoPayload = createPlaybackSource(videoStream, 'video');
        if (videoStream.refreshOperationId) videoPayload.refreshOperationId = videoStream.refreshOperationId;
        const gate = createVideoLoadGate();
        gate.generation = generation;
        pendingVideoLoadRef.current = gate;
        setMediaType('video');
        setVideoSource({ ...videoPayload, loadGeneration: generation });
        try { await gate.promise; }
        finally { if (pendingVideoLoadRef.current === gate) pendingVideoLoadRef.current = null; }
        if (generation !== loadGenerationRef.current) return;
        const pendingSeek = modeSwitchSeekRef.current;
        modeSwitchSeekRef.current = null;
        const advancedMs = pendingSeek?.shouldPlay && previousAudioPosition !== null ? Math.max(0, (getPlaybackStatus().position || 0) - previousAudioPosition) : 0;
        // Preserve the old audio until the native video player is loaded.
        await stopAudio();
        mediaTypeRef.current = 'video';
        await videoRef.current.setStatusAsync({ shouldPlay: pendingSeek ? pendingSeek.shouldPlay : true, positionMillis: (pendingSeek?.positionMs || 0) + advancedMs });
        logEvent('PLAYER', videoResolution.fallback ? 'Vídeo original carregado; clipe oficial não confirmado' : 'Videoclipe carregado e aplicado ao player', { level: 'success', durationMs: elapsedSince(videoStartedMono), detail: { stage: 'used', sourceType: videoPayload.overrideFileExtensionAndroid } });
      } else {
        // Áudio usa a instância global e continua ao sair do Player.
        console.log(`[MODE SWITCH] Preparing audio...`);
        console.log(`[MODE SWITCH] URL: ${redactUrl(track.uri)}`);
        const result = await playAudio(track, null, isRetry ? 'initial-retry' : 'initial', {
          retryAttempt,
          attempts: opts.attempts,
          cacheInvalidated: opts.cacheInvalidated,
        });
        console.log(`[MODE SWITCH] Audio result: success=${result?.success}, source=${result?.source}`);
        if (!result.success) {
          console.log(`[MODE SWITCH] Audio preparation failed: ${result.code || 'UNKNOWN'}`);
          console.log(`[MODE SWITCH] Error: ${result.error}`);
          const playbackError = new Error(result.error || 'Falha ao reproduzir áudio.');
          playbackError.code = result.code;
          playbackError.diagnostic = result.diagnostic;
          throw playbackError;
        }
        if (generation !== loadGenerationRef.current) return;
        setVideoSource(null);

        // Sincronização de posição: aplicar seek imediatamente após o áudio
        // estar pronto (áudio é síncrono aqui — createAsync retorna quando
        // o som está carregado).
        const pendingSeek = modeSwitchSeekRef.current;
        if (pendingSeek) {
          modeSwitchSeekRef.current = null;
          const seekMs = pendingSeek.positionMs;
          console.log(`[MODE SWITCH] Audio ready`);
          console.log(`[MODE SWITCH] Seeking audio to ${(seekMs / 1000).toFixed(1)}s`);
          await seekTo(seekMs).catch(() => {});
          if (!pendingSeek.shouldPlay) {
            await pauseAudio().catch(() => {});
            console.log(`[MODE SWITCH] Audio paused at ${(seekMs / 1000).toFixed(1)}s (was paused before switch)`);
          } else {
            console.log(`[MODE SWITCH] Playback resumed`);
          }
        }
      }

      setCurrentTrack(track);
      // NOTA: setMediaType é chamado por handleMediaTypeChange após o
      // sucesso do loadAndPlay. Aqui só atualizamos o ref para uso interno.
      mediaTypeRef.current = requestedMediaType;
      setMediaType(requestedMediaType);
      // Para vídeo, o seek é aplicado no onPlaybackStatusUpdate quando
      // o vídeo carregar (async). Para áudio, já foi aplicado acima.
      const pendingSeekMode = modeSwitchSeekRef.current;
      if (requestedMediaType !== 'audio' && pendingSeekMode) {
        // Vídeo: o seek será aplicado pelo statusHandler quando isLoaded.
        console.log(`[MODE SWITCH] Video loading — seek will apply on load`);
      }
      // Preservar estado de reprodução: se era pausado e há seek pendente,
      // respeitar a preferência do usuário. O statusHandlerRef corrigirá
      // o estado assim que a mídia real reportar seu status.
      const shouldPlay = pendingSeekMode ? pendingSeekMode.shouldPlay : true;
      setIsPlaying(shouldPlay);
      isPlayingRef.current = shouldPlay;
      restartControlsTimer();
      // Faixa nova: zera a pré-visualização da barra de progresso.
      seekPreviewRef.current = null;
      setSeekPreviewMs(null);
      // Registra a faixa como já reproduzida nesta sessão (regra anti-repetição).
      markTrackPlayed(track);

      // Nova consulta de confirmação do artista em segundo plano — a reprodução
      // já começou e não espera por ela.
      beginIdentification(track);
      console.log(`[PLAYER] pronto modo=${requestedMediaType} id=${track?.id || track?.videoId || ''}`);
      console.log(`[TOTAL] type=${requestedMediaType} ms=${elapsedSince(loadStartedAtMono)}`);
      logEvent('PLAYER', `Pronto para tocar: ${track?.title || ''}`, {
        level: 'success',
        durationMs: elapsedSince(loadStartedAtMono),
        detail: { mediaType: requestedMediaType, retryAttempt },
      });

      if (userIdRef.current) reportPlay(userIdRef.current, track);
      return { success: true, mediaType: requestedMediaType };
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
        invalidateStreamCache(track.uri, requestedMediaType);
        // A URL realmente tocada pode ser outra (ex.: áudio Topic) — invalidar
        // também ela para que a reextração não devolva a URL expirada.
        if (requestedMediaType === 'audio') invalidateActiveStream('audio');
        else if (videoStreamMediaUrlRef.current) invalidateStreamCache(videoStreamMediaUrlRef.current, 'video');
        return await loadAndPlay(track, requestedMediaType, {
          retry: true,
          retryAttempt: 2,
          attempts,
          cacheInvalidated: true,
        });
      }

      // FALLBACK: Se a troca para VÍDEO falhou, tentar voltar para ÁUDIO.
      // Isso evita deixar o Player sem mídia quando o vídeo não é encontrado.
      if (requestedMediaType === 'video' && getCurrentTrack()?.uri === track?.uri && getPlaybackStatus().isLoaded) {
        modeSwitchSeekRef.current = null;
        setVideoSource(null); setMediaType('audio'); mediaTypeRef.current = 'audio';
        showPlaybackDiagnostic(withRetryContext(diagnostic, { attempts }));
        return { success: false, diagnostic, preservedAudio: true };
      }
      if (requestedMediaType === 'video') {
        console.log(`[MODE SWITCH] Video failed — attempting audio fallback`);
        console.log(`[MODE SWITCH] Step: ${diagnostic?.code || 'UNKNOWN'}`);
        console.log(`[MODE SWITCH] Error: ${diagnostic?.message || err?.message}`);
        try {
          modeSwitchSeekRef.current = null;
          const recovered = await loadAndPlay(track, 'audio', { retry: false });
          if (recovered?.success) {
            setMediaType('audio');
            return recovered;
          }
          return recovered || { success: false };
        } catch (audioErr) {
          console.error(`[MODE SWITCH] Audio fallback also failed: ${audioErr?.message}`);
        }
      }

      const finalDiagnostic = withRetryContext(diagnostic, {
        attempts,
        retryAttempt,
        retryPerformed: isRetry,
        cacheInvalidated: opts.cacheInvalidated,
      });
      console.error(`[PLAYER] erro modo=${requestedMediaType} id=${track?.id || track?.videoId || ''} code=${finalDiagnostic.code}`);
      console.error(`[MODE SWITCH] FAILED: ${requestedMediaType.toUpperCase()}`);
      console.error(`[MODE SWITCH] Error: ${finalDiagnostic.message}`);
      logEvent('PLAYER', `Falha ao carregar (${requestedMediaType}): ${finalDiagnostic.code || 'UNKNOWN'}`, {
        level: 'error',
        durationMs: elapsedSince(loadStartedAtMono),
        detail: {
          retryAttempt,
          httpStatus: getHttpStatus(finalDiagnostic) || null,
          cacheInvalidated: opts.cacheInvalidated === true,
        },
      });
      showPlaybackDiagnostic(finalDiagnostic);
      // Se o carregamento falhou, limpar o seek pendente da troca de modo
      // para não ser aplicado em um carregamento futuro não relacionado.
      if (modeSwitchSeekRef.current && generation === loadGenerationRef.current) {
        console.log('[MODE SWITCH] Load failed — clearing pending seek');
        modeSwitchSeekRef.current = null;
      }
      return { success: false, diagnostic: finalDiagnostic };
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
        const firstTrack = enrichTrack(result.tracks[0], parseArtistFromTrack(result.tracks[0]));
        const initialQueue = [firstTrack, ...result.tracks.slice(1)];
        setQueue(initialQueue);
        setQueueIndex(0);
        queueIndexRef.current = 0;
        queueRef.current = initialQueue;
        setCurrentTrack(firstTrack);
        currentTrackRef.current = firstTrack;
        // A busca já entrega músicas relacionadas; a extensão perto do fim usa
        // variações novas para não repetir a própria consulta original.
        const meta = queueMetaRef.current;
        meta.generation += 1;
        queueBuildingRef.current = false;
        meta.seedKey = trackIdentityKey(firstTrack) || firstTrack.uri || null;
        meta.seedTrack = firstTrack;
        meta.usedVariants = [0];
        // Carrega automaticamente no último modo usado (áudio ou vídeo).
        const preferredType = await getLastMediaTypePreference().catch(() => 'audio');
        await loadAndPlay(firstTrack, preferredType);
        scheduleQueuePrefetch();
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
    // Durante o carregamento/preparação a mídia ainda não está pronta para
    // alternar play/pause; o botão continua FOCÁVEL, mas a ação é segura.
    if (isLoadingRef.current) return;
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
          invalidateStreamCache(currentTrackRef.current.uri, 'audio');
          invalidateActiveStream('audio');
          await loadAndPlay(currentTrackRef.current, 'audio', {
            retry: true,
            retryAttempt: 2,
            attempts: [diagnostic],
            cacheInvalidated: true,
          });
        } else {
          showPlaybackDiagnostic(withRetryContext(diagnostic, { attempts: [diagnostic] }));
        }
      }
    }
  }, [touchVisibleControls, showPlaybackDiagnostic]);

  const next = useCallback(async () => {
    touchVisibleControls();
    let idx = queueIndexRef.current;
    let q = queueRef.current;
    if (idx >= q.length - 1) {
      // Fila no fim: gerar novas recomendações ANTES de parar — o Player nunca
      // congela apenas porque a fila acabou.
      const added = await maybeExtendQueue({ force: true });
      q = queueRef.current;
      if (added <= 0 && queueIndexRef.current >= q.length - 1) {
        // Segunda tentativa cobre fontes que ainda não tinham sido usadas.
        const second = await maybeExtendQueue({ force: true });
        q = queueRef.current;
        if (second <= 0 && queueIndexRef.current >= q.length - 1) {
          setError('Não foi possível encontrar mais músicas para continuar a fila.');
          return;
        }
      }
      idx = queueIndexRef.current;
      q = queueRef.current;
      if (idx >= q.length - 1) return;
    }
    const nextIndex = idx + 1;
    queueIndexRef.current = nextIndex;
    setQueueIndex(nextIndex);
    await loadAndPlay(q[nextIndex]);
    scheduleQueuePrefetch();
  }, [touchVisibleControls, maybeExtendQueue]);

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
      scheduleQueuePrefetch();
    }
  }, [touchVisibleControls]);

  // Handler de status (áudio global e vídeo local). Normaliza os dois formatos
  // e aplica a recuperação limitada em caso de HTTP 403.
  const statusHandlerRef = useRef(() => {});
  statusHandlerRef.current = (status) => {
    if (status.isLoaded) {
      if (videoSource?.refreshOperationId && videoRefreshLoggedRef.current !== videoSource.refreshOperationId) {
        logEvent('REFRESH', 'URL renovada carregada pelo player de vídeo', { level: 'success', detail: { operationId: videoSource.refreshOperationId, type: 'video', stage: 'used' } });
        videoRefreshLoggedRef.current = videoSource.refreshOperationId;
      }
      // Sincronização de posição no modo VÍDEO: quando o vídeo carrega,
      // aplicar o seek pendente da troca de modo (ÁUDIO → VÍDEO).
      const pendingSeek = modeSwitchSeekRef.current;
      if (pendingSeek && mediaTypeRef.current === 'video') {
        modeSwitchSeekRef.current = null;
        const seekMs = pendingSeek.positionMs;
        console.log(`[MODE SWITCH] Video loaded`);
        console.log(`[MODE SWITCH] Seeking video to ${(seekMs / 1000).toFixed(1)}s`);
        console.log(`[MODE SWITCH] Video source: ${redactUrl(videoSource?.uri) || 'unknown'}`);
        if (videoRef.current) {
          videoRef.current.setPositionAsync(seekMs).then(() => {
            console.log(`[MODE SWITCH] Seek completed`);
            if (!pendingSeek.shouldPlay && videoRef.current) {
              videoRef.current.pauseAsync().catch(() => {});
              console.log(`[MODE SWITCH] Video paused at ${(seekMs / 1000).toFixed(1)}s (was paused before switch)`);
            } else {
              console.log(`[MODE SWITCH] Playback started`);
            }
          }).catch((err) => {
            console.error(`[MODE SWITCH] Seek failed: ${err?.message}`);
          });
        }
      }
      setPosition(status.positionMillis || 0);
      setDuration(status.durationMillis || 0);
      setIsPlaying(status.isPlaying);
      isPlayingRef.current = status.isPlaying;
      if (status.didJustFinish) next().catch(() => {});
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
          invalidateStreamCache(track.uri, type);
          if (type === 'audio') invalidateActiveStream('audio');
          else if (videoStreamMediaUrlRef.current) invalidateStreamCache(videoStreamMediaUrlRef.current, 'video');
          loadAndPlay(track, type, {
            retry: true,
            retryAttempt: 2,
            attempts: [diagnostic],
            cacheInvalidated: true,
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

    if (searchQuery) {
      performSearch(searchQuery);
    } else if (initialTrack) {
      // A música toca imediatamente; a fila automática (mesmo artista) e o
      // prefetch das próximas 3 mídias acontecem em segundo plano, sem esperar
      // nada do usuário.
      const seedQueue = [initialTrack];
      setQueue(seedQueue);
      setQueueIndex(0);
      queueRef.current = seedQueue;
      queueIndexRef.current = 0;
      const kickOff = async () => {
        // Sem perguntar de novo: usa o último modo escolhido pelo usuário.
        const preferredType = await getLastMediaTypePreference().catch(() => 'audio');
        const queueBuild = rebuildQueueAround(initialTrack, 1);
        await loadAndPlay(initialTrack, preferredType);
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

  useEffect(() => {
    if (!controlsVisible) return undefined;
    const timer = setTimeout(() => {
      if (FocusManager.getGroup() === 'player') FocusManager.focus('player-play-pause');
    }, 0);
    return () => clearTimeout(timer);
  }, [controlsVisible]);

  const handleMediaTypeChange = async (nextType) => {
    if (nextType === mediaType || !currentTrackRef.current) return;

    // Proteção contra trocas concorrentes: se já existe uma troca em
    // andamento, ignorar a nova solicitação.
    if (modeSwitchingRef.current) {
      console.log(`[MODE SWITCH] already switching — ignoring duplicate request`);
      return;
    }

    // Marcar que uma troca está em andamento.
    modeSwitchingRef.current = true;

    // Capturar a posição REAL imediatamente antes da troca de modo.
    // Usar positionRef (atualizado a cada status update) em vez do state
    // position que pode estar defasado por alguns milissegundos.
    const currentPositionMs = Math.max(0, positionRef.current || 0);
    const SEEK_OFFSET_MS = 2000; // 2 segundos de margem para trás
    let targetPositionMs = Math.max(0, currentPositionMs - SEEK_OFFSET_MS);
    const wasPlaying = isPlayingRef.current;
    const previousType = mediaTypeRef.current;

    console.log(`[MODE SWITCH] ${previousType.toUpperCase()} → ${nextType.toUpperCase()}`);
    console.log(`[MODE SWITCH] Current position: ${(currentPositionMs / 1000).toFixed(1)}s`);
    console.log(`[MODE SWITCH] Seek offset: -${(SEEK_OFFSET_MS / 1000).toFixed(1)}s`);
    console.log(`[MODE SWITCH] Target position: ${(targetPositionMs / 1000).toFixed(1)}s`);
    console.log(`[MODE SWITCH] Was playing: ${wasPlaying}`);
    logEvent('PLAYER', `Trocando modo: ${previousType} → ${nextType}`, {
      detail: { posicaoMs: Math.round(currentPositionMs) },
    });

    try {
      const track = currentTrackRef.current;
      const generation = loadGenerationRef.current;
      const preferences = await getSongPreferences(track, { cloud: false });
      let offsetMs = 0;
      if (Object.keys(preferences.offsets || {}).length) {
        const [audioSource, videoSource] = await Promise.all([
          Promise.resolve(getActiveAudioSource(track) || getCachedAudioSource(track) || resolveAudioSource(track)),
          Promise.resolve(getCachedVideoSource(track) || resolveVideoSource(track)),
        ]);
        offsetMs = preferences.offsets[sourcePairKey(audioSource, videoSource)] || 0;
      }
      if (generation !== loadGenerationRef.current || !sameTrack(track, currentTrackRef.current)) return;
      targetPositionMs = alignedPlaybackPosition(positionRef.current, previousType, nextType, offsetMs);
      // Armazenar a posição de destino para ser aplicada após o carregamento.
      modeSwitchSeekRef.current = {
        positionMs: targetPositionMs,
        shouldPlay: wasPlaying,
      };

      // Lembra a última escolha do usuário para as próximas músicas (inclusive
      // as automáticas da fila) carregarem direto no mesmo modo.
      saveMediaTypePreference(nextType);
      showControls();
      seekPreviewRef.current = null;
      setSeekPreviewMs(null);

      // Carregar a nova mídia. NÃO atualizar o state mediaType antes do
      // carregamento completar — se falhar, o Player continua no modo atual.
      const loaded = await loadAndPlay(currentTrackRef.current, nextType);
      if (!loaded?.success || loaded.mediaType !== nextType) {
        logEvent('PLAYER', 'Modo solicitado não foi carregado', { level: 'warn', detail: { requested: nextType, actual: loaded?.mediaType } });
        return;
      }

      // Se loadAndPlay não lançou exceção, a troca foi bem-sucedida.
      // Atualizar o state mediaType agora.
      setMediaType(nextType);
      mediaTypeRef.current = nextType;
      console.log(`[MODE SWITCH] ${previousType.toUpperCase()} → ${nextType.toUpperCase()} SUCCESS`);
      logEvent('PLAYER', `Modo alterado para ${nextType}`, {
        level: 'success',
        detail: { posicaoMs: Math.round(targetPositionMs) },
      });
      scheduleQueuePrefetch();
    } catch (error) {
      logEvent('PLAYER', `Falha na troca de modo ${previousType} → ${nextType}`, {
        level: 'error',
        detail: { erro: error?.message || 'exceção' },
      });
      console.error(`[MODE SWITCH] ERROR: ${previousType.toUpperCase()} → ${nextType.toUpperCase()}`);
      console.error(`[MODE SWITCH] Step: loadAndPlay`);
      console.error(`[MODE SWITCH] Error: ${error?.message || error}`);
      // Manter o modo atual funcionando. Limpar o seek pendente.
      modeSwitchSeekRef.current = null;
      console.log(`[MODE SWITCH] Keeping current media (${previousType.toUpperCase()})`);
    } finally {
      // Liberar a proteção contra trocas concorrentes.
      modeSwitchingRef.current = false;
    }
  };

  const playQueueTrack = async (track, index) => {
    touchVisibleControls();
    queueIndexRef.current = index;
    setQueueIndex(index);

    // Ao selecionar um item da fila, mantém o histórico anterior (para voltar
    // com o botão Anterior) e renova o restante da fila caso o artista mude.
    const meta = queueMetaRef.current;
    const seedKey = trackIdentityKey(track) || track.uri || null;
    const differentArtist = !!(meta.seedKey && seedKey && meta.seedKey !== seedKey);

    // Sequencial: a faixa escolhida toca primeiro (download), depois a fila é
    // reconstruída (busca) e só então o prefetch é agendado.
    await loadAndPlay(track);
    if (differentArtist) {
      await rebuildQueueAround(track, index + 1);
    }
    scheduleQueuePrefetch();
  };

  const formatTime = (ms) => {
    if (!ms || !isFinite(ms)) return '0:00';
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };

  // ---------------------------------------------------------------------------
  // Barra de progresso interativa (áudio e vídeo)
  // ---------------------------------------------------------------------------

  // Aplica um seek à mídia atualmente reproduzida.
  const commitSeek = useCallback(async (targetMs) => {
    if (isLoadingRef.current) return;
    const type = mediaTypeRef.current;
    const clamped = Math.max(0, Math.min(duration || 0, targetMs || 0));
    try {
      if (type === 'video') {
        if (videoRef.current) await videoRef.current.setPositionAsync(clamped);
      } else {
        const result = await seekTo(clamped);
        if (!result?.success) {
          showPlaybackDiagnostic(result.diagnostic || createStreamDiagnostic(result, {
            stage: 'PLAYER_SEEK',
            source: 'EXOPLAYER_OKHTTP',
            mediaType: 'audio',
          }));
        }
      }
      positionRef.current = clamped;
      setPosition(clamped);
    } catch (error) {
      showPlaybackDiagnostic(createStreamDiagnostic(error, {
        stage: 'PLAYER_SEEK',
        source: 'EXOPLAYER_OKHTTP',
        mediaType: type,
        streamDiagnostics: getCurrentStreamDiagnostics(),
        range: null,
      }));
    } finally {
      seekPreviewRef.current = null;
      setSeekPreviewMs(null);
    }
  }, [duration, showPlaybackDiagnostic]);

  // ← → na barra focada ajustam a posição; OK (onPress) confirma o seek.
  const handleSeekDirection = useCallback((direction) => {
    if (direction !== 'LEFT' && direction !== 'RIGHT') return false;
    if (!(duration > 0)) return false;
    const base = seekPreviewRef.current != null ? seekPreviewRef.current : positionRef.current;
    // Passos proporcionais à duração (mínimo 5s) para busca confortável.
    const step = Math.max(SEEK_MIN_STEP_MS, Math.round(duration / 80));
    const nextPosition = Math.min(duration, Math.max(0, base + (direction === 'RIGHT' ? step : -step)));
    if (nextPosition === base) return false;
    seekPreviewRef.current = nextPosition;
    setSeekPreviewMs(nextPosition);
    return true;
  }, [duration]);

  const clearSeekPreview = useCallback(() => {
    seekPreviewRef.current = null;
    setSeekPreviewMs(null);
  }, []);

  // Toque em uma posição da barra: converte a coordenada X em tempo e aplica.
  const handleBarTouchSeek = useCallback((event) => {
    const locationX = event?.nativeEvent?.locationX;
    if (locationX == null || !(duration > 0) || !seekBarWidthRef.current) return;
    const ratio = Math.max(0, Math.min(1, locationX / seekBarWidthRef.current));
    commitSeek(ratio * duration);
  }, [duration, commitSeek]);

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
  const preferencesChanged = async event => {
    const settings = await getPlayerPreferences({ cloud: false });
    setDataSaver(settings.dataSaver);
    setPrefetchDataSaver(settings.dataSaver);
    if (event.type === 'feedback') {
      const prefix = queueRef.current.slice(0, queueIndexRef.current + 1);
      const future = await personalizeQueue(queueRef.current.slice(queueIndexRef.current + 1));
      queueRef.current = [...prefix, ...future]; setQueue(queueRef.current);
      queueExtendAttemptedRef.current = -1;
    }
    if (event.type === 'reject' && mediaTypeRef.current === 'audio' && sameTrack(currentTrackRef.current, event.track)) {
      closeMusicPreferences();
      modeSwitchSeekRef.current = { positionMs: positionRef.current, shouldPlay: isPlayingRef.current };
      await loadAndPlay(currentTrackRef.current, 'audio', { cacheInvalidated: true });
    }
    scheduleQueuePrefetch();
  };
  const readiness = <PlaybackReadiness track={currentTrack} mediaType={mediaType} loading={isLoading} dataSaver={dataSaver} audioSource={getActiveAudioSource(currentTrack)} />;
  const preferencesModal = <MusicPreferencesModal visible={showMusicPreferences} track={currentTrack} playingAudioSource={getActiveAudioSource(currentTrack)} onClose={closeMusicPreferences} onChanged={preferencesChanged} />;
  const lyricsPicker = <LyricsPickerModal visible={lyricsPickerVisible} track={currentTrack} currentLyrics={lyrics?.data} onClose={closeLyricsPicker} onChanged={async changedTrack => {
    const settings = await getPlayerPreferences({ cloud: false }); setLyricsDisplay(settings.lyricsDisplay);
    if (sameTrack(changedTrack, currentTrackRef.current)) await requestLyrics(currentTrackRef.current, { force: true });
  }} />;

  const lyricsControl = (
    <Focusable
      id="player-lyrics-toggle"
      group="player"
      order={6}
      {...scrollProps}
      onPress={openLyrics}
    >
      <TouchableOpacity
        focusable={false}
        onPress={openLyrics}
        style={styles.lyricsButton}
        accessibilityLabel="Letras"
      >
        <Text style={styles.lyricsButtonText}>LETRAS</Text>
      </TouchableOpacity>
    </Focusable>
  );

  // Reforço do "foco segue visível": quando uma linha da fila recebe foco, o
  // FocusManager já tenta rolar; esta segunda passada cobre o caso de o layout
  // ainda não ter sido medido no instante exato do foco (linha recebeu o foco
  // mas ficou fora da viewport). Só age quando a linha ainda está focada e o
  // scroll é realmente necessário — nunca move a página sem motivo.
  const ensureRowVisible = useCallback((rowId) => {
    setTimeout(() => {
      if (FocusManager.getFocusedId() === rowId && FocusManager.getGroup() === 'player') {
        FocusManager.ensureVisible(rowId);
      }
    }, 60);
  }, []);

  const renderQueueItem = (track, index, queueScroll = scrollProps) => (
    <Focusable
      key={track.id || index}
      id={`queue-item-${index}`}
      group="player"
      order={10 + index}
      {...queueScroll}
      onFocus={() => ensureRowVisible(`queue-item-${index}`)}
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
  );

  // Lista de próximas músicas gerada automaticamente (parte do Player).
  const queueContent = queue.length > 1 ? (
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
      {queue.slice(0, 50).map((track, index) => renderQueueItem(track, index))}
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

  const lyricsHeaderBlock = (
    <View style={styles.lyricsHeader}>
      <Focusable
        id="player-lyrics-close"
        group="player"
        order={0}
        onPress={closeLyrics}
      >
        <TouchableOpacity
          focusable={false}
          style={styles.lyricsCloseButton}
          onPress={closeLyrics}
          accessibilityLabel="Fechar letras"
        >
          <Text style={styles.lyricsCloseIcon}>‹</Text>
        </TouchableOpacity>
      </Focusable>
      <View style={styles.lyricsHeaderText}>
        <Text style={styles.lyricsHeaderTitle} numberOfLines={1}>
          {currentTrack?.title || 'Letras'}
        </Text>
        <Text style={styles.lyricsHeaderArtist} numberOfLines={1}>
          {currentTrack?.artist || ''}
        </Text>
      </View>
      <Focusable id="player-lyrics-choose" group="player" order={1} onPress={() => { lyricsPickerVisibleRef.current = true; setLyricsPickerVisible(true); }}>
        <TouchableOpacity focusable={false} style={styles.lyricsButton} onPress={() => { lyricsPickerVisibleRef.current = true; setLyricsPickerVisible(true); }}><Text style={styles.lyricsButtonText}>BUSCAR / ESCOLHER LETRA · A±</Text></TouchableOpacity>
      </Focusable>
    </View>
  );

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

  const lyricsFooterBlock = (
    <View style={styles.lyricsFooter}>
      <Text style={styles.lyricsFooterText}>
        ↑↓ rolam a letra · Voltar (BACK) fecha as letras
      </Text>
    </View>
  );

  // Página de letras no modo áudio (ocupa a área do Player).
  const audioLyricsPage = (
    <View style={styles.lyricsPage}>
      {lyricsHeaderBlock}
      {lyricsScrollBlock}
      {lyricsFooterBlock}
    </View>
  );

  // Painel de letras sobre o vídeo (o vídeo continua tocando em segundo plano).
  const videoLyricsPanel = (
    <View style={styles.lyricsVideoPanel}>
      {lyricsHeaderBlock}
      {lyricsScrollBlock}
      {lyricsFooterBlock}
    </View>
  );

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
        {lyricsVisible ? (
          <View style={styles.lyricsVideoOverlay}>{videoLyricsPanel}</View>
        ) : (
          controlsVisible && (
            <Animated.View style={[styles.videoHud, { opacity: hudOpacity, maxHeight: videoHudMaxHeight }]}>
              {/* Área flexível (topo do painel): a fila rola/encolhe quando a
                  tela é baixa; os controles fixos abaixo nunca saem da tela. */}
              {(playbackErrorPanel || queue.length > 1) && (
                <View style={styles.videoQueueArea}>
                  {playbackErrorPanel || (
                    <ScrollView
                      ref={videoQueueRef}
                      style={styles.videoQueueScroll}
                      contentContainerStyle={styles.videoQueueContent}
                      onScroll={(event) => {
                        videoQueueOffsetRef.current = event.nativeEvent.contentOffset.y;
                      }}
                      scrollEventThrottle={16}
                      nestedScrollEnabled
                      keyboardShouldPersistTaps="handled"
                    >
                      <Text style={styles.queueTitleVideo}>Próximas músicas</Text>
                      {queue.slice(0, 6).map((track, index) => renderQueueItem(track, index, videoQueueScrollProps))}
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
                {lyricsControl}
                {musicPreferencesControl}
              </View>
            </Animated.View>
          )
        )}
        {preferencesModal}
        {lyricsPicker}
        <AddToPlaylistModal
          visible={showAddToPlaylist}
          track={currentTrack}
          onClose={closeAddToPlaylist}
        />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {lyricsVisible ? (
        audioLyricsPage
      ) : (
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
            {/* Capa sempre ocupa o espaço reservado (stretch), com fallback de
                URLs e placeholder se nada carregar. */}
            <TrackArtwork
              uri={currentTrack?.artworkUrl}
              videoId={currentTrack?.id || currentTrack?.videoId}
              style={styles.artwork}
              placeholderText="♪"
            />
          </View>

          <View style={[styles.audioPanel, isTVLayout && styles.audioPanelTV]}>
            <View style={[styles.trackInfo, isTVLayout && styles.trackInfoTV]}>
              <Text style={styles.title} numberOfLines={2}>{currentTrack?.title || '—'}</Text>
              <Text style={styles.artist} numberOfLines={1}>{currentTrack?.artist || 'Selecione uma música'}</Text>
            </View>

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
                  {lyricsControl}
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
      {lyricsPicker}
      <AddToPlaylistModal
        visible={showAddToPlaylist}
        track={currentTrack}
        onClose={closeAddToPlaylist}
      />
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
  seekFocusable: { flex: 1, marginHorizontal: 10, justifyContent: 'center' },
  seekFocusStyle: { borderColor: '#1DB954' },
  progressTouch: { justifyContent: 'center', height: 26, width: '100%' },
  progressBar: { height: 5, backgroundColor: '#3d3d3d', borderRadius: 3, overflow: 'hidden', width: '100%' },
  progressFill: { height: '100%', backgroundColor: '#1DB954', borderRadius: 3 },
  bottomControls: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 22, marginBottom: 24 },
  muteButton: { width: 58, height: 50, justifyContent: 'center', alignItems: 'center' },
  muteButtonText: { fontSize: 24 },
  queueSection: { width: '100%', marginTop: 14 },
  queueHeader: { marginBottom: 10 },
  queueTitle: { fontSize: 20, fontWeight: 'bold', color: '#fff' },
  queueSubtitle: { color: '#727272', fontSize: 13, marginTop: 3, fontStyle: 'italic' },
  queueTitleVideo: { fontSize: 17, fontWeight: 'bold', color: '#fff', marginBottom: 8 },
  queueItem: { padding: 14, borderBottomWidth: 1, borderBottomColor: '#282828' },
  queueItemActive: { backgroundColor: '#1a1a1a', borderLeftWidth: 3, borderLeftColor: '#1DB954' },
  queueItemTitle: { color: '#fff', fontSize: 15, marginBottom: 3 },
  queueItemTitleActive: { color: '#1DB954' },
  queueItemArtist: { color: '#727272', fontSize: 13 },
  diagnosticFocusTarget: { width: '100%' },
  diagnosticFocusStyle: { borderColor: '#1DB954' },
  errorContainer: { backgroundColor: '#3d1f1f', padding: 15, borderRadius: 8, marginTop: 20, width: '100%' },
  debugErrorScroll: { width: '100%', flexGrow: 0 },
  debugErrorContent: { paddingBottom: 4 },
  errorText: { color: '#ff6b6b', lineHeight: 20 },
  debugErrorText: { color: '#ffd1d1', fontSize: 12, lineHeight: 17, marginTop: 12, fontFamily: 'monospace' },
  diagnosticScrollIndicator: { color: '#ffd1d1', fontSize: 14, lineHeight: 18, textAlign: 'center', marginTop: 2 },
  videoContainer: { flex: 1, backgroundColor: '#000' },
  videoHud: { position: 'absolute', left: 24, right: 24, bottom: 26, maxWidth: 1200, alignSelf: 'center', padding: 18, paddingBottom: 14, borderRadius: 16, backgroundColor: 'rgba(18,18,18,0.94)' },
  videoQueueArea: { flexShrink: 1, minHeight: 0, width: '100%', overflow: 'hidden', marginBottom: 8 },
  videoQueueScroll: { flex: 1, width: '100%' },
  videoQueueContent: { paddingBottom: 6 },
  videoTrackInfo: { alignItems: 'flex-start', marginBottom: 10 },
  videoTitle: { color: '#fff', fontSize: 22, fontWeight: '700', marginBottom: 4 },
  videoArtist: { color: '#b3b3b3', fontSize: 16 },
  bottomControlsVideo: { marginBottom: 6, marginTop: 0 },
  // Modo Letras — layout de áudio
  lyricsPage: { flex: 1, width: '100%', paddingHorizontal: 18, paddingTop: 14, paddingBottom: 12 },
  lyricsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#282828',
  },
  lyricsCloseButton: {
    width: 52,
    height: 52,
    borderRadius: 26,
    borderWidth: 1,
    borderColor: '#3d3d3d',
    justifyContent: 'center',
    alignItems: 'center',
  },
  lyricsCloseIcon: { color: '#fff', fontSize: 34, lineHeight: 36, marginTop: -3 },
  lyricsHeaderText: { flex: 1, marginHorizontal: 14 },
  lyricsHeaderTitle: { color: '#fff', fontSize: 17, fontWeight: '700' },
  lyricsHeaderArtist: { color: '#9b9b9b', fontSize: 14, marginTop: 2 },
  lyricsHeaderBadge: { color: '#1DB954', fontSize: 13, fontWeight: '800', letterSpacing: 1 },
  lyricsScrollFocusable: { flex: 1 },
  lyricsScrollFocusStyle: { borderColor: '#1DB954' },
  lyricsViewFill: { flex: 1 },
  lyricsFooter: { alignItems: 'center', paddingTop: 8 },
  lyricsFooterText: { color: '#5c5c5c', fontSize: 12 },
  // Modo Letras — sobre o vídeo
  lyricsVideoOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.72)',
    zIndex: 100,
    padding: 18,
    justifyContent: 'center',
  },
  lyricsVideoPanel: {
    flex: 1,
    width: '100%',
    maxWidth: 1100,
    alignSelf: 'center',
    backgroundColor: '#141414',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#3d3d3d',
    padding: 18,
  },
  // Botão LETRAS (ao lado de "Adicionar à playlist")
  lyricsButton: {
    minWidth: 96,
    height: 50,
    paddingHorizontal: 16,
    borderRadius: 25,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  lyricsButtonText: { color: '#fff', fontSize: 14, fontWeight: '800', letterSpacing: 0.5 },
});
