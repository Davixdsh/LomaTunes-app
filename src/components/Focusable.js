/**
 * Focusable.js - Componente wrapper para elementos focáveis
 *
 * Envolva qualquer elemento interativo com <Focusable> para torná-lo
 * navegável via controle remoto Bluetooth.
 *
 * Funcionalidades:
 * - Indicador visual de foco (borda brilhante)
 * - Animação de entrada/saída de foco
 * - Suporte a onPress via OK/Enter do controle remoto
 * - Medição automática de layout para navegação D-pad
 * - Registro/desregistro automático no FocusManager
 * - Atualização dinâmica de callbacks (resolve stale closure)
 *
 * Props:
 * - id: string (required) - Identificador único do elemento
 * - onPress: function - Callback ao pressionar OK/Enter
 * - onFocus: function - Callback ao receber foco
 * - onBlur: function - Callback ao perder foco
 * - group: string - Grupo de foco
 * - order: number - Ordem de tabulação (menor = primeiro)
 * - focusable: boolean - Se o elemento pode receber foco (padrão: true)
 * - focusStyle: object - Estilo customizado quando focado
 * - children: ReactNode - Conteúdo do elemento
 */

import React, { useRef, useEffect, useCallback, useState } from 'react';
import { View, Animated, StyleSheet } from 'react-native';
import FocusManager, { FOCUS_EVENTS } from '../native/FocusManager';

export default function Focusable({
  id,
  onPress,
  onFocus: onFocusCallback,
  onBlur: onBlurCallback,
  group,
  order = 0,
  focusable = true,
  focusStyle,
  children,
}) {
  // Referência para medir o layout
  const viewRef = useRef(null);
  const animatedScale = useRef(new Animated.Value(1)).current;
  const [isFocused, setIsFocused] = useState(false);
  // Ref para manter onPress atualizado (resolve stale closure)
  const onPressRef = useRef(onPress);
  const onFocusRef = useRef(onFocusCallback);
  const onBlurRef = useRef(onBlurCallback);

  // Manter refs atualizadas a cada render
  useEffect(() => {
    onPressRef.current = onPress;
  }, [onPress]);

  useEffect(() => {
    onFocusRef.current = onFocusCallback;
  }, [onFocusCallback]);

  useEffect(() => {
    onBlurRef.current = onBlurCallback;
  }, [onBlurCallback]);

  /**
   * Mede o layout do elemento e atualiza o FocusManager.
   */
  const measureLayout = useCallback(() => {
    if (viewRef.current) {
      viewRef.current.measure((x, y, width, height, pageX, pageY) => {
        FocusManager.updateLayout(id, {
          x, y, width, height, pageX, pageY,
        });
      });
    }
  }, [id]);

  /**
   * Handler de onLayout - mais confiável que setTimeout
   */
  const handleLayout = useCallback(() => {
    measureLayout();
  }, [measureLayout]);

  /**
   * Registra o elemento no FocusManager ao montar.
   */
  useEffect(() => {
    if (!focusable) return;

    FocusManager.register(id, {
      group,
      order,
      viewRef: viewRef.current, // Referência para re-medir
      onPress: () => {
        if (onPressRef.current) onPressRef.current();
      },
      onFocus: () => {
        setIsFocused(true);
        if (onFocusRef.current) onFocusRef.current();
      },
      onBlur: () => {
        setIsFocused(false);
        if (onBlurRef.current) onBlurRef.current();
      },
    });

    // Medir layout via onLayout já deve ter acontecido, mas medir novamente
    // como fallback
    const timer = setTimeout(measureLayout, 150);

    // Re-medir quando o foco muda
    const unsubscribe = FocusManager.on(FOCUS_EVENTS.FOCUS_CHANGE, () => {
      setTimeout(measureLayout, 50);
    });

    return () => {
      clearTimeout(timer);
      unsubscribe();
      FocusManager.unregister(id);
    };
  }, [id, focusable, group, order]);

  /**
   * Atualizar viewRef no FocusManager quando muda
   */
  useEffect(() => {
    const element = FocusManager._registeredElements?.get(id);
    if (element) {
      element.viewRef = viewRef.current;
    }
  });

  /**
   * Re-medir layout quando o componente atualiza (após 200ms)
   */
  useEffect(() => {
    const timer = setTimeout(measureLayout, 200);
    return () => clearTimeout(timer);
  });

  if (!focusable) {
    return <View ref={viewRef}>{children}</View>;
  }

  return (
    <Animated.View
      ref={viewRef}
      style={[
        styles.container,
        {
          transform: [{ scale: animatedScale }],
        },
      ]}
      onLayout={handleLayout}
      accessibilityRole="button"
      accessibilityState={{ focused: isFocused }}
    >
      {children}
      {/* Indicador de foco: borda brilhante */}
      <Animated.View
        style={[
          styles.focusIndicator,
          focusStyle,
          {
            opacity: animatedScale.interpolate({
              inputRange: [1, 1.03],
              outputRange: [0, 1],
              extrapolate: 'clamp',
            }),
          },
        ]}
        pointerEvents="none"
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
  },
  focusIndicator: {
    position: 'absolute',
    top: -4,
    left: -4,
    right: -4,
    bottom: -4,
    borderRadius: 12,
    borderWidth: 3,
    borderColor: '#1DB954',
    // Brilho/glow effect - mais visível
    shadowColor: '#1DB954',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.8,
    shadowRadius: 12,
    elevation: 12,
    pointerEvents: 'none',
  },
});
