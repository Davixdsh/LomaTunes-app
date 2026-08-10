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
  const isActionable = (event, allowRepeat = false) =>
    event?.action === 'DOWN' || (allowRepeat && event?.action === 'REPEAT');

  const handleUp = useCallback((event) => {
    if (isActionable(event, true)) FocusManager.moveFocus('UP');
  }, []);

  const handleDown = useCallback((event) => {
    if (isActionable(event, true)) FocusManager.moveFocus('DOWN');
  }, []);

  const handleLeft = useCallback((event) => {
    if (isActionable(event, true)) FocusManager.moveFocus('LEFT');
  }, []);

  const handleRight = useCallback((event) => {
    if (isActionable(event, true)) FocusManager.moveFocus('RIGHT');
  }, []);

  const handleOk = useCallback((event) => {
    if (isActionable(event)) FocusManager.selectFocused();
  }, []);

  const handleBack = useCallback((event) => {
    if (!isActionable(event)) return;
    // 1. Tentar voltar no FocusManager primeiro (navegação entre elementos)
    const wentBack = FocusManager.goBack();
    if (wentBack) return;

    // 2. Tentar navegação do React Navigation
    if (navigationRef.current && navigationRef.current.canGoBack()) {
      // Verificar se há modais ou menus abertos
      const currentRoute = navigationRef.current.getCurrentRoute();
      
      // Se estiver no Player, voltar para a tela anterior
      if (currentRoute?.name === 'Player') {
        navigationRef.current.goBack();
        return;
      }
      
      // Para outras telas, tentar voltar normalmente
      navigationRef.current.goBack();
    }
    // 3. Não fazer nada se não puder voltar (evitar fechar app inesperadamente)
  }, []);

  // Handlers de teclas de mídia (lê do global.__playerControls)
  const handlePlayPause = useCallback((event) => {
    if (!isActionable(event)) return;
    const controls = getPlayerControls();
    if (controls.togglePlayPause) {
      controls.togglePlayPause();
    }
  }, [getPlayerControls]);

  const handleNext = useCallback((event) => {
    if (!isActionable(event)) return;
    const controls = getPlayerControls();
    if (controls.next) {
      controls.next();
    }
  }, [getPlayerControls]);

  const handlePrevious = useCallback((event) => {
    if (!isActionable(event)) return;
    const controls = getPlayerControls();
    if (controls.previous) {
      controls.previous();
    }
  }, [getPlayerControls]);

  // Handler de tecla STOP (para o player e volta ao início)
  const handleStop = useCallback(async (event) => {
    if (!isActionable(event)) return;
    const controls = getPlayerControls();
    if (controls.togglePlayPause) {
      await controls.togglePlayPause();
    }
    // Nota: Para implementar parada completa (pausar + voltar ao início),
    // seria necessário adicionar um callback 'stop' no Player.js
  }, [getPlayerControls]);

  // Inicializar e registrar listeners
  useEffect(() => {
    // Habilitar FocusManager
    FocusManager.setEnabled(true);

    // Re-inicializar RemoteControlManager para garantir listeners limpos
    // Initialize once; reinitializing here used to create a second native
    // subscription during navigation transitions.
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
      RemoteControlManager.on('STOP', handleStop),
    ];

    return () => {
      unsubscribers.forEach(unsub => unsub());
      // Keep the singleton native subscription alive. Only screen callbacks
      // are removed, so navigation cannot duplicate key dispatch.
    };
  }, [
    handleUp, handleDown, handleLeft, handleRight,
    handleOk, handleBack, handlePlayPause, handleNext, handlePrevious,
    handleStop,
  ]);

  // Este componente não renderiza nada visualmente
  return null;
}
