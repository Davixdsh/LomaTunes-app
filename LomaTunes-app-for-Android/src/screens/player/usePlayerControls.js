import { useState, useEffect, useCallback, useRef } from 'react';
import { Animated } from 'react-native';

import FocusManager from '../../native/FocusManager';

const HUD_TIMEOUT_MS = 3500;

/**
 * Player controls/HUD: control visibility with an auto-hide timer,
 * "Adicionar à playlist" and preferences windows, lyrics mode
 * visibility and internal BACK (RemoteControlProvider).
 *
 * The state and its mirrored refs live together here (e.g. controlsVisible
 * and controlsVisibleRef). It receives only stable refs and the isPlaying
 * value, so the callbacks keep the same identity/dependencies as the original.
 */
export default function usePlayerControls({ isLoadingRef, mediaTypeRef, currentTrackRef, isPlayingRef, isPlaying, playerSettingsMenuVisibleRef }) {
  const [controlsVisible, setControlsVisible] = useState(true);
  const [showAddToPlaylist, setShowAddToPlaylist] = useState(false);
  const [showMusicPreferences, setShowMusicPreferences] = useState(false);
  const [lyricsVisible, setLyricsVisible] = useState(false);
  const controlsVisibleRef = useRef(true);
  const controlsTimerRef = useRef(null);
  const showAddToPlaylistRef = useRef(false);
  const showMusicPreferencesRef = useRef(false);
  const lyricsVisibleRef = useRef(false);
  const visibilityChangedAtRef = useRef(0);
  const hudOpacity = useRef(new Animated.Value(1)).current;

  const clearControlsTimer = useCallback(() => {
    if (controlsTimerRef.current) {
      clearTimeout(controlsTimerRef.current);
      controlsTimerRef.current = null;
    }
  }, []);

  const hideControls = useCallback(() => {
    if (!controlsVisibleRef.current) return;
    if (isLoadingRef.current || showMusicPreferencesRef.current || showAddToPlaylistRef.current || playerSettingsMenuVisibleRef?.current) return;
    controlsVisibleRef.current = false;
    Animated.timing(hudOpacity, {
      toValue: 0,
      duration: 180,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (playerSettingsMenuVisibleRef?.current) {
        // The menu opened during the fade: the HUD stays, and
        // lyrics must not turn on behind the menu.
        controlsVisibleRef.current = true;
        hudOpacity.setValue(1);
        setControlsVisible(true);
        return;
      }
      if (finished && !controlsVisibleRef.current) {
        setControlsVisible(false);
        const showLyrics = mediaTypeRef.current !== 'video';
        visibilityChangedAtRef.current = Date.now();
        lyricsVisibleRef.current = showLyrics;
        setLyricsVisible(showLyrics);
      }
    });
  }, [hudOpacity]);

  const restartControlsTimer = useCallback(() => {
    clearControlsTimer();
    if (!controlsVisibleRef.current) return; // lyrics mode: promotion never re-arms HUD
    if (!currentTrackRef.current || !isPlayingRef.current || showMusicPreferencesRef.current || showAddToPlaylistRef.current || playerSettingsMenuVisibleRef?.current) return;
    controlsTimerRef.current = setTimeout(hideControls, HUD_TIMEOUT_MS);
  }, [clearControlsTimer, hideControls]);

  const showControls = useCallback(() => {
    visibilityChangedAtRef.current = Date.now();
    clearControlsTimer();
    lyricsVisibleRef.current = false; setLyricsVisible(false);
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

  useEffect(() => {
    if (isPlaying && controlsVisible) restartControlsTimer();
    else if (!isPlaying) clearControlsTimer();
  }, [isPlaying, controlsVisible, restartControlsTimer, clearControlsTimer]);

  // Real interaction (button, click, scroll, focus): lyrics leave the
  // screen and the idle timer restarts, so lyrics only come back after
  // the user stops touching the Player. Pointer MOVE is not wired to
  // this anywhere -- moving the mouse alone never hides the lyrics.
  const touchVisibleControls = useCallback((source) => {
    // The layout shift when lyrics/controls swap can fire a scroll
    // event by itself; that is not the user exploring.
    if (source === 'scroll' && Date.now() - visibilityChangedAtRef.current < 800) return;
    // Focus landing is not the user waking the HUD: when controls
    // hide, focus falls onto the lyrics panel / artist link, whose
    // onFocus used to re-show controls -- apaga/acende loop on the
    // TiVo and lyrics never stayed. Back/touch/OK still wake.
    if (source === 'focus' && !controlsVisibleRef.current) return;
    if (!controlsVisibleRef.current) {
      if (lyricsVisibleRef.current) showControls();
      return;
    }
    if (lyricsVisibleRef.current) {
      lyricsVisibleRef.current = false;
      setLyricsVisible(false);
    }
    restartControlsTimer();
  }, [restartControlsTimer, showControls]);

  // ---------------------------------------------------------------------------
  // "Adicionar à playlist" window (replaces the mute button)
  // ---------------------------------------------------------------------------

  const closeAddToPlaylist = useCallback(() => {
    showAddToPlaylistRef.current = false;
    setShowAddToPlaylist(false);
    // Ensure the controls appear to receive focus back.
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
    // The controls return with focus restored (play/pause).
    showControls();
  }, [showControls]);

  // Consumed by RemoteControlProvider on BACK: closes only the Player's
  // internal window/mode (playlist → lyrics) without leaving the screen.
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
