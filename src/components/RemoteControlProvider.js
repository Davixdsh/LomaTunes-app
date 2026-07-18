/**
 * RemoteControlProvider.js - Componente de integração do controle remoto
 *
 * Este componente conecta o RemoteControlManager com o sistema de navegação
 * e o player da aplicação. Deve ser colocado na raiz do App, dentro do
 * NavigationContainer.
 *
 * Funcionalidades:
 * - Inicializa o RemoteControlManager
 * - Conecta teclas de mídia ao player (play/pause, next, previous)
 * - Conecta setas D-pad ao FocusManager
 * - Conecta OK/Enter ao FocusManager.selectFocused()
 * - Conecta BACK à navegação
 */

import React, { useEffect, useRef, useCallback } from 'react';
import { BackHandler } from 'react-native';
import RemoteControlManager from '../native/RemoteControlManager';
import FocusManager from '../native/FocusManager';

/**
 * Provider que integra o controle remoto Bluetooth com a navegação e o player.
 *
 * @param {object} props
 * @param {object} props.navigation - Referência da navegação (useNavigationContainerRef)
 * @param {boolean} props.isPlayerScreen - Se a tela atual é o Player
 */
export default function RemoteControlProvider({
  navigation,
  isPlayerScreen = false,
}) {
  const navigationRef = useRef(navigation);

  // Manter referência atualizada
  useEffect(() => {
    navigationRef.current = navigation;
  }, [navigation]);

  /**
   * Obtém os controles do player.
   * Tenta do prop e como fallback do global.__playerControls
   * (setado pelo Player.js quando a tela está ativa).
   */
  const getPlayerControls = useCallback(() => {
    return global.__playerControls || {};
  }, []);

  // Handlers de teclas de navegação
  const handleUp = useCallback(() => {
    FocusManager.moveFocus('UP');
  }, []);

  const handleDown = useCallback(() => {
    FocusManager.moveFocus('DOWN');
  }, []);

  const handleLeft = useCallback(() => {
    FocusManager.moveFocus('LEFT');
  }, []);

  const handleRight = useCallback(() => {
    FocusManager.moveFocus('RIGHT');
  }, []);

  const handleOk = useCallback(() => {
    FocusManager.selectFocused();
  }, []);

  const handleBack = useCallback(() => {
    // Tentar voltar no FocusManager primeiro
    const wentBack = FocusManager.goBack();
    if (wentBack) return;

    // Tentar navegação do React Navigation
    if (navigationRef.current && navigationRef.current.canGoBack()) {
      navigationRef.current.goBack();
    } else {
      // Fallback: usar BackHandler do Android
      BackHandler.exitApp();
    }
  }, []);

  // Handlers de teclas de mídia (lê do global.__playerControls)
  const handlePlayPause = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.togglePlayPause) {
      controls.togglePlayPause();
    }
  }, [getPlayerControls]);

  const handleNext = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.next) {
      controls.next();
    }
  }, [getPlayerControls]);

  const handlePrevious = useCallback(() => {
    const controls = getPlayerControls();
    if (controls.previous) {
      controls.previous();
    }
  }, [getPlayerControls]);

  // Inicializar e registrar listeners
  useEffect(() => {
    // Habilitar FocusManager
    FocusManager.setEnabled(true);

    // Inicializar RemoteControlManager
    RemoteControlManager.init();

    // Registrar listeners de teclas
    const unsubscribers = [
      RemoteControlManager.on('UP', handleUp),
      RemoteControlManager.on('DOWN', handleDown),
      RemoteControlManager.on('LEFT', handleLeft),
      RemoteControlManager.on('RIGHT', handleRight),
      RemoteControlManager.on('OK', handleOk),
      RemoteControlManager.on('BACK', handleBack),
      RemoteControlManager.on('PLAY_PAUSE', handlePlayPause),
      RemoteControlManager.on('NEXT', handleNext),
      RemoteControlManager.on('PREVIOUS', handlePrevious),
    ];

    return () => {
      unsubscribers.forEach(unsub => unsub());
      FocusManager.blurAll();
    };
  }, [
    handleUp, handleDown, handleLeft, handleRight,
    handleOk, handleBack, handlePlayPause, handleNext, handlePrevious,
  ]);

  // Este componente não renderiza nada visualmente
  return null;
}
