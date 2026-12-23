import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Animated, Easing, Image } from 'react-native';
import {
  createTransitionPlan,
  isCurrentGeneration,
  LOMAMIX_INCOMING_WAIT_MS,
  readinessAfter,
  shouldTransition,
  trackIdentity,
  transitionAction,
} from '../../utils/lomaMixTransition';
import { backdropArtworkUrl, buildArtworkCandidates } from '../../utils/artworkUrl';

/**
 * LomaMix stage 1 (corrective review): cover + backdrop crossfade on
 * real track change, shared by Android and the Windows adapter.
 *
 * - useLayoutEffect, not useEffect: the outgoing layer is committed
 *   before paint, so the incoming cover never flashes for one frame
 *   before the old layer covers it.
 * - The next queue track's artwork is prepared ahead of the change
 *   with Image.prefetch, guarded: RN Android supports it, RN Windows
 *   may settle differently, so failure only marks readiness 'failed'
 *   and the rendered incoming layer's onLoad is the drawable proof.
 *   HTTP cache alone is never assumed drawable.
 * - If the incoming cover is still pending at the change, the
 *   outgoing layer stays opaque until onLoad/onError or a bounded
 *   wait, then fades with whatever fallback is rendered. Playback is
 *   never blocked by artwork.
 * - Rapid changes interrupt: generation increments, the previous
 *   animation stops, and only the current generation may clear the
 *   outgoing layer. Same-track metadata/cover-resolution updates
 *   refresh the remembered track without transitioning (flip-safe).
 */
export default function useLomaMixTransition(currentTrack, nextTrack) {
  const progress = useRef(new Animated.Value(1)).current;
  const generationRef = useRef(0);
  const previousRef = useRef(currentTrack || null);
  const readinessRef = useRef(new Map());
  const mountedRef = useRef(true);
  const waitTimerRef = useRef(null);
  const waitingPlanRef = useRef(null);
  const [outgoing, setOutgoing] = useState(null);
  const [, setReadinessTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (waitTimerRef.current) clearTimeout(waitTimerRef.current);
      progress.stopAnimation();
    };
  }, [progress]);

  const markReadiness = useCallback((track, event) => {
    const id = trackIdentity(track);
    if (!id) return;
    const next = readinessAfter(readinessRef.current.get(id), event);
    if (readinessRef.current.get(id) !== next) {
      readinessRef.current.set(id, next);
      if (mountedRef.current) setReadinessTick(tick => tick + 1);
    }
  }, []);

  // Prepare the next track's cover + backdrop before it becomes
  // current, whenever the queue already knows it.
  useEffect(() => {
    const id = trackIdentity(nextTrack);
    if (!id || readinessRef.current.has(id)) return undefined;
    readinessRef.current.set(id, 'pending');
    const candidates = buildArtworkCandidates(
      nextTrack.artworkUrl, nextTrack.videoId || nextTrack.id,
      nextTrack.artworkFallbackUrl, true);
    const backdrop = backdropArtworkUrl(nextTrack.artworkUrl);
    const uris = [...new Set([...candidates.slice(0, 2), backdrop].filter(
      uri => typeof uri === 'string' && /^https?:/i.test(uri)))];
    if (!uris.length || typeof Image.prefetch !== 'function') {
      markReadiness(nextTrack, 'error');
      return undefined;
    }
    let cancelled = false;
    Promise.allSettled(uris.map(uri => Image.prefetch(uri))).then(results => {
      if (cancelled || !mountedRef.current) return;
      const ok = results.some(r => r.status === 'fulfilled' && r.value !== false);
      markReadiness(nextTrack, ok ? 'load' : 'error');
    }).catch(() => { if (!cancelled) markReadiness(nextTrack, 'error'); });
    return () => { cancelled = true; };
  }, [nextTrack, markReadiness]);

  const startFade = useCallback((plan) => {
    waitingPlanRef.current = null;
    progress.stopAnimation();
    progress.setValue(0);
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: plan.durationMs,
      easing: Easing.inOut(Easing.ease),
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished && mountedRef.current &&
          isCurrentGeneration(plan, generationRef.current)) {
        setOutgoing(null);
      }
    });
    return animation;
  }, [progress]);

  useLayoutEffect(() => {
    const previous = previousRef.current;
    if (!shouldTransition(previous, currentTrack)) {
      // First track, flip, or same-track metadata/resolution update:
      // remember the freshest object, never transition.
      if (trackIdentity(currentTrack)) previousRef.current = currentTrack;
      return undefined;
    }
    generationRef.current += 1;
    const plan = createTransitionPlan(previous, currentTrack, generationRef.current);
    previousRef.current = currentTrack;
    setOutgoing(previous);
    progress.stopAnimation();
    progress.setValue(0);
    if (waitTimerRef.current) clearTimeout(waitTimerRef.current);

    const readiness = readinessRef.current.get(trackIdentity(currentTrack)) || 'unknown';
    if (transitionAction(previous, currentTrack, readiness) === 'fade') {
      const animation = startFade(plan);
      return () => animation.stop();
    }
    // Incoming artwork pending: hold the outgoing layer opaque until
    // the rendered incoming cover reports load/error or the bounded
    // wait expires, then fade with the fallback.
    waitingPlanRef.current = plan;
    waitTimerRef.current = setTimeout(() => {
      if (!mountedRef.current ||
          !isCurrentGeneration(plan, generationRef.current)) return;
      markReadiness(currentTrack, 'timeout');
      startFade(plan);
    }, LOMAMIX_INCOMING_WAIT_MS);
    return undefined;
  }, [currentTrack, progress, startFade, markReadiness]);

  // A waited-on incoming cover became ready/failed: fade now.
  const currentReadiness = readinessRef.current.get(trackIdentity(currentTrack));
  useLayoutEffect(() => {
    const plan = waitingPlanRef.current;
    if (!plan || !currentReadiness || currentReadiness === 'pending') return;
    if (!isCurrentGeneration(plan, generationRef.current)) return;
    if (waitTimerRef.current) clearTimeout(waitTimerRef.current);
    startFade(plan);
  }, [currentReadiness, startFade]);

  const onIncomingArtworkLoad = useCallback(
    () => markReadiness(currentTrack, 'load'), [currentTrack, markReadiness]);
  const onIncomingArtworkError = useCallback(
    () => markReadiness(currentTrack, 'error'), [currentTrack, markReadiness]);

  return { outgoing, progress, onIncomingArtworkLoad, onIncomingArtworkError };
}
