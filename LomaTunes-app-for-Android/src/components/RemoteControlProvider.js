import { useEffect, useRef, useCallback } from 'react';
import RemoteControlManager from '../native/RemoteControlManager';
import FocusManager from '../native/FocusManager';
import { pauseAudio, resumeAudio, stopAudio, getPlaybackStatus } from '../services/mediaService';

function routeToFocusGroup(routeName) {
  if (!routeName || routeName === 'Main') return 'home';
  return routeName.toLowerCase();
}

// Window/modal screens (Player, Auth) create an EXCLUSIVE focus context:
// only elements on the screen itself can receive focus. The main menu
// ('default' group) stays blocked for D-pad/keyboard while the screen is
// active, preventing focus from “escaping” the Player to the background UI.
function isExclusiveFocusRoute(routeName) {
  return routeName === 'Player' || routeName === 'Auth' || routeName === 'KioskWifi' || routeName === 'BoxCompanion';
}

export default function RemoteControlProvider({ navigation, routeName }) {
  const navigationRef = useRef(navigation);

  useEffect(() => {
    navigationRef.current = navigation;
  }, [navigation]);

  // The top bar remains reachable from tab screens; groups from
  // inactive screens stay out of the calculation and cause no jumps. When the
  // Player (or Auth) is active, the context is exclusive: the main menu and
  // the previous screen receive neither focus nor directional events.
  useEffect(() => {
    const group = routeToFocusGroup(routeName);
    const groups = isExclusiveFocusRoute(routeName)
      ? [group]
      : [group, 'default'];
    // Screens register their elements in effects. The next tick also
    // covers switching tabs before the first item is measured.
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
    // Internal Player overlays (e.g. the "Adicionar à playlist" window) can
    // consume BACK to close only the window, without leaving the Player.
    if (routeName === 'Player') {
      const controls = getPlayerControls();
      if (typeof controls.requestBack === 'function') {
        if (controls.requestBack() === true) return;
      }
    }
    // BACK is route navigation, not focus-history navigation. The internal
    // history is reserved for explicit APIs and must not consume the command.
    if (navigationRef.current?.canGoBack()) {
      navigationRef.current.goBack();
    }
  }, [getPlayerControls, routeName]);

  const handlePlayPause = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.togglePlayPause) {
      controls.togglePlayPause();
      return;
    }
    // Without the Player screen mounted (audio playing in the background),
    // control the global audio instance directly.
    const status = getPlaybackStatus();
    if (status.isLoaded) {
      if (status.isPlaying) pauseAudio();
      else resumeAudio();
    }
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
