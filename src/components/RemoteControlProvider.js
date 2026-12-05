import { useEffect, useRef, useCallback } from 'react';
import RemoteControlManager from '../native/RemoteControlManager';
import FocusManager from '../native/FocusManager';
import { pauseAudio, resumeAudio, stopAudio, getPlaybackStatus } from '../services/mediaService';

function routeToFocusGroup(routeName) {
  if (!routeName || routeName === 'Main') return 'home';
  return routeName.toLowerCase();
}

// Telas em janela/modal (Player, Auth) criam um contexto de foco EXCLUSIVO:
// somente os elementos da própria tela podem receber foco. O menu principal
// (grupo 'default') fica bloqueado para D-pad/teclado enquanto a tela está
// ativa, evitando que o foco “escape” do Player para a interface de fundo.
function isExclusiveFocusRoute(routeName) {
  return routeName === 'Player' || routeName === 'Auth' || routeName === 'KioskWifi' || routeName === 'BoxCompanion';
}

export default function RemoteControlProvider({ navigation, routeName }) {
  const navigationRef = useRef(navigation);

  useEffect(() => {
    navigationRef.current = navigation;
  }, [navigation]);

  // A barra superior permanece alcançável a partir das telas de aba; grupos
  // de telas inativas ficam fora do cálculo e não causam saltos. Quando o
  // Player (ou Auth) está ativo, o contexto é exclusivo: o menu principal e a
  // tela anterior não recebem foco nem eventos direcionais.
  useEffect(() => {
    const group = routeToFocusGroup(routeName);
    const groups = isExclusiveFocusRoute(routeName)
      ? [group]
      : [group, 'default'];
    // As telas registram seus elementos em effects. O próximo tick também
    // cobre a troca de tab antes de o primeiro item ser medido.
    const timer = setTimeout(() => FocusManager.setActiveGroups(groups, group), 0);
    return () => clearTimeout(timer);
  }, [routeName]);

  const getPlayerControls = useCallback(() => global.__playerControls || {}, []);

  const notifyPlayerInteraction = useCallback(() => {
    if (routeName !== 'Player') return false;
    const controls = getPlayerControls();
    if (controls.isControlsVisible && !controls.isControlsVisible()) { controls.revealControls?.(); return true; }
    controls.touchControls?.();
    return false;
  }, [getPlayerControls, routeName]);

  const handleUp = useCallback(() => {
    if (notifyPlayerInteraction()) return true;
    return FocusManager.moveFocus('UP');
  }, [notifyPlayerInteraction]);
  const handleDown = useCallback(() => {
    if (notifyPlayerInteraction()) return true;
    return FocusManager.moveFocus('DOWN');
  }, [notifyPlayerInteraction]);
  const handleLeft = useCallback(() => {
    if (notifyPlayerInteraction()) return true;
    return FocusManager.moveFocus('LEFT');
  }, [notifyPlayerInteraction]);
  const handleRight = useCallback(() => {
    if (notifyPlayerInteraction()) return true;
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
    if (FocusManager.requestBack?.()) return;
    // Overlays internos do Player (ex.: janela "Adicionar à playlist") podem
    // consumir o BACK para fechar apenas a janela, sem sair do Player.
    if (routeName === 'Player') {
      const controls = getPlayerControls();
      if (typeof controls.requestBack === 'function') {
        if (controls.requestBack() === true) return;
      }
    }
    // BACK é navegação de rota, não navegação no histórico de foco. O histórico
    // interno é reservado para APIs explícitas e não deve consumir o comando.
    if (navigationRef.current?.canGoBack()) {
      navigationRef.current.goBack();
    }
  }, [getPlayerControls, routeName]);

  const handlePlayback = useCallback(desired => {
    const controls = getPlayerControls();
    if (desired === undefined && controls.togglePlayPause) return controls.togglePlayPause();
    if (desired !== undefined && controls.setPlaybackActive) return controls.setPlaybackActive(desired);
    const status = getPlaybackStatus();
    if (!status.isLoaded) return;
    const shouldPlay = desired ?? !status.isPlaying;
    if (shouldPlay !== status.isPlaying) return shouldPlay ? resumeAudio() : pauseAudio();
  }, [getPlayerControls]);

  const handleNext = useCallback(() => {
    const nextAction = getPlayerControls().next;
    if (typeof nextAction === 'function') Promise.resolve(nextAction()).catch(() => {});
  }, [getPlayerControls]);

  const handlePrevious = useCallback(() => {
    const previousAction = getPlayerControls().previous;
    if (typeof previousAction === 'function') Promise.resolve(previousAction()).catch(() => {});
  }, [getPlayerControls]);

  const handleStop = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.stop) controls.stop();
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
      RemoteControlManager.on('PLAY_PAUSE', () => handlePlayback()),
      RemoteControlManager.on('PLAY', () => handlePlayback(true)),
      RemoteControlManager.on('PAUSE', () => handlePlayback(false)),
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
    handlePlayback,
    handleNext,
    handlePrevious,
    handleStop,
  ]);

  return null;
}
