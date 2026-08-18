import React, { useRef, useEffect, useCallback, useState } from 'react';
import { View, Animated, StyleSheet } from 'react-native';
import FocusManager, { FOCUS_EVENTS } from '../native/FocusManager';

const EMPTY_SCROLL_REFS = [];

/**
 * Wrapper para qualquer ação acessível pelo D-pad.
 * O contorno é uma camada absoluta: não participa do layout e só existe no
 * elemento que o FocusManager marcou como atual.
 */
export default function Focusable({
  id,
  onPress,
  onDirection,
  onFocus: onFocusCallback,
  onBlur: onBlurCallback,
  group,
  order = 0,
  focusable = true,
  focusStyle,
  style,
  scrollRef,
  scrollOffsetRef,
  scrollDirection = 'vertical',
  scrollRefs = EMPTY_SCROLL_REFS,
  children,
}) {
  const viewRef = useRef(null);
  const focusProgress = useRef(new Animated.Value(0)).current;
  const [isFocused, setIsFocused] = useState(false);
  const onPressRef = useRef(onPress);
  const onDirectionRef = useRef(onDirection);
  const onFocusRef = useRef(onFocusCallback);
  const onBlurRef = useRef(onBlurCallback);

  useEffect(() => {
    onPressRef.current = onPress;
    onDirectionRef.current = onDirection;
    onFocusRef.current = onFocusCallback;
    onBlurRef.current = onBlurCallback;
  }, [onPress, onDirection, onFocusCallback, onBlurCallback]);

  const measureLayout = useCallback(() => {
    const view = viewRef.current;
    if (!view || typeof view.measure !== 'function') return;

    view.measure((x, y, width, height, pageX, pageY) => {
      FocusManager.updateLayout(id, { x, y, width, height, pageX, pageY });
    });
  }, [id]);

  useEffect(() => {
    if (!focusable) return undefined;

    FocusManager.register(id, {
      group,
      order,
      // Guardar os objetos ref, não apenas current, para sobreviver a
      // re-render e permitir que o foco controle a rolagem da lista.
      viewRef,
      scrollRef,
      scrollOffsetRef,
      scrollDirection,
      scrollRefs,
      onPress: () => onPressRef.current?.(),
      onDirection: onDirection
        ? (direction) => onDirectionRef.current?.(direction) === true
        : null,
      onFocus: () => {
        setIsFocused(true);
        Animated.timing(focusProgress, {
          toValue: 1,
          duration: 90,
          useNativeDriver: true,
        }).start();
        measureLayout();
        onFocusRef.current?.();
      },
      onBlur: () => {
        setIsFocused(false);
        Animated.timing(focusProgress, {
          toValue: 0,
          duration: 70,
          useNativeDriver: true,
        }).start();
        onBlurRef.current?.();
      },
    });

    const timer = setTimeout(measureLayout, 120);
    const unsubscribe = FocusManager.on(FOCUS_EVENTS.FOCUS_CHANGE, measureLayout);

    return () => {
      clearTimeout(timer);
      unsubscribe();
      FocusManager.unregister(id);
    };
  }, [id, focusable, group, order, focusProgress, measureLayout, scrollRef, scrollOffsetRef, scrollDirection]);

  if (!focusable) {
    return <View ref={viewRef}>{children}</View>;
  }

  return (
    <View
      ref={viewRef}
      collapsable={false}
      focusable
      accessible
      accessibilityRole="button"
      accessibilityState={{ focused: isFocused }}
      style={[styles.container, style]}
      onLayout={measureLayout}
    >
      {children}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.focusIndicator,
          focusStyle,
          {
            opacity: focusProgress,
            transform: [{ scale: focusProgress.interpolate({
              inputRange: [0, 1],
              outputRange: [0.96, 1],
            }) }],
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
  },
  focusIndicator: {
    position: 'absolute',
    top: -7,
    left: -7,
    right: -7,
    bottom: -7,
    borderWidth: 3,
    borderColor: '#FFFFFF',
    // Um raio maior que o menor lado vira círculo em cards quadrados e
    // elipse/pílula em controles retangulares.
    borderRadius: 999,
    shadowColor: '#FFFFFF',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.75,
    shadowRadius: 7,
    elevation: 8,
  },
});
