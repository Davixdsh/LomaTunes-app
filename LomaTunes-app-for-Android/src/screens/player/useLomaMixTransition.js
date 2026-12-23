import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Animated, Easing, Image } from 'react-native';
import {
  artworkReadinessAfter,
  artworkSettled,
  createTransitionController,
  initialArtworkReadiness,
  trackIdentity,
} from '../../utils/lomaMixTransition';
import { backdropArtworkUrl, buildArtworkCandidates } from '../../utils/artworkUrl';

/**
 * LomaMix stage 1: cover + backdrop crossfade on real track change,
 * shared by Android and the Windows adapter.
 *
 * Identity vs metadata (Davi review 2026-12-23): the transition
 * effect depends only on the track identity string, never on the
 * whole currentTrack object. Title/artist/counterpart/cover-URL
 * updates for the same id therefore cannot clean up or stop a
 * running animation; the explicit animation + generation live in
 * the pure controller. Final cleanup is animation end or unmount.
 *
 * Prefetch vs drawable: Image.prefetch only warms a cache. On React
 * Native Windows 0.85.4 it is NYI and resolves true without
 * downloading, so its success proves nothing and its absence is not
 * failure. Cover and backdrop each prove readiness through their
 * rendered TrackArtwork onLoad/onError; the outgoing layer holds
 * opaque until both settle or the 1500 ms wait expires, then fades
 * with the fallback. Playback is never blocked by artwork.
 */
export default function useLomaMixTransition(currentTrack, nextTrack) {
  const progress = useRef(new Animated.Value(1)).current;
  const mountedRef = useRef(true);
  const readinessRef = useRef(new Map());
  const previousRef = useRef(currentTrack || null);
  const [outgoing, setOutgoing] = useState(null);
  const [, setReadinessTick] = useState(0);

  const currentId = trackIdentity(currentTrack);
  const nextId = trackIdentity(nextTrack);
  const currentTrackRef = useRef(currentTrack);
  currentTrackRef.current = currentTrack;
  const nextTrackRef = useRef(nextTrack);
  nextTrackRef.current = nextTrack;

  const signatureOf = track => [
    track?.artworkUrl || '', track?.artworkFallbackUrl || '',
  ].join('|');

  const readinessFor = useCallback((track) => {
    const id = trackIdentity(track);
    if (!id) return null;
    const signature = signatureOf(track);
    let state = readinessRef.current.get(id);
    if (!state || state.signature !== signature) {
      // New artwork URL for the same track: component proof from the
      // old URL does not cover the new image.
      state = initialArtworkReadiness(signature);
      readinessRef.current.set(id, state);
    }
    return state;
  }, []);

  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    controllerRef.current = createTransitionController({
      startAnimation: (plan, onFinished) => {
        progress.stopAnimation();
        progress.setValue(0);
        const animation = Animated.timing(progress, {
          toValue: 1,
          duration: plan.durationMs,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        });
        animation.start(({ finished }) => { if (finished) onFinished(); });
        return animation;
      },
      onOutgoingChange: track => {
        if (mountedRef.current) setOutgoing(track);
      },
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      isArtworkSettled: id => artworkSettled(readinessRef.current.get(id)),
      onWaitTimeout: plan => {
        const state = readinessRef.current.get(plan.incomingTrackId);
        if (state) {
          readinessRef.current.set(plan.incomingTrackId,
            artworkReadinessAfter(state, 'timeout'));
        }
      },
    });
  }
  const controller = controllerRef.current;

  // Unmount only: stop animation/timer, block later setState.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controller.dispose();
      progress.stopAnimation();
    };
  }, [controller, progress]);

  const markArtwork = useCallback((track, event) => {
    const id = trackIdentity(track);
    if (!id) return;
    const state = readinessFor(track);
    const next = artworkReadinessAfter(state, event);
    if (next !== state) {
      readinessRef.current.set(id, next);
      if (mountedRef.current) setReadinessTick(tick => tick + 1);
    }
    if (artworkSettled(next)) controller.artworkSettled(id);
  }, [controller, readinessFor]);

  // Prepare the next track's artwork ahead of the change. Prefetch
  // state is recorded separately and never marks a layer ready.
  const nextSignature = signatureOf(nextTrack);
  useEffect(() => {
    const track = nextTrackRef.current;
    if (!nextId || !track) return undefined;
    const state = readinessFor(track);
    if (state.prefetch === 'started' || state.prefetch === 'done') {
      return undefined;
    }
    const candidates = buildArtworkCandidates(
      track.artworkUrl, track.videoId || track.id,
      track.artworkFallbackUrl, true);
    const backdrop = backdropArtworkUrl(track.artworkUrl);
    const uris = [...new Set([...candidates.slice(0, 2), backdrop].filter(
      uri => typeof uri === 'string' && /^https?:/i.test(uri)))];
    if (!uris.length || typeof Image.prefetch !== 'function') {
      // Unavailable prefetch is not image failure: wait for the
      // rendered components or the bounded timeout.
      markArtwork(track, 'prefetch-unavailable');
      return undefined;
    }
    markArtwork(track, 'prefetch-start');
    let cancelled = false;
    Promise.allSettled(uris.map(uri => Image.prefetch(uri))).then(results => {
      if (cancelled || !mountedRef.current) return;
      const ok = results.some(r => r.status === 'fulfilled' && r.value !== false);
      markArtwork(track, ok ? 'prefetch-done' : 'prefetch-failed');
    }).catch(() => { if (!cancelled) markArtwork(track, 'prefetch-failed'); });
    return () => { cancelled = true; };
  }, [nextId, nextSignature, markArtwork, readinessFor]);

  // Identity change only. Metadata object identity is deliberately
  // not a dependency, so same-id updates cannot interrupt the fade.
  useLayoutEffect(() => {
    const track = currentTrackRef.current;
    const previous = previousRef.current;
    if (trackIdentity(previous) === currentId) {
      if (currentId) {
        previousRef.current = track;
        controller.metadataUpdated(track);
      }
      return;
    }
    readinessFor(track);
    controller.trackChanged(previous, track);
    previousRef.current = track;
  }, [currentId, controller, readinessFor]);

  const onIncomingArtworkLoad = useCallback(
    () => markArtwork(currentTrackRef.current, 'cover-load'), [markArtwork]);
  const onIncomingArtworkError = useCallback(
    () => markArtwork(currentTrackRef.current, 'cover-error'), [markArtwork]);
  const onIncomingBackdropLoad = useCallback(
    () => markArtwork(currentTrackRef.current, 'backdrop-load'), [markArtwork]);
  const onIncomingBackdropError = useCallback(
    () => markArtwork(currentTrackRef.current, 'backdrop-error'), [markArtwork]);

  return {
    outgoing,
    progress,
    onIncomingArtworkLoad,
    onIncomingArtworkError,
    onIncomingBackdropLoad,
    onIncomingBackdropError,
  };
}
