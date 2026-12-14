import { useState, useEffect, useCallback, useRef } from 'react';
import { Animated } from 'react-native';

import FocusManager from '../../native/FocusManager';

const HUD_TIMEOUT_MS = 3500;

/**
 * Controles/HUD do Player: visibilidade dos controles com timer de
 * esconder automático, janelas "Adicionar à playlist" e preferências,
 * visibilidade do modo letras e BACK interno (RemoteControlProvider).
 *
 * O estado e seus refs espelhados vivem juntos aqui (ex.: controlsVisible
 * e controlsVisibleRef). Recebe apenas refs estáveis e o valor isPlaying,
 * para os callbacks manterem a mesma identidade/dependências do original.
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

  const hideControls = useCallback(() => {
    if (isLoadingRef.current || showMusicPreferencesRef.current || showAddToPlaylistRef.current) return;
    controlsVisibleRef.current = false;
    Animated.timing(hudOpacity, {
      toValue: 0,
      duration: 180,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && !controlsVisibleRef.current) {
        setControlsVisible(false);
        const showLyrics = mediaTypeRef.current !== 'video';
        lyricsVisibleRef.current = showLyrics;
        setLyricsVisible(showLyrics);
      }
    });
  }, [hudOpacity]);

  const restartControlsTimer = useCallback(() => {
    clearControlsTimer();
    if (!currentTrackRef.current || !isPlayingRef.current || showMusicPreferencesRef.current || showAddToPlaylistRef.current) return;
    controlsTimerRef.current = setTimeout(hideControls, HUD_TIMEOUT_MS);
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
      useNativeDriver: true,
    }).start();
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
