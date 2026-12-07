import { useEffect, useCallback } from 'react';

import {
  playAudio,
  pauseAudio,
  resumeAudio,
  stopAudio,
  seekTo,
  getPlaybackStatus,
  getCurrentTrack,
  rememberPlaybackTrack,
  getActiveAudioSource,
  getCurrentStreamDiagnostics,
  invalidateStreamCache,
  invalidateActiveStream,
  getStreamUrl,
} from '../../services/mediaService';
import { resolveVideoSource, getSelectedAudioSource, getCachedVideoSource } from '../../services/audioSourceService';
import {
  parseArtistFromTrack,
  enrichTrack,
  sameTrack,
  startTrackIdentification,
} from '../../services/artistService';
import { identify as identifyTrackCentral } from '../../services/trackIdentificationService';
import { getSongPreferences, sourcePairKey } from '../../services/musicPreferencesService';
import { trackIdentityKey } from '../../services/recommendationService';
import { alignedPlaybackPosition } from '../../utils/playbackAlignment';
import { createPlaybackSource } from '../../utils/streamMetadata';
import { createVideoLoadGate } from '../../utils/videoLoadGate';
import { logEvent, elapsedSince, monotonicNowMs, redactUrl } from '../../services/diagnosticsService';
import {
  createStreamDiagnostic,
  getHttpStatus,
  withRetryContext,
} from '../../utils/errors';
import * as YtDlpBridge from '../../native/YtDlpBridge';
import * as cacheMaintenance from '../../services/cacheMaintenanceService';
import { reportPlay } from '../../services/musicService';
import { cancelPrefetch } from '../../services/prefetchService';

const SEEK_MIN_STEP_MS = 5000;

function isForbiddenPlayerError(error) {
  return getHttpStatus(error) === 403 || /403|Forbidden|InvalidResponseCode/i.test(String(error?.message || error || ''));
}

/**
 * Reprodução do Player: carregar/tocar (áudio e vídeo), play/pause,
 * anterior/próximo, troca áudio-vídeo, seek, identificação da faixa e
 * diagnóstico de reprodução.
 *
 * Hook de lógica: o estado e seus refs continuam no Player (que os usa
 * também no mount, no render e nas letras) e chegam aqui como parâmetros
 * — os callbacks mantêm as mesmas dependências do original. Funções
 * chamadas por outros hooks (next, playQueueTrack) resolvem suas
 * dependências em tempo de chamada, como no arquivo original.
 */
