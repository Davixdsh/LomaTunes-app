import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Text,
  TouchableOpacity,
  View,
} from 'react-native';

import Focusable from '../../components/Focusable';
import TrackArtwork from '../../components/TrackArtwork';
import FocusManager from '../../native/FocusManager';
import {
  buildAutomaticQueue as buildRelatedQueue,
  extendAutomaticQueue as extendRelatedQueue,
  appendUniqueToQueue,
  queueIdsHash,
  trackIdentityKey,
} from '../../services/recommendationService';
import {
  schedulePrefetch,
  getPrefetchStates,
} from '../../services/prefetchService';
import { getActiveMediaFilePath } from '../../services/mediaService';
import { personalizeQueue } from '../../services/musicPreferencesService';
import { logEvent } from '../../services/diagnosticsService';
import { savePlayerQueueSession } from '../../services/playerQueueSession';
import { getStickyMediaType } from '../../utils/playbackMode';
import { clipBreakerOpen, onClipBreakerChange } from '../../utils/clipSessionBreaker';
import { settledArtworkUrl } from '../../utils/artworkUrl';
import { onYouTubeAccountChange } from '../../services/youtubeAccountService';
import { clearPrefetchState } from '../../services/prefetchService';
import { isInstrumentalMode } from '../../services/instrumentalService';
import { getActiveProfileId } from '../../services/profileService';
import * as cacheMaintenance from '../../services/cacheMaintenanceService';
import { scheduleBackgroundWork, PRIORITY } from '../../services/backgroundWorkScheduler';
import styles from './Player.styles';

