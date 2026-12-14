import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Text,
  TouchableOpacity,
} from 'react-native';

import Focusable from '../../components/Focusable';
import FocusManager from '../../native/FocusManager';
import {
  buildAutomaticQueue as buildRelatedQueue,
  extendAutomaticQueue as extendRelatedQueue,
  appendUniqueToQueue,
  trackIdentityKey,
} from '../../services/recommendationService';
import {
  schedulePrefetch,
  getPrefetchStates,
} from '../../services/prefetchService';
import { getActiveMediaFilePath } from '../../services/mediaService';
import { personalizeQueue } from '../../services/musicPreferencesService';
import { logEvent } from '../../services/diagnosticsService';
import * as cacheMaintenance from '../../services/cacheMaintenanceService';
import styles from './Player.styles';

const QUEUE_PAGE_SIZE = 10;
const QUEUE_PAGE_TRIGGER = 7;
const QUEUE_EXTEND_THRESHOLD = QUEUE_PAGE_SIZE - QUEUE_PAGE_TRIGGER + 1;

/**
 * Fila do Player: estado da fila e seus refs espelhados (queue/queueRef,
 * queueIndex/queueIndexRef), construção/extensão automática, pré-carga,
 * limpeza de cache e renderização dos itens da fila.
 *
 * playQueueTrack vive no Player (depende de loadAndPlay) e chega aqui por
 * playQueueTrackRef, atribuído durante o render — o mesmo padrão que o
 * arquivo original já usa para statusHandlerRef.
 */
export default function usePlayerQueue({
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
}) {
  const [queue, setQueue] = useState(initialQueue.length ? initialQueue : (initialTrack ? [initialTrack] : []));
  const [queueIndex, setQueueIndex] = useState(0);
  const playedKeysRef = useRef(new Set());
  const userIdRef = useRef(null);
  const queueRef = useRef([]);
  const queueIndexRef = useRef(0);
  const videoFilePathRef = useRef(null);
  const queueMetaRef = useRef({
    seedKey: null,
    seedTrack: null,
    usedVariants: [],
    generation: 0,
  });
  const queueExtendingRef = useRef(false);
  const playlistQueueRef = useRef(isPlaylistQueue);
  const queueBuildingRef = useRef(false);
  const queueExtendPromiseRef = useRef(null);
  const queueExtendAttemptedRef = useRef(-1);
  const queueBrowseThroughRef = useRef(0);

  const scrollProps = {
    scrollRef: pageScrollRef,
    scrollOffsetRef: pageOffsetRef,
  };

  useEffect(() => {
    queueRef.current = queue;
    queueIndexRef.current = queueIndex;
  }, [queue, queueIndex]);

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
      maxResults: QUEUE_PAGE_SIZE,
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
    // Playlists são filas fechadas: ao terminar a última faixa, não misturar
    // recomendações automáticas nem alterar a ordem definida pelo usuário.
    if (playlistQueueRef.current) return Promise.resolve(0);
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
          maxResults: QUEUE_PAGE_SIZE,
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
    if (isLoadingRef.current || !isPlayingRef.current) return;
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

  useEffect(() => {
    const interval = setInterval(() => runCacheMaintenance(), 10 * 60 * 1000);
    return () => clearInterval(interval);
  }, [runCacheMaintenance]);

  useEffect(() => {
    scheduleQueuePrefetch();
    if (!isLoading) runCacheMaintenance();
    // Evita concorrer com a reconstrução inicial (fila ainda é só a semente).
    const canExtend = queueRef.current.length > 0;
    if (canExtend && queueMetaRef.current.seedKey) maybeExtendQueue().catch(error =>
      logEvent('PREFETCH', 'Extensão da fila falhou', { level: 'error', detail: { error: error.message } }));
  }, [queueIndex, queue, mediaType, isLoading, isPlaying, scheduleQueuePrefetch, maybeExtendQueue, runCacheMaintenance]);

  useEffect(() => {
    if (isLoading || queue.length - queueIndex >= QUEUE_EXTEND_THRESHOLD) return undefined;
    const timer = setTimeout(() => {
      maybeExtendQueue({ force: true }).catch(error => logEvent('PREFETCH', 'Nova tentativa de fila falhou', { level: 'warn', detail: { error: error.message } }));
    }, 8000);
    return () => clearTimeout(timer);
  }, [isLoading, queue.length, queueIndex, maybeExtendQueue]);

  const preferencesChanged = async event => {
    if (event.type === 'feedback') {
      const prefix = queueRef.current.slice(0, queueIndexRef.current + 1);
      const future = await personalizeQueue(queueRef.current.slice(queueIndexRef.current + 1));
      queueRef.current = [...prefix, ...future]; setQueue(queueRef.current);
      queueExtendAttemptedRef.current = -1;
      queueBrowseThroughRef.current = 0;
    }
    scheduleQueuePrefetch();
  };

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

  const browseQueueFrom = (index) => {
    const currentIndex = queueIndexRef.current;
    const page = Math.floor((index - currentIndex) / QUEUE_PAGE_TRIGGER);
    const through = currentIndex + page * QUEUE_PAGE_TRIGGER;
    if (page < 1 || through <= queueBrowseThroughRef.current || queueExtendingRef.current || queueBuildingRef.current) return;
    queueBrowseThroughRef.current = through;
    void maybeExtendQueue({ force: true });
  };

  const onQueueScroll = (event, scrollRef, offsetRef) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    FocusManager.trackScroll(scrollRef, offsetRef, event);
    if (contentOffset.y > 0 && contentSize && layoutMeasurement &&
        contentSize.height - contentOffset.y - layoutMeasurement.height < 200) {
      touchVisibleControls();
      browseQueueFrom(queueRef.current.length - QUEUE_EXTEND_THRESHOLD);
    }
  };

  const renderQueueItem = (track, index, queueScroll = scrollProps) => (
    <Focusable
      key={track.id || index}
      id={`queue-item-${index}`}
      group="player"
      order={10 + index}
      {...queueScroll}
      onFocus={() => {
        touchVisibleControls();
        ensureRowVisible(`queue-item-${index}`);
        browseQueueFrom(index);
      }}
      onPress={() => playQueueTrackRef.current?.(track, index)}
    >
      <TouchableOpacity
        focusable={false}
        style={[styles.queueItem, index === queueIndex && styles.queueItemActive]}
        onPress={() => playQueueTrackRef.current?.(track, index)}
      >
        <Text style={[styles.queueItemTitle, index === queueIndex && styles.queueItemTitleActive]} numberOfLines={1}>
          {track.title}
        </Text>
        <Text style={styles.queueItemArtist} numberOfLines={1}>{track.artist}</Text>
      </TouchableOpacity>
    </Focusable>
  );

  return {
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
  };
}