export default function usePlayerPlayback({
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
}) {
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

  const showPlaybackDiagnostic = useCallback((diagnostic) => {
    setErrorDiagnostic(diagnostic || null);
    setError(diagnostic?.message || 'Não foi possível reproduzir a mídia. Diagnóstico não disponível.');
  }, []);

  /**
   * Carrega e reproduz uma faixa. Para áudio, delega à instância global do
   * MediaService (sobrevive à desmontagem da tela); para vídeo, usa o player
   * local ligado à tela.
   */
  const loadAndPlay = async (track, requestedMediaType = 'audio', opts = {}) => {
    const isRetry = opts.retry === true;
    const retryAttempt = opts.retryAttempt || (isRetry ? 2 : 1);
    const desiredPlayback = modeSwitchSeekRef.current?.shouldPlay ?? true;
    // Marco do tempo total até começar a tocar (diagnóstico [TOTAL]).
    const loadStartedAtMono = monotonicNowMs();
    if (!isRetry) hasRetriedRef.current = false;

    // Identificação central: UMA consulta define artista + título para
    // áudio, vídeo e letras. O parse local dá o palpite imediato para a UI;
    // MusicBrainz confirma em background e atualiza cache.
    if (track && track.resultType !== 'song' && !track.verified) {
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
    let videoResolution = null;
    let videoStream = null;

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
        videoResolution = await resolveVideoSource(track, { allowLocalSearch: true, excludedVideoId: opts.excludedVideoId });
        if (generation !== loadGenerationRef.current) return;
        if (!videoResolution?.uri || videoResolution.fallback) {
          const error = new Error('Nenhum videoclipe foi encontrado para esta música. O áudio pode continuar tocando.');
          error.diagnostic = createStreamDiagnostic({ code: 'STREAM_VIDEO_NOT_FOUND', message: error.message }, { stage: 'IDENTIFICATION', source: 'SEARCH', mediaType: 'video' });
          throw error;
        }
        const videoUri = videoResolution.uri;
        videoStream = await getStreamUrl(videoUri, 'video', {
          quality: '1440p', trackMeta: track,
          bypassCache: opts.cacheInvalidated === true, preferRemote: opts.remoteVideo === true,
        });
        console.log(`[URL] type=video ms=${elapsedSince(videoStartedMono)} success=${videoStream?.success === true}`);
        logEvent('PLAYER', `URL de vídeo ${videoStream?.success ? 'recebida; aguardando player' : 'falhou'}`, {
          level: videoStream?.success ? 'info' : 'error',
          durationMs: elapsedSince(videoStartedMono),
          detail: {
            videoId: videoResolution?.videoId || null,
            fonte: videoResolution?.kind || 'original',
            fallback: videoResolution?.fallback === true,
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
        const referencePosition = pendingSeek?.audioPositionMs ?? previousAudioPosition;
        const advancedMs = pendingSeek?.shouldPlay && referencePosition !== null ? Math.max(0, (getPlaybackStatus().position || 0) - referencePosition) : 0;
        const offset = pendingSeek?.offsets?.[sourcePairKey(pendingSeek.audioSource, videoResolution)] || 0;
        const clipPosition = pendingSeek ? alignedPlaybackPosition(pendingSeek.audioPositionMs, 'audio', 'video', offset) + advancedMs : 0;
        const audioWasPlaying = getPlaybackStatus().isPlaying;
        await pauseAudio();
        try {
          const applied = await videoRef.current.setStatusAsync({ shouldPlay: pendingSeek ? pendingSeek.shouldPlay : true, positionMillis: clipPosition });
          if (applied?.isLoaded === false) throw new Error(applied.error || 'O player rejeitou a reprodução do clipe.');
        } catch (error) {
          if (audioWasPlaying) await resumeAudio();
          throw Object.assign(error, { code: 'PLAYER_LOAD_ERROR' });
        }
        if (generation !== loadGenerationRef.current) return;
        mediaTypeRef.current = 'video';
        await stopAudio();
        logEvent('PLAYER', 'Videoclipe carregado e aplicado ao player', { level: 'success', durationMs: elapsedSince(videoStartedMono), detail: { stage: 'used', videoId: videoResolution.videoId, sourceType: videoPayload.overrideFileExtensionAndroid } });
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
      rememberPlaybackTrack(track);
      // NOTA: setMediaType é chamado por handleMediaTypeChange após o
      // sucesso do loadAndPlay. Aqui só atualizamos o ref para uso interno.
      mediaTypeRef.current = requestedMediaType;
      setMediaType(requestedMediaType);
      const shouldPlay = desiredPlayback;
      modeSwitchSeekRef.current = null;
      setIsPlaying(shouldPlay);
      isPlayingRef.current = shouldPlay;
      if (requestedMediaType === 'video') {
        clearControlsTimer();
        hudOpacity.stopAnimation();
        hudOpacity.setValue(0);
        controlsVisibleRef.current = false;
        setControlsVisible(false);
        lyricsVisibleRef.current = false;
        setLyricsVisible(false);
      } else {
        restartControlsTimer();
      }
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
      if (requestedMediaType === 'video' && videoResolution?.videoId && diagnostic.code !== 'CANCELLED') {
        const rejectedByPlayer = ['PLAYER_LOAD_ERROR', 'PLAYER_LOAD_TIMEOUT'].includes(err.code) || isForbiddenPlayerError(diagnostic);
        if (videoStream?.success && rejectedByPlayer && !opts.remoteVideo && videoStream.source !== 'remote-server') {
          invalidateStreamCache(videoResolution.uri, 'video');
          return await loadAndPlay(track, 'video', { ...opts, retry: true, remoteVideo: true, attempts, cacheInvalidated: true });
        }
        if (!opts.excludedVideoId) {
          logEvent('IDENTIFICATION', 'Tentando outro videoclipe da mesma faixa', { detail: { videoId: videoResolution.videoId, code: diagnostic.code } });
          return await loadAndPlay(track, 'video', { retry: true, excludedVideoId: videoResolution.videoId, attempts, cacheInvalidated: true });
        }
      }

      if (requestedMediaType === 'audio' && isForbiddenPlayerError(diagnostic) && !hasRetriedRef.current && track?.uri) {
        // A abertura inicial pode rejeitar a Promise sem emitir status.error.
        // Preservar a primeira tentativa, invalidar o cache e tentar somente uma vez.
        hasRetriedRef.current = true;
        invalidateStreamCache(track.uri, requestedMediaType);
        // A URL realmente tocada pode ser outra (ex.: áudio Topic) — invalidar
        // também ela para que a reextração não devolva a URL expirada.
        invalidateActiveStream('audio');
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
      // Uma playlist termina exatamente na última faixa, sem acrescentar
      // recomendações externas nem exibir erro de fila vazia.
      if (playlistQueueRef.current) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        clearControlsTimer();
        return;
      }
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

  statusHandlerRef.current = (status) => {
    if (status.isLoaded) {
      if (videoSource?.refreshOperationId && videoRefreshLoggedRef.current !== videoSource.refreshOperationId) {
        logEvent('REFRESH', 'URL renovada carregada pelo player de vídeo', { level: 'success', detail: { operationId: videoSource.refreshOperationId, type: 'video', stage: 'used' } });
        videoRefreshLoggedRef.current = videoSource.refreshOperationId;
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
      const audioSource = getActiveAudioSource(track) || getSelectedAudioSource(track);
      const offsets = preferences.offsets || {};
      const offsetMs = nextType === 'audio' ? offsets[sourcePairKey(audioSource, getCachedVideoSource(track))] || 0 : 0;
      if (generation !== loadGenerationRef.current || !sameTrack(track, currentTrackRef.current)) return;
      targetPositionMs = alignedPlaybackPosition(positionRef.current, previousType, nextType, offsetMs);
      modeSwitchSeekRef.current = {
        positionMs: targetPositionMs,
        audioPositionMs: nextType === 'video' ? positionRef.current : null,
        audioSource,
        offsets,
        shouldPlay: wasPlaying,
      };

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

  const handleBarTouchSeek = useCallback((event) => {
    const locationX = event?.nativeEvent?.locationX;
    if (locationX == null || !(duration > 0) || !seekBarWidthRef.current) return;
    const ratio = Math.max(0, Math.min(1, locationX / seekBarWidthRef.current));
    commitSeek(ratio * duration);
  }, [duration, commitSeek]);

  return {
    showPlaybackDiagnostic,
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
    applyIdentifiedTrack,
    beginIdentification,
    handleDiagnosticDirection,
  };
}
