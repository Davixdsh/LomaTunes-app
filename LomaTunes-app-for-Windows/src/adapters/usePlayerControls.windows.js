import { useState, useEffect, useCallback, useRef } from 'react';
import { Animated } from 'react-native';

import FocusManager from '../../../LomaTunes-app-for-Android/src/native/FocusManager';
import {getPlayerSession} from './expo-av.windows';

const HUD_TIMEOUT_MS = 3500;

/**
 * Windows adaptation of the shared Android player-controls hook.
 *
 * The visual contract is intentionally identical: same HUD, lyrics mode,
 * playlist/preferences windows and BACK behaviour. Two Windows-only guards
 * differ because shared JS can briefly hold an optimistic isPlaying value
 * while MediaPlayer is still opening/buffering:
 *  1. the HUD may auto-hide only after the native session is really in the
 *     playing state and its position has advanced;
 *  2. opacity uses the JS Animated driver and always settles visible when
 *     controls are shown, so a native-driver hiccup cannot leave an
 *     invisible-but-mounted control tree over the blurred artwork.
 */
export default function usePlayerControls({ isLoadingRef, mediaTypeRef, currentTrackRef, isPlayingRef, isPlaying }) {
  const [controlsVisible, setControlsVisible] = useState(true);
  const [showAddToPlaylist, setShowAddToPlaylist] = useState(false);
  const [showMusicPreferences, setShowMusicPreferences] = useState(false);
  const [lyricsVisible, setLyricsVisible] = useState(false);
  const controlsVisibleRef = useRef(true);
  const controlsTimerRef = useRef(null);
  const showAddToPlaylistRef = useRef(false);
  const showMusicPreferencesRef = useRef(false);
  const lyricsVisibleRef = useRef(false);
  const hudOpacity = useRef(new Animated.Value(1)).current;

  const clearControlsTimer = useCallback(() => {
    if (controlsTimerRef.current) {
      clearTimeout(controlsTimerRef.current);
      controlsTimerRef.current = null;
    }
  }, []);

  const hideControls = useCallback((expected) => {
    const session = getPlayerSession();
    const reallyPlaying = session.state === 'playing' && !session.error;
    const advanced = !expected ||
      (session.generation === expected.generation &&
       session.positionMs >= expected.positionMs + 500);
    if (isLoadingRef.current || !reallyPlaying || !advanced ||
        showMusicPreferencesRef.current || showAddToPlaylistRef.current) {
      // Loading, paused, buffering, error and a stalled "playing" state all
      // keep the shared Android controls reachable. Re-check shortly while
      // the shared screen still believes playback is active; this is one
      // 1s timer, not status polling.
      if (currentTrackRef.current && isPlayingRef.current &&
          !showMusicPreferencesRef.current && !showAddToPlaylistRef.current) {
        clearControlsTimer();
        const nextExpected = expected && session.generation !== expected.generation
          ? {generation: session.generation, positionMs: session.positionMs}
          : expected;
        controlsTimerRef.current = setTimeout(() => hideControls(nextExpected), 1000);
      }
      return;
    }
    controlsVisibleRef.current = false;
    Animated.timing(hudOpacity, {
      toValue: 0,
      duration: 180,
      useNativeDriver: false,
    }).start(({ finished }) => {
      if (finished && !controlsVisibleRef.current) {
        setControlsVisible(false);
        const showLyrics = mediaTypeRef.current !== 'video';
        lyricsVisibleRef.current = showLyrics;
        setLyricsVisible(showLyrics);
      } else if (!controlsVisibleRef.current) {
        // Never strand the user with opacity 0 but controls still mounted.
        controlsVisibleRef.current = true;
        hudOpacity.setValue(1);
        setControlsVisible(true);
      }
    });
  }, [clearControlsTimer, hudOpacity]);

  const restartControlsTimer = useCallback(() => {
    clearControlsTimer();
    if (!currentTrackRef.current || !isPlayingRef.current || showMusicPreferencesRef.current || showAddToPlaylistRef.current) return;
    const session = getPlayerSession();
    const expected = {generation: session.generation, positionMs: session.positionMs};
    controlsTimerRef.current = setTimeout(() => hideControls(expected), HUD_TIMEOUT_MS);
  }, [clearControlsTimer, hideControls]);

  const showControls = useCallback(() => {
    clearControlsTimer();
    lyricsVisibleRef.current = false; setLyricsVisible(false);
    controlsVisibleRef.current = true;
    setControlsVisible(true);
    hudOpacity.stopAnimation();
    hudOpacity.setValue(0);
    Animated.timing(hudOpacity, {
      toValue: 1,
      duration: 180,
      useNativeDriver: false,
    }).start(() => {
      if (controlsVisibleRef.current) hudOpacity.setValue(1);
    });
    restartControlsTimer();
  }, [clearControlsTimer, hudOpacity, restartControlsTimer]);

  useEffect(() => {
    if (isPlaying && controlsVisible) restartControlsTimer();
    else if (!isPlaying) clearControlsTimer();
  }, [isPlaying, controlsVisible, restartControlsTimer, clearControlsTimer]);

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

  const closeLyrics = useCallback(() => {
    if (!lyricsVisibleRef.current) return;
    lyricsVisibleRef.current = false;
    setLyricsVisible(false);
    // Os controles voltam com o foco restaurado (play/pause).
    showControls();
  }, [showControls]);

  // Consumido pelo RemoteControlProvider no BACK: fecha apenas a janela/modo
  // interno do Player (playlist → letras) sem sair da tela.
  const requestBack = useCallback(() => {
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
  }, [closeAddToPlaylist, closeLyrics, closeMusicPreferences]);

  useEffect(() => {
    if (!controlsVisible) return undefined;
    const timer = setTimeout(() => {
      if (FocusManager.getGroup() === 'player') FocusManager.focus('player-play-pause');
    }, 0);
    return () => clearTimeout(timer);
  }, [controlsVisible]);

  return {
    controlsVisible,
    setControlsVisible,
    controlsVisibleRef,
    hudOpacity,
    showAddToPlaylist,
    setShowAddToPlaylist,
    showAddToPlaylistRef,
    showMusicPreferences,
    setShowMusicPreferences,
    showMusicPreferencesRef,
    lyricsVisible,
    setLyricsVisible,
    lyricsVisibleRef,
    clearControlsTimer,
    hideControls,
    restartControlsTimer,
    showControls,
    touchVisibleControls,
    openAddToPlaylist,
    closeAddToPlaylist,
    openMusicPreferences,
    closeMusicPreferences,
    closeLyrics,
    requestBack,
  };
}
