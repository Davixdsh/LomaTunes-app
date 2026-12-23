import { useEffect, useRef, useState } from 'react';
import { Animated, Easing } from 'react-native';
import {
  createTransitionPlan,
  shouldTransition,
  trackIdentity,
} from '../../utils/lomaMixTransition';

/**
 * LomaMix stage 1: cover + backdrop crossfade on real track change.
 *
 * Keeps the outgoing track mounted as the foreground layer while the
 * incoming track is already loaded behind it; one Animated progress
 * drives both layers so cover and backdrop stay in sync. A flip
 * between audio and the official videoclip keeps the same track
 * identity and never starts a transition.
 */
export default function useLomaMixTransition(currentTrack) {
  const progress = useRef(new Animated.Value(1)).current;
  const generationRef = useRef(0);
  const previousRef = useRef(currentTrack || null);
  const [outgoing, setOutgoing] = useState(null);

  useEffect(() => {
    const previous = previousRef.current;
    if (!shouldTransition(previous, currentTrack)) {
      if (trackIdentity(currentTrack)) previousRef.current = currentTrack;
      return undefined;
    }
    generationRef.current += 1;
    const plan = createTransitionPlan(previous, currentTrack, generationRef.current);
    previousRef.current = currentTrack;
    setOutgoing(previous);
    progress.stopAnimation();
    progress.setValue(0);
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: plan.durationMs,
      easing: Easing.inOut(Easing.ease),
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished && generationRef.current === plan.generation) {
        setOutgoing(null);
      }
    });
    return () => animation.stop();
  }, [currentTrack, progress]);

  return { outgoing, progress };
}
