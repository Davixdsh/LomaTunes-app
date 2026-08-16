import React, { useEffect, useRef, useCallback } from 'react';
import RemoteControlManager from '../native/RemoteControlManager';
import FocusManager from '../native/FocusManager';
import { pauseAudio, resumeAudio, stopAudio, getPlaybackStatus } from '../services/mediaService';

function routeToFocusGroup(routeName) {
  if (!routeName || routeName === 'Main') return 'home';
  return routeName.toLowerCase();
}

export default function RemoteControlProvider({ navigation, routeName }) {
  const navigationRef = useRef(navigation);

  useEffect(() => {
    navigationRef.current = navigation;
  }, [navigation]);

  // A barra superior permanece alcançável a partir de qualquer tela; grupos
  // de telas inativas ficam fora do cálculo e não causam saltos.
  useEffect(() => {
    const group = routeToFocusGroup(routeName);
    const groups = group === 'auth' ? ['auth'] : [group, 'default'];
    // As telas registram seus elementos em effects. O próximo tick também
    // cobre a troca de tab antes de o primeiro item ser medido.
    const timer = setTimeout(() => FocusManager.setActiveGroups(groups, group), 0);
    return () => clearTimeout(timer);
  }, [routeName]);

  const getPlayerControls = useCallback(() => global.__playerControls || {}, []);

  const notifyPlayerInteraction = useCallback(() => {
    if (routeName !== 'Player') return;
    const controls = getPlayerControls();
    if (controls.isControlsVisible?.()) controls.touchControls?.();
  }, [getPlayerControls, routeName]);

  const handleUp = useCallback(() => {
    notifyPlayerInteraction();
    return FocusManager.moveFocus('UP');
  }, [notifyPlayerInteraction]);
  const handleDown = useCallback(() => {
    notifyPlayerInteraction();
    return FocusManager.moveFocus('DOWN');
  }, [notifyPlayerInteraction]);
  const handleLeft = useCallback(() => {
    notifyPlayerInteraction();
    return FocusManager.moveFocus('LEFT');
  }, [notifyPlayerInteraction]);
  const handleRight = useCallback(() => {
    notifyPlayerInteraction();
    return FocusManager.moveFocus('RIGHT');
  }, [notifyPlayerInteraction]);
  const handleOk = useCallback(() => {
    if (routeName === 'Player') {
      const controls = getPlayerControls();
      if (controls.isControlsVisible && !controls.isControlsVisible()) {
        controls.revealControls?.();
        return true;
      }
      controls.touchControls?.();
    }
    return FocusManager.selectFocused();
  }, [getPlayerControls, routeName]);

  const handleBack = useCallback(() => {
    // BACK é navegação de rota, não navegação no histórico de foco. O histórico
    // interno é reservado para APIs explícitas e não deve consumir o comando.
    if (navigationRef.current?.canGoBack()) {
      navigationRef.current.goBack();
    }
  }, []);

  const handlePlayPause = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.togglePlayPause) {
      controls.togglePlayPause();
      return;
    }
    // Sem a tela Player montada (áudio tocando em segundo plano), controlar a
    // instância global de áudio diretamente.
    const status = getPlaybackStatus();
    if (status.isLoaded) {
      if (status.isPlaying) pauseAudio();
      else resumeAudio();
    }
  }, [getPlayerControls]);

  const handleNext = useCallback(() => {
    getPlayerControls().next?.();
  }, [getPlayerControls]);

  const handlePrevious = useCallback(() => {
    getPlayerControls().previous?.();
  }, [getPlayerControls]);

  const handleStop = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.stop) controls.stop();
    else if (controls.togglePlayPause) controls.togglePlayPause();
    else stopAudio();
  }, [getPlayerControls]);

  useEffect(() => {
    FocusManager.setEnabled(true);
    RemoteControlManager.init();

    const unsubscribers = [
      RemoteControlManager.on('UP', handleUp),
      RemoteControlManager.on('DOWN', handleDown),
      RemoteControlManager.on('LEFT', handleLeft),
      RemoteControlManager.on('RIGHT', handleRight),
      RemoteControlManager.on('OK', handleOk),
      RemoteControlManager.on('BACK', handleBack),
      RemoteControlManager.on('PLAY_PAUSE', handlePlayPause),
      RemoteControlManager.on('PLAY', handlePlayPause),
      RemoteControlManager.on('PAUSE', handlePlayPause),
      RemoteControlManager.on('NEXT', handleNext),
      RemoteControlManager.on('PREVIOUS', handlePrevious),
      RemoteControlManager.on('STOP', handleStop),
    ];

    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [
    handleUp,
    handleDown,
    handleLeft,
    handleRight,
    handleOk,
    handleBack,
    handlePlayPause,
    handleNext,
    handlePrevious,
    handleStop,
  ]);

  return null;
}