// Track duration arrives as "m:ss" text or seconds; show "m:ss".
function formatTrackDuration(duration) {
  let seconds = 0;
  if (typeof duration === 'number' && Number.isFinite(duration)) {
    seconds = duration > 3600 ? Math.round(duration / 1000) : Math.round(duration);
  } else {
    const parts = String(duration || '').split(':').map(Number);
    if (parts.length && parts.every(Number.isFinite)) {
      seconds = parts.reduce((total, part) => total * 60 + part, 0);
    }
  }
  if (!seconds) return '';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

// Davi: accept all 50 next songs YouTube returns, no 10 cap.
// Extension only near the end of that page (or browsing its tail).
const QUEUE_PAGE_SIZE = 50;
const QUEUE_PAGE_TRIGGER = 40;
const QUEUE_EXTEND_THRESHOLD = QUEUE_PAGE_SIZE - QUEUE_PAGE_TRIGGER + 1;

/**
 * Player queue: queue state and its mirrored refs (queue/queueRef,
 * queueIndex/queueIndexRef), automatic building/extension, preloading,
 * cache cleanup and queue item rendering.
 *
 * playQueueTrack lives in the Player (depends on loadAndPlay) and arrives
 * here via playQueueTrackRef, assigned during render — the same pattern the
 * original file already uses for statusHandlerRef.
 */
// Attach a seed slot's official counterpart to the matching queue
// item (metadata only; order and identity unchanged).
function withSeedCounterpart(queue, videoId, counterpart,
    absentAuthoritative = false) {
  if ((!counterpart && !absentAuthoritative) || !videoId) return queue;
  let changed = false;
  const next = queue.map((item) => {
    if ((item?.videoId || item?.id) !== videoId || item.counterpart) {
      return item;
    }
    if (counterpart) {
      changed = true;
      return { ...item, counterpart };
    }
    if (item.counterpartAbsentAuthoritative === true) return item;
    changed = true;
    return { ...item, counterpartAbsentAuthoritative: true };
  });
  return changed ? next : queue;
}

export default function usePlayerQueue({
  initialQueue,
  initialTrack,
  initialIndex = 0,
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
  recommendationColumns = 4,
  onSeedCounterpart,
}) {
  const [queue, setQueue] = useState(initialQueue.length ? initialQueue : (initialTrack ? [initialTrack] : []));
  const [queueIndex, setQueueIndex] = useState(initialIndex || 0);
  const [queueSource, setQueueSource] = useState('');
  const playedKeysRef = useRef(new Set());
  const userIdRef = useRef(null);
  const queueRef = useRef([]);
  const queueIndexRef = useRef(initialIndex || 0);
  const videoFilePathRef = useRef(null);
  const queueMetaRef = useRef({
    seedKey: null,
    seedTrack: null,
    usedVariants: [],
    radioSource: '',
    radioAccountState: '',
    generation: 0,
  });
  const queueExtendingRef = useRef(false);
  const playlistQueueRef = useRef(isPlaylistQueue);
  const queueBuildingRef = useRef(false);
  const queueExtendPromiseRef = useRef(null);
  const queueExtendAttemptedRef = useRef(-1);
  const queueBrowseThroughRef = useRef(0);
  const counterpartAttemptedRef = useRef(new Set());
  const [counterpartEpoch, setCounterpartEpoch] = useState(0);
  // Breaker-converted queue tracks settle in audio: their
  // covers are the square audio ones.
  const [clipBreaker, setClipBreaker] = useState(clipBreakerOpen());
  useEffect(() => onClipBreakerChange(setClipBreaker), []);

  // Counterpart re-fetch after login (item 79): anonymous next
  // answers carry no counterpart wrappers, so a slot attempted
  // signed-out must be asked again once a session exists --
  // otherwise the videoclip button never appears this session.
  const counterpartSignedInRef = useRef(false);
  useEffect(() => onYouTubeAccountChange((account) => {
    const signedIn = account?.signedIn === true
      || account?.web?.signedIn === true
      || account?.oauth?.signedIn === true;
    // Only the signed-out -> signed-in transition re-asks:
    // account announcements repeat (web + OAuth, status
    // refreshes) and each one used to clear the attempted set
    // and bump the epoch, re-fetching every slot again.
    if (!signedIn) {
      counterpartSignedInRef.current = false;
      return;
    }
    if (counterpartSignedInRef.current) return;
    counterpartSignedInRef.current = true;
    counterpartAttemptedRef.current.clear();
    queueRef.current.slice(
      queueIndexRef.current, queueIndexRef.current + 4,
    ).forEach((item) => {
      if (item) clearPrefetchState(item, 'video');
    });
    setQueue((previous) => {
      let changed = false;
      const next = previous.map((item) => {
        if (!item?.counterpartAbsentAuthoritative) return item;
        changed = true;
        const { counterpartAbsentAuthoritative, ...rest } = item;
        return rest;
      });
      if (changed) queueRef.current = next;
      return changed ? next : previous;
    });
    setCounterpartEpoch((epoch) => epoch + 1);
  }), []);

  const scrollProps = useMemo(() => ({
    scrollRef: pageScrollRef,
    scrollOffsetRef: pageOffsetRef,
  }), [pageScrollRef, pageOffsetRef]);

  useEffect(() => {
    queueRef.current = queue;
    queueIndexRef.current = queueIndex;
    // Persist the session queue outside the screen: leaving the
    // Player and returning via the cover restores these exact next
    // songs instead of rebuilding recommendations.
    if (queue.length) {
      savePlayerQueueSession({
        profileId: getActiveProfileId(),
        queue,
        queueIndex,
        seedKey: queueMetaRef.current.seedKey,
        seedTrack: queueMetaRef.current.seedTrack,
        isPlaylistQueue: playlistQueueRef.current,
        radioSource: queueMetaRef.current.radioSource || '',
        mediaType: getStickyMediaType(),
      });
    }
  }, [queue, queueIndex]);

  // ---------------------------------------------------------------------------
  // Automatic queue + preloading of the next media
  // ---------------------------------------------------------------------------

  // IDs played in this session that are no longer in the current queue (they
  // were discarded in a rebuild) must not come back as recommendations.
  const computeBlockedKeys = useCallback(() => {
    const queueKeys = new Set(
      queueRef.current.map((track) => trackIdentityKey(track)).filter(Boolean)
    );
    return Array.from(playedKeysRef.current).filter((key) => !queueKeys.has(key));
  }, []);

  // Mark a track as played in this Player session (idempotent Set).
  const markTrackPlayed = useCallback((track) => {
    const key = trackIdentityKey(track);
    if (key) playedKeysRef.current.add(key);
  }, []);

  // Recalculate the queue for a selected track (keeps the 0..prefix history).
  const rebuildQueueAround = useCallback(async (seedTrack, prefixLength = 1, options = {}) => {
    if (!seedTrack) return;
    // Playlist queue is closed: clicking a queue track must not append
    // recommendations after the playlist tracks.
    if (playlistQueueRef.current) return;
    // A queue already playing keeps its exact next songs: late
    // recommendations never replace, append to, or relabel it.
    if (options.preserveFuture === true
      && queueRef.current.length > prefixLength) return;
    // The queue uses remote search, so it can be built while the audio opens.
    const seedKey = trackIdentityKey(seedTrack) || seedTrack.uri || String(seedTrack.id || seedTrack.title || '');
    const meta = queueMetaRef.current;

    // Same artist with a healthy queue already built: do not rebuild from scratch.
    if (meta.seedKey && meta.seedKey === seedKey &&
        queueRef.current.length - (prefixLength || 0) >= 3) {
      return;
    }

    const generation = ++meta.generation;
    meta.seedKey = seedKey;
    meta.seedTrack = seedTrack;
    meta.usedVariants = [];

    // Songs already played (that left the queue) do not come back; the track
    // chosen by the user is the exception and stays allowed as a new seed.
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

    // Only the current generation can release queue building.
    if (queueMetaRef.current.generation !== generation) return;
    queueBuildingRef.current = false;
    meta.usedVariants = Array.isArray(build.usedVariants) ? build.usedVariants : [];
    meta.radioSource = build.radioSource || '';
    meta.radioAccountState = build.radioAccountState || '';
    setQueueSource(meta.radioSource);
    meta.seedTrack = seedTrack;

    // Choosing a track replaces the future: keep only the prefix up
    // to the chosen track, then append its new recommendations.
    const prefix = prefixLength > 0 && prefixLength <= queueRef.current.length
      ? queueRef.current.slice(0, prefixLength)
      : [seedTrack];
    if (build.seedCounterpart) {
      meta.seedTrack = { ...seedTrack, counterpart: build.seedCounterpart };
      onSeedCounterpart?.(build.seedCounterpartVideoId, build.seedCounterpart);
    } else if (build.seedCounterpartAbsentAuthoritative) {
      meta.seedTrack = { ...seedTrack, counterpartAbsentAuthoritative: true };
      onSeedCounterpart?.(build.seedCounterpartVideoId, null, true);
    }
    // Late recommendations must never replace the next songs of
    // a queue already playing (Davi 2026-12-26): preserveFuture
    // keeps every existing future track in order and only appends
    // new recommendations after them. Explicit track selection
    // still replaces the future as before.
    const preserved = options.preserveFuture === true
      && queueRef.current.length > prefix.length
      ? queueRef.current
      : prefix;
    const nextQueue = withSeedCounterpart(
      appendUniqueToQueue(preserved, build.tracks || []),
      build.seedCounterpartVideoId, build.seedCounterpart,
      build.seedCounterpartAbsentAuthoritative);
    // Identity proof of the grid as shown: the next page after the
    // chosen track (queue[index+1..index+50]), counted and hashed
    // after appendUnique, so dedupe drops are visible in the log.
    const upcoming = nextQueue.slice(preserved.length, preserved.length + QUEUE_PAGE_SIZE);
    logEvent('PREFETCH', 'Grade de recomendações do Player', {
      detail: { source: build.gridSource || 'local', radioSource: meta.radioSource, localQueue: build.localQueue || 'enabled', count: upcoming.length, idsHash: queueIdsHash(upcoming) },
    });
    if (nextQueue.length !== queue.length || nextQueue !== queue) {
      queueRef.current = nextQueue;
      setQueue(nextQueue);
    }
  }, [computeBlockedKeys]);

  // Counterpart-only fetch (Davi's 0.6.5 log): a queue that came
  // from a Home shelf, a playlist or a restored session never ran
  // the next request, so no slot carried the official counterpart
  // and the videoclip button never appeared on any song. When the
  // current slot lacks it, ask YouTube Music's next panel for this
  // seed once and keep ONLY the counterpart metadata (seed + any
  // queue items the panel also covers); queue order, identity and
  // recommendations are untouched, and nothing is searched by
  // title/artist.
  useEffect(() => {
    // Current + next three (same window as the media prefetch), so
    // the button is already there when each song starts.
    const targets = queue.slice(queueIndex, queueIndex + 4).filter((item) => {
      const id = item?.videoId || item?.id;
      return id && !item.counterpart
        && !item.counterpartAbsentAuthoritative
        && !counterpartAttemptedRef.current.has(id);
    });
    if (!targets.length) return undefined;
    targets.forEach((item) => {
      counterpartAttemptedRef.current.add(item.videoId || item.id);
    });
    let cancelled = false;
    const completedIds = new Set();
    (async () => {
      for (const [targetOffset, target] of targets.entries()) {
        if (cancelled) return;
        const videoId = target.videoId || target.id;
        // Counterpart metadata is heavy (a full next-panel build)
        // and used to run in parallel with prefetch extraction and
        // next-lyrics at track start. Through the gradual
        // scheduler it interleaves by priority: current slot after
        // next audio/lyrics, further slots later. Queue order and
        // identity are untouched, as before.
        // eslint-disable-next-line no-await-in-loop
        const build = await scheduleBackgroundWork({
          label: `counterpart-${targetOffset}`,
          priority: PRIORITY.HIGH + 8 + Math.min(targetOffset, 2) * 10,
          // Epoch in the dedupe key: after login the re-ask
          // must not join the still-pending anonymous fetch
          // (whose answer carries no counterpart) and then
          // mark the slot attempted on that empty answer.
          key: `counterpart:${counterpartEpoch}:${videoId}`,
          dedupe: true,
          run: () => buildRelatedQueue(target, {
            userId: userIdRef.current,
            maxResults: QUEUE_PAGE_SIZE,
            usedVariants: [],
            blockedKeys: [],
            // Counterpart metadata only ever comes from YouTube
            // Music's next panel, whatever the recommendation
            // source choice is; queue itself stays untouched.
            recommendationSource: 'youtube-music',
          }),
        }).catch(() => null);
        completedIds.add(videoId);
        if (!build) {
          // A failed metadata fetch proves nothing: allow a later
          // queue change to retry instead of hiding the videoclip
          // button for the whole Player session. A completed fetch
          // with no counterpart stays attempted -- anonymous next
          // answers carry no counterpart wrappers at all (verified
          // 2026-12-23: 50 panel items, counterpartCount 0, every
          // request variant), so retrying that would only repeat
          // the same server answer.
          counterpartAttemptedRef.current.delete(videoId);
          continue;
        }
        // A queue-identity change mid-fetch does not invalidate
        // the metadata: applying it to the same videoId slot is
        // idempotent, and discarding it while the slot stayed
        // marked attempted hid the button for the session.
        const byVideoId = new Map();
        (build.tracks || []).forEach((item) => {
          const id = item?.videoId || item?.id;
          if (id && item.counterpart) byVideoId.set(id, item.counterpart);
        });
        if (build.seedCounterpart) {
          byVideoId.set(build.seedCounterpartVideoId || videoId,
            build.seedCounterpart);
          onSeedCounterpart?.(build.seedCounterpartVideoId || videoId,
            build.seedCounterpart);
        } else if (build.seedCounterpartAbsentAuthoritative) {
          onSeedCounterpart?.(build.seedCounterpartVideoId || videoId,
            null, true);
        }
        logEvent('IDENTIFICATION', 'Counterpart do slot', {
          detail: {
            counterpart: Boolean(build.seedCounterpart),
            absentAuthoritative: Boolean(
              build.seedCounterpartAbsentAuthoritative),
            queueSlotsCovered: byVideoId.size,
          },
        });
        if (!byVideoId.size
            && !build.seedCounterpartAbsentAuthoritative) continue;
        setQueue((previous) => {
          let changed = false;
          const next = previous.map((item) => {
            const id = item?.videoId || item?.id;
            if (id && byVideoId.has(id) && !item.counterpart) {
              changed = true;
              return { ...item, counterpart: byVideoId.get(id) };
            }
            if (id === videoId
                && build.seedCounterpartAbsentAuthoritative
                && !item.counterpartAbsentAuthoritative) {
              changed = true;
              return { ...item, counterpartAbsentAuthoritative: true };
            }
            return item;
          });
          if (changed) queueRef.current = next;
          return changed ? next : previous;
        });
      }
    })();
    return () => {
      cancelled = true;
      // Slots this run never completed are not attempted in
      // truth: release them so the next effect run re-asks
      // (the scheduler dedupes the still-pending job).
      targets.forEach((item) => {
        const id = item.videoId || item.id;
        if (!completedIds.has(id)) {
          counterpartAttemptedRef.current.delete(id);
        }
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, queueIndex, counterpartEpoch]);

  // Generate new songs in the background when nearing the end of the queue.
  // Returns how many songs were added; with force=true it ignores the
  // region limits so the Player never sits idle at the end of the queue.
  const runMaybeExtendQueue = useCallback((options = {}) => {
    // Playlists are closed queues: when the last track ends, do not mix in
    // automatic recommendations or change the user-defined order.
    if (playlistQueueRef.current) return Promise.resolve(0);
    const force = options && options.force === true;
    if (force) queueExtendAttemptedRef.current = -1;

    const queueList = queueRef.current;
    const index = queueIndexRef.current;
    if (!queueList.length || queueBuildingRef.current) return Promise.resolve(0);

    if (!force) {
      // Do not compete for the native module with the current track's download/preparation.
      if (isLoadingRef.current) return Promise.resolve(0);
      if (queueList.length - index >= QUEUE_EXTEND_THRESHOLD) {
        queueExtendAttemptedRef.current = -1;
        return Promise.resolve(0);
      }
      // Do not repeat the extension in the same region if nothing new was found.
      if (queueExtendAttemptedRef.current >= index) return Promise.resolve(0);
    }

    // An extension is already in progress: forcing waits for the current one.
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
          // When the radio buffer exhausts, the new seed is the
          // track playing now.
          currentTrack: queueList[index] || seed,
          queueSource: meta.radioSource || '',
          // Anonymous/local fallback may only enter at the real
          // end, never splice onto a visible account queue early.
          allowFallback: queueList.length - index <= 1,
        }).catch(error => { logEvent('PREFETCH', 'Extensão da fila falhou', { level: 'error', detail: { error: error.message } }); return { tracks: [], usedVariants: meta.usedVariants }; });
        if (queueMetaRef.current.generation !== generation) return 0;
        meta.usedVariants = Array.isArray(extension.usedVariants)
          ? extension.usedVariants
          : meta.usedVariants;
        if (extension.seedCounterpart) {
          onSeedCounterpart?.(
            extension.seedCounterpartVideoId, extension.seedCounterpart);
        } else if (extension.seedCounterpartAbsentAuthoritative) {
          onSeedCounterpart?.(
            extension.seedCounterpartVideoId, null, true);
        }
        const baseQueue = withSeedCounterpart(
          queueRef.current, extension.seedCounterpartVideoId,
          extension.seedCounterpart,
          extension.seedCounterpartAbsentAuthoritative);
        if (!extension.tracks?.length) {
          if (baseQueue !== queueRef.current) {
            queueRef.current = baseQueue;
            setQueue(baseQueue);
          }
          return 0;
        }
        const nextQueue = appendUniqueToQueue(baseQueue, extension.tracks);
        const added = nextQueue.length - queueRef.current.length;
        // Only an extension that actually added tracks may relabel
        // the queue: an empty or duplicate-only page used to
        // overwrite a proven account source, and the next click or
        // feedback then treated it as generic and rebuilt/reranked.
        if (added > 0 && extension.radioSource) {
          meta.radioSource = extension.radioSource;
          setQueueSource(extension.radioSource);
          meta.radioAccountState = extension.radioAccountState
            || meta.radioAccountState;
        }
        // Same identity proof as the grid build: next page after the
        // current track, counted and hashed after appendUnique.
        const upcoming = nextQueue.slice(
          queueIndexRef.current + 1, queueIndexRef.current + 1 + QUEUE_PAGE_SIZE);
        logEvent('PREFETCH', 'Grade de recomendações do Player (extensão)', {
          detail: { source: extension.gridSource || 'local', radioSource: meta.radioSource, localQueue: extension.localQueue || 'enabled', count: upcoming.length, idsHash: queueIdsHash(upcoming) },
        });
        if (added > 0 || baseQueue !== queueRef.current) {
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

  // Non-forced extension (queue still has tracks) is background
  // work: it goes through the gradual scheduler instead of
  // bursting at track start. Forced extension (end of queue, the
  // Player must not sit idle) stays immediate.
  const maybeExtendQueue = useCallback((options = {}) => {
    if (options && options.force === true) return runMaybeExtendQueue(options);
    if (playlistQueueRef.current) return Promise.resolve(0);
    return scheduleBackgroundWork({
      label: 'queue-extend',
      priority: PRIORITY.LOW + 4,
      key: 'queue-extend',
      dedupe: true,
      run: () => runMaybeExtendQueue(options),
    });
  }, [runMaybeExtendQueue]);

  const scheduleQueuePrefetch = useCallback(() => {
    // The current track plays first; only preload when the native module is
    // free (no download/preparation of the current song in progress).
    // Only the current track's own load blocks prefetch (native
    // module busy). Requiring isPlaying delayed the window until
    // playback status flipped, shrinking the head start.
    if (isLoadingRef.current) return;
    schedulePrefetch({
      queue: queueRef.current,
      currentIndex: queueIndexRef.current,
      // Prefetch the mode the advance will present (sticky
      // intent), not a fallback presentation (item 76). With
      // the clip session breaker open the advance settles in
      // audio, so no clip prefetch burns time/antibot.
      mediaType: isInstrumentalMode() || clipBreakerOpen()
        ? 'audio'
        : (getStickyMediaType() === 'video'
          ? 'video' : (mediaTypeRef.current || 'audio')),
    });
  }, []);

  // Check/clean the cache in the background, protecting the current queue
  // window (current track + next 3 + previous ones), files being prepared/
  // downloaded and files in use by the player. Never interrupts playback.
  const runCacheMaintenance = useCallback(() => {
    // Cache cleanup scans files; it is the lowest-priority work
    // and must never burst alongside extraction/lyrics at track
    // start. State is captured when the job actually runs.
    scheduleBackgroundWork({
      label: 'cache-maintenance',
      priority: PRIORITY.BACKGROUND,
      key: 'cache-maintenance',
      dedupe: true,
      run: () => {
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
    return cacheMaintenance.runCacheCleanup({
      windowTracks: queueRef.current,
      windowIndex: queueIndexRef.current,
      readyKeys,
      downloadingKeys,
      inUsePaths,
    }).catch(() => {});
      },
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const interval = setInterval(() => runCacheMaintenance(), 10 * 60 * 1000);
    return () => clearInterval(interval);
  }, [runCacheMaintenance]);

  useEffect(() => {
    scheduleQueuePrefetch();
    if (!isLoading) runCacheMaintenance();
    // Avoid competing with the initial rebuild (queue is still just the seed).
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
      // A playlist future is the user's closed list and an account
      // future is YouTube's order: feedback is already recorded as
      // a signal, but it must not reorder or remove either one.
      const protectedQueue = playlistQueueRef.current
        || ['web-account', 'web-youtube'].includes(queueMetaRef.current.radioSource);
      if (!protectedQueue) {
        const prefix = queueRef.current.slice(0, queueIndexRef.current + 1);
        const future = await personalizeQueue(
          queueRef.current.slice(queueIndexRef.current + 1), {});
        queueRef.current = [...prefix, ...future];
        setQueue(queueRef.current);
        queueExtendAttemptedRef.current = -1;
        queueBrowseThroughRef.current = 0;
      }
    }
    scheduleQueuePrefetch();
  };

  // Reinforce "focus stays visible": when a queue row receives focus, the
  // FocusManager already tries to scroll; this second pass covers the case
  // where the layout had not been measured at the exact focus moment (the row
  // got focus but stayed outside the viewport). It only acts when the row is
  // still focused and scrolling is really needed — never moves the page for no reason.
  const ensureRowVisible = useCallback((rowId) => {
    setTimeout(() => {
      if (FocusManager.getFocusedId() === rowId && FocusManager.getGroup() === 'player') {
        FocusManager.ensureVisible(rowId);
      }
    }, 60);
  }, []);

  const browseQueueFrom = useCallback((index) => {
    const currentIndex = queueIndexRef.current;
    const page = Math.floor((index - currentIndex) / QUEUE_PAGE_TRIGGER);
    const through = currentIndex + page * QUEUE_PAGE_TRIGGER;
    if (page < 1 || through <= queueBrowseThroughRef.current || queueExtendingRef.current || queueBuildingRef.current) return;
    queueBrowseThroughRef.current = through;
    void maybeExtendQueue({ force: true });
  }, [maybeExtendQueue]);

  const onQueueScroll = useCallback((event, scrollRef, offsetRef) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    FocusManager.trackScroll(scrollRef, offsetRef, event);
    if (contentOffset.y > 0 && contentSize && layoutMeasurement &&
        contentSize.height - contentOffset.y - layoutMeasurement.height < 200) {
      touchVisibleControls();
      browseQueueFrom(queueRef.current.length - QUEUE_EXTEND_THRESHOLD);
    }
  }, [touchVisibleControls, browseQueueFrom]);

  // variant 'grid': recommendation card below the cover (cover, title,
  // artist, duration; 4 per row wide, 2 bigger per row narrow).
  // variant 'list': compact row inside
  // the video HUD. Same press/focus behavior in both.
  const renderQueueItem = useCallback((track, index, queueScroll = scrollProps, variant = 'list') => (
    <Focusable
      key={track.id || index}
      id={`queue-item-${index}`}
      group="player"
      order={10 + index}
      style={variant === 'grid' ? [styles.queueCardWrap, recommendationColumns === 2 && styles.queueCardWrapNarrow] : undefined}
      {...queueScroll}
      onFocus={() => {
        touchVisibleControls();
        ensureRowVisible(`queue-item-${index}`);
        browseQueueFrom(index);
      }}
      onPress={() => playQueueTrackRef.current?.(track, index)}
    >
      {variant === 'grid' ? (
        <TouchableOpacity
          focusable={false}
          style={[styles.queueCard, index === queueIndex && styles.queueCardActive]}
          onPress={() => playQueueTrackRef.current?.(track, index)}
        >
          <View style={styles.queueCardArtwork}>
            <TrackArtwork
              uri={clipBreaker
                ? settledArtworkUrl(track, 'audio') || track.artworkUrl
                : track.artworkUrl}
              extraUris={track.artworkFallbackUrl || track.artworkUrl}
              videoId={track.videoId || track.id}
              style={styles.artwork}
              resizeMode="cover"
              squareCrop
              placeholderText="♪"
            />
          </View>
          <Text style={[styles.queueCardTitle, recommendationColumns === 2 && styles.queueCardTitleNarrow, index === queueIndex && styles.queueItemTitleActive]} numberOfLines={2}>
            {track.title}
          </Text>
          <Text style={[styles.queueCardArtist, recommendationColumns === 2 && styles.queueCardArtistNarrow]} numberOfLines={1}>{track.artist}</Text>
          {!!formatTrackDuration(track.duration) && (
            <Text style={styles.queueCardDuration} numberOfLines={1}>{formatTrackDuration(track.duration)}</Text>
          )}
        </TouchableOpacity>
      ) : (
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
      )}
    </Focusable>
  ), [queueIndex, recommendationColumns, scrollProps, clipBreaker,
    touchVisibleControls, ensureRowVisible, browseQueueFrom,
    playQueueTrackRef]);

  return {
    queue,
    queueSource,
    setQueueSource,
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
