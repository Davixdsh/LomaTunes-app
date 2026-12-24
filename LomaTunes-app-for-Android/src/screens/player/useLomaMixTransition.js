import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Animated, Image } from 'react-native';
import {
  artworkEventAccepted,
  artworkEventUriAccepted,
  artworkReadinessAfter,
  artworkSettled,
  createTransitionController,
  easeInOutProgress,
  initialArtworkReadiness,
  leadTransitionState,
  trackIdentity,
} from '../../utils/lomaMixTransition';
import { backdropArtworkUrl, buildArtworkCandidates } from '../../utils/artworkUrl';
import { trackStartDeferMs } from '../../utils/trackStartWork';
import { cancelFrame, interpolatedPosition, requestFrame } from '../../utils/playbackClock';
import { monotonicNowMs } from '../../services/diagnosticsService';
import {
  getPlayerSettings, onPlayerSettingsChange,
  TRANSITION_LEAD_DEFAULT_MS,
} from '../../services/playerSettingsService';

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
const signatureOf = track => [
  track?.artworkUrl || '', track?.artworkFallbackUrl || '',
].join('|');

export default function useLomaMixTransition(currentTrack, nextTrack, playback = {}) {
  // Progress lives in Animated.Values written directly per frame,
  // NOT React state: setState per frame re-rendered the whole
  // PlayerAudioView tree (lyrics, queue, controls) and RNW Fabric
  // only committed a few of those frames, so Davi saw the fade
  // pass through a few frames and land on the next track
  // (0.1.19Testing). Animated opacity bound only to the artwork
  // layers (cover + backdrop) updates those native views without
  // any React render; controls, lyrics and title never carry it.
  // The animated layer is always the top-painting one (Windows
  // preview/outgoing fade over the current, Android current fades
  // out over the preview -- see layerOpacities), the same
  // mechanism as the proven HUD opacity; the 0.1.5Testing failure
  // was animating a layer UNDER a Composition Image.
  const progressValue = useRef(new Animated.Value(0)).current;
  const leadValue = useRef(new Animated.Value(0)).current;
  const leadProgressRef = useRef(0);
  const setProgress = useCallback((value) => {
    progressValue.setValue(value);
  }, [progressValue]);
  const setLeadProgress = useCallback((value) => {
    leadProgressRef.current = value;
    leadValue.setValue(value);
  }, [leadValue]);
  const progressFrameRef = useRef(null);
  const stopProgressFrame = useCallback(() => {
    if (progressFrameRef.current != null) {
      cancelFrame(progressFrameRef.current);
      progressFrameRef.current = null;
    }
  }, []);
  const [preview, setPreview] = useState(null);
  const [leadMs, setLeadMs] = useState(TRANSITION_LEAD_DEFAULT_MS);
  const leadMsRef = useRef(TRANSITION_LEAD_DEFAULT_MS);
  leadMsRef.current = leadMs;
  const leadAnimationRef = useRef(null);
  const previewIdRef = useRef(null);
  const previewRef = useRef(null);
  useEffect(() => { previewRef.current = preview; }, [preview]);
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  useEffect(() => {
    let alive = true;
    getPlayerSettings().then(settings => {
      if (alive) setLeadMs(settings.transitionLeadMs);
    }).catch(() => {});
    const unsubscribe = onPlayerSettingsChange(settings => {
      setLeadMs(settings.transitionLeadMs);
    });
    return () => { alive = false; unsubscribe(); };
  }, []);
  const mountedRef = useRef(true);
  const readinessRef = useRef(new Map());
  const previousRef = useRef(currentTrack || null);
  const [outgoing, setOutgoing] = useState(null);

  const currentId = trackIdentity(currentTrack);
  const nextId = trackIdentity(nextTrack);
  const currentTrackRef = useRef(currentTrack);
  currentTrackRef.current = currentTrack;
  const nextTrackRef = useRef(nextTrack);
  nextTrackRef.current = nextTrack;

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
        stopProgressFrame();
        setProgress(0);
        const startedAt = monotonicNowMs();
        let stopped = false;
        const step = () => {
          if (stopped) return;
          const raw = (monotonicNowMs() - startedAt) / plan.durationMs;
          if (raw >= 1) {
            progressFrameRef.current = null;
            if (mountedRef.current) setProgress(1);
            onFinished();
            return;
          }
          if (mountedRef.current) setProgress(easeInOutProgress(raw));
          progressFrameRef.current = requestFrame(step);
        };
        progressFrameRef.current = requestFrame(step);
        return { stop: () => { stopped = true; stopProgressFrame(); } };
      },
      onOutgoingChange: track => {
        // Reset BEFORE mounting the outgoing layer: with progress at
        // its previous end value (1) the layer mounted transparent
        // and the incoming cover showed dry (Davi Testing video).
        if (track) setProgress(0);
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
      stopProgressFrame();
    };
  }, [controller, stopProgressFrame]);

  const markArtwork = useCallback((track, event) => {
    const id = trackIdentity(track);
    if (!id) return;
    const state = readinessFor(track);
    const next = artworkReadinessAfter(state, event);
    if (next !== state) {
      // No setState here: readiness is not rendered, and ticking a
      // re-render of the whole PlayerAudioView (lyrics included) on
      // every artwork/prefetch event stuttered the karaoke fill at
      // the start of a track (Davi Testing vs main 0.7.2).
      readinessRef.current.set(id, next);
    }
    if (artworkSettled(next)) controller.artworkSettled(id);
  }, [controller, readinessFor]);

  // Prepare the next track's artwork ahead of the change. Prefetch
  // state is recorded separately and never marks a layer ready.
  const nextSignature = signatureOf(nextTrack);
  useEffect(() => {
    // Quiet window: warming the next cover is not needed for the
    // first lyrics lines; defer it unless the track is nearly
    // over. Position-based, so a seek near the end is urgent.
    const clock = playbackRef.current.clockRef?.current;
    const durationMs = playbackRef.current.durationMs || 0;
    const positionMs = interpolatedPosition(
      clock, monotonicNowMs(), true, durationMs);
    const waitMs = trackStartDeferMs({
      startedAtMs: Date.now() - positionMs,
      nowMs: Date.now(),
      remainingMs: durationMs ? durationMs - positionMs : null,
    });
    if (waitMs > 0) {
      const timer = setTimeout(() => {
        // Re-run by nudging readiness: the effect body below is
        // idempotent (prefetch state guard), so simply call the
        // same warm-up through a state-free retry marker.
        warmNextArtworkRef.current?.();
      }, waitMs);
      return () => clearTimeout(timer);
    }
    return warmNextArtwork();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextId, nextSignature]);

  const warmNextArtwork = useCallback(() => {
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
    const requestedSignature = signatureOf(track);
    let cancelled = false;
    Promise.allSettled(uris.map(uri => Image.prefetch(uri))).then(results => {
      if (cancelled || !mountedRef.current) return;
      // Late prefetch for a superseded next-track artwork version
      // must not reset readiness of the current signature.
      if (trackIdentity(nextTrackRef.current) !== nextId ||
          signatureOf(nextTrackRef.current) !== requestedSignature) return;
      const ok = results.some(r => r.status === 'fulfilled' && r.value !== false);
      markArtwork(track, ok ? 'prefetch-done' : 'prefetch-failed');
    }).catch(() => { if (!cancelled) markArtwork(track, 'prefetch-failed'); });
    return () => { cancelled = true; };
  }, [nextId, markArtwork, readinessFor]);
  const warmNextArtworkRef = useRef(null);
  warmNextArtworkRef.current = warmNextArtwork;

  // Runs on every track object, but with NO cleanup: same-id
  // metadata/counterpart/cover updates only refresh the reference
  // the next transition will use as its outgoing layer; they never
  // stop a running animation or create a generation. Only a real
  // identity change transitions.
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
    if (!(leadMsRef.current > 0)) {
      controller.adoptTrack(track);
    } else if (previewIdRef.current === currentId) {
      // Natural end: lead fade already revealed this track.
      controller.adoptTrack(track);
    } else {
      controller.trackChanged(previous, track);
    }
    previousRef.current = track;
  }, [currentTrack, currentId, controller, readinessFor]);

  // Component events carry the exact URI that loaded/failed. A late
  // event from a previous track or a previous cover URL is not in
  // the current layer's candidate set and is discarded; cover and
  // backdrop validate against their own candidates independently.
  const markLayer = useCallback((track, layer, event, uri) => {
    if (!track) return;
    const id = track.videoId || track.id;
    const expected = layer === 'cover'
      ? buildArtworkCandidates(track.artworkUrl, id,
          track.artworkFallbackUrl, true)
      : buildArtworkCandidates(backdropArtworkUrl(track.artworkUrl), id,
          backdropArtworkUrl(track.artworkFallbackUrl), false);
    if (!artworkEventUriAccepted(uri, expected)) return;
    const state = readinessFor(track);
    if (!artworkEventAccepted(state, signatureOf(track))) return;
    markArtwork(track, event);
  }, [markArtwork, readinessFor]);
  const markIncoming = useCallback((layer, event, uri) => {
    markLayer(currentTrackRef.current, layer, event, uri);
  }, [markLayer]);
  // Hidden pre-rendered next layers prove drawable readiness before
  // the change (Image.prefetch is NYI on RNW), so the fade can start
  // immediately instead of holding the outgoing cover over new
  // title/controls while waiting.
  const markNext = useCallback((layer, event, uri) => {
    markLayer(nextTrackRef.current, layer, event, uri);
  }, [markLayer]);
  const onIncomingArtworkLoad = useCallback(
    uri => markIncoming('cover', 'cover-load', uri), [markIncoming]);
  const onIncomingArtworkError = useCallback(
    uri => markIncoming('cover', 'cover-error', uri), [markIncoming]);
  const onIncomingBackdropLoad = useCallback(
    uri => markIncoming('backdrop', 'backdrop-load', uri), [markIncoming]);
  const onIncomingBackdropError = useCallback(
    uri => markIncoming('backdrop', 'backdrop-error', uri), [markIncoming]);
  const onNextArtworkLoad = useCallback(
    uri => markNext('cover', 'cover-load', uri), [markNext]);
  // A hidden preload layer's error is NOT definitive failure: on
  // RNW an (almost) invisible image may error without ever being
  // decoded, and settling readiness on it faded straight to the
  // grey placeholder. Only the visible incoming layer's error (or
  // the bounded timeout) settles a layer as failed.
  const onNextArtworkError = useCallback(() => {}, []);
  const onNextBackdropLoad = useCallback(
    uri => markNext('backdrop', 'backdrop-load', uri), [markNext]);
  const onNextBackdropError = useCallback(() => {}, []);

  // Lead transition: inside the last leadMs of the track, reveal
  // the next cover/backdrop underneath while the current layers
  // fade out over the remaining time (TransitionPlan duration =
  // lead; future audio crossfade shares it). The preview layer
  // mounts only inside the window -- never a hidden preload layer
  // (that greyed the current cover on RNW). Pause freezes at the
  // position, seek back cancels, skip uses the outgoing fade,
  // natural end lands already revealed, flip/repeat never start
  // it (same identity / audio only via transitionPlaying).
  const stopLead = useCallback((reset) => {
    if (leadAnimationRef.current) {
      leadAnimationRef.current.stop();
      leadAnimationRef.current = null;
    }
    if (reset) {
      if (mountedRef.current) setLeadProgress(0);
      previewIdRef.current = null;
      if (mountedRef.current) setPreview(null);
    }
  }, []);
  // Turning the lead to 0 in Profile applies IMMEDIATELY (Davi
  // 0.1.6Testing: fade continued): cancel any in-flight lead/skip
  // fade and clear its layers; 0 means LomaMix off, not just no lead.
  useEffect(() => {
    if (leadMs > 0) return;
    stopLead(true);
    stopProgressFrame();
    if (mountedRef.current) { setProgress(0); setOutgoing(null); }
  }, [leadMs, stopLead, stopProgressFrame]);
  useEffect(() => {
    if (!(leadMs > 0) || !nextId || !currentId || nextId === currentId) {
      stopLead(true);
      return undefined;
    }
    // Preview mounts ONLY inside the lead window. Mounting it under
    // the current cover from track start made the NEXT cover paint
    // over the current one on RNW (Davi 0.1.16Testing: cover jumped
    // straight to the next track as soon as the track started), and
    // two extra large images (cover + blurred backdrop) composited
    // for the whole track while the karaoke froze and jumped ahead.
    // Inside the window the blend is layerOpacities' per-platform
    // assignment; before it, nothing extra is mounted at all.
    if (proofTimerRef.current) return undefined;
    if (!playback.isPlaying) {
      if (leadAnimationRef.current) {
        leadAnimationRef.current.stop();
        leadAnimationRef.current = null;
      }
      return undefined;
    }
    let cancelled = false;
    let timer = null;
    let frame = null;
    const tick = () => {
      if (cancelled || proofTimerRef.current) return;
      const clock = playbackRef.current.clockRef?.current;
      const positionMs = interpolatedPosition(
        clock, monotonicNowMs(), true, playbackRef.current.durationMs);
      const state = leadTransitionState({
        positionMs,
        durationMs: playbackRef.current.durationMs,
        leadMs,
        hasNext: Boolean(nextTrackRef.current),
      });
      if (state.phase === 'preload') {
        // Mount preview layers at progress 0 so cover/backdrop
        // images load before the fade; no visible change yet.
        if (previewIdRef.current !== nextId) {
          previewIdRef.current = nextId;
          if (mountedRef.current) { setPreview(nextTrackRef.current); setLeadProgress(0); }
        }
        timer = setTimeout(tick, 100);
        return;
      }
      if (state.phase === 'idle') {
        // Outside the lead window: no preview, no per-frame work.
        // A slow 250 ms check is enough to enter the window; the
        // old rAF loop ran the whole track competing with the
        // karaoke clock (lyrics froze, then jumped to the correct
        // position -- Davi 0.1.16Testing vs fluent main).
        if (previewIdRef.current !== null) {
          previewIdRef.current = null;
          if (mountedRef.current) { setPreview(null); setLeadProgress(0); }
        }
        timer = setTimeout(tick, 250);
        return;
      }
      if (previewIdRef.current !== nextId) {
        previewIdRef.current = nextId;
        if (mountedRef.current) setPreview(nextTrackRef.current);
      }
      if (mountedRef.current) {
        // Every frame, no threshold: writing an Animated.Value is
        // not a render, so there is nothing to save by skipping
        // small steps -- skipping them is what made the fade
        // visibly step instead of blend.
        setLeadProgress(easeInOutProgress(state.progress));
      }
      frame = requestFrame(tick);
    };
    tick();
    return () => {
      cancelled = true;
      if (timer != null) clearTimeout(timer);
      if (frame != null) cancelFrame(frame);
    };
  }, [playback.isPlaying, playback.durationMs, leadMs, nextId, currentId,
    stopLead]);
  // Track actually changed: if it is the revealed preview, land
  // already revealed (no outgoing fade); otherwise reset lead.
  const lastCurrentIdRef = useRef(currentId);
  useEffect(() => {
    if (lastCurrentIdRef.current === currentId) return;
    const wasPreview = previewIdRef.current === currentId;
    lastCurrentIdRef.current = currentId;
    stopLead(true);
    if (wasPreview) { stopProgressFrame(); setProgress(0); }
  }, [currentId, stopLead, stopProgressFrame]);

  // Testing proof (CI frame-sequence gate): reveal a synthetic
  // contrasting cover through the exact lead layers/opacities over
  // 4.8 s (CI screenshots take ~660 ms each), so screenshots can
  // prove an intermediate blend paints
  // even when CI playback/queue cannot advance a real track.
  const proofTimerRef = useRef(null);
  const startProof = useCallback(() => {
    console.log('[LOMAMIX PROOF] start requested');
    if (proofTimerRef.current) return;
    // The real next-track preview is mounted underneath from track
    // start (Davi's design), so the proof temporarily replaces it
    // and restores it afterwards instead of refusing to run.
    const previousPreviewId = previewIdRef.current;
    const previousPreview = previewRef.current;
    // A stuck outgoing (skip) layer forces current opacity to 1 in
    // layerOpacities, which would make the proof invisible; clear it.
    stopProgressFrame();
    setProgress(0);
    setOutgoing(null);
    const sameArtwork = previousPreview &&
      previousPreview.artworkUrl &&
      previousPreview.artworkUrl === previousRef.current?.artworkUrl;
    console.log('[LOMAMIX PROOF] preview=' +
      (previousPreviewId || 'none') + ' sameArtwork=' + Boolean(sameArtwork));
    // Prefer revealing the REAL next preview (already mounted and
    // loaded underneath): swapping in a synthetic cover mounts a
    // new image that paints over the current layer on RNW, turning
    // the proof into an instant swap with no blend frame.
    if (!previousPreview || sameArtwork) {
      previewIdRef.current = '__lomamix_proof__';
      setPreview({
        videoId: '__lomamix_proof__',
        artworkUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      });
    }
    const startedAt = monotonicNowMs();
    proofTimerRef.current = setInterval(() => {
      const raw = (monotonicNowMs() - startedAt) / 4800;
      if (raw >= 1) {
        clearInterval(proofTimerRef.current);
        proofTimerRef.current = null;
        previewIdRef.current = previousPreviewId;
        if (mountedRef.current) {
          setLeadProgress(0);
          setPreview(previousPreview);
        }
        return;
      }
      if (mountedRef.current) setLeadProgress(easeInOutProgress(raw));
      if (Math.round(raw * 10) !== Math.round((raw - 0.01) * 10)) {
        console.log('[LOMAMIX PROOF] progress=' + raw.toFixed(2));
      }
    }, 50);
  }, [stopProgressFrame]);
  useEffect(() => () => {
    if (proofTimerRef.current) clearInterval(proofTimerRef.current);
  }, []);

  return {
    outgoing,
    preview,
    startProof,
    progressValue,
    leadValue,
    onIncomingArtworkLoad,
    onIncomingArtworkError,
    onIncomingBackdropLoad,
    onIncomingBackdropError,
    onNextArtworkLoad,
    onNextArtworkError,
    onNextBackdropLoad,
    onNextBackdropError,
  };
}
