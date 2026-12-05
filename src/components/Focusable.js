import React, { createContext, useContext, useRef, useEffect, useCallback, useState } from 'react';
import { View, Animated, StyleSheet } from 'react-native';
import { surfaceCorners, focusBounds } from './focusGeometry';
import FocusManager, { FOCUS_EVENTS } from '../native/FocusManager';

const EMPTY_SCROLL_REFS = [];
const FocusTargetContext = createContext(null);

/** Custom cards report the same native surface that paints their background. */
export function useFocusTarget(style, onLayout) {
  const report = useContext(FocusTargetContext);
  const lastLayout = useRef(null);
  const corners = surfaceCorners(style);
  const cornersKey = JSON.stringify(corners);

  // A responsive style can change its corners without changing width/height.
  useEffect(() => {
    if (lastLayout.current) report?.(lastLayout.current, JSON.parse(cornersKey));
  }, [report, cornersKey]);

  return useCallback((event) => {
    lastLayout.current = event.nativeEvent.layout;
    report?.(lastLayout.current, JSON.parse(cornersKey));
    onLayout?.(event);
  }, [report, cornersKey, onLayout]);
}

function FocusSurface({ children }) {
  const child = React.Children.only(children);
  const onLayout = useFocusTarget(child.props.style, child.props.onLayout);
  // cloneElement preserves ref and all action/accessibility props. TextInput
  // remains childless, and no extra native View changes its flex layout.
  return React.cloneElement(child, { onLayout });
}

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
  accessibilityRole = 'button',
  accessibilityLabel,
  accessibilityState,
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
  const [targetBounds, setTargetBounds] = useState(null);
  const reportTarget = useCallback((layout, corners) => {
    const next = focusBounds(layout, corners);
    setTargetBounds(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
  }, []);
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
    return <View ref={viewRef} style={style}>{children}</View>;
  }

  return (
    <View
      ref={viewRef}
      collapsable={false}
      focusable
      accessible
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ ...accessibilityState, focused: isFocused }}
      onAccessibilityTap={onPress}
      accessibilityActions={onPress ? [{ name: 'activate' }] : undefined}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === 'activate') onPressRef.current?.();
      }}
      style={[styles.container, style]}
      onLayout={measureLayout}
    >
      <FocusTargetContext.Provider value={reportTarget}>
        <FocusSurface>{children}</FocusSurface>
      </FocusTargetContext.Provider>
      {targetBounds && <Animated.View
        pointerEvents="none"
        style={[
          styles.focusIndicator,
          // Custom focus styles may change the stroke, never the geometry.
          {
            borderColor: StyleSheet.flatten(focusStyle)?.borderColor || '#FFFFFF',
            borderWidth: StyleSheet.flatten(focusStyle)?.borderWidth ?? 2,
          },
          targetBounds,
          { opacity: focusProgress },
        ]}
      />}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
  },
  focusIndicator: {
    position: 'absolute',
    // RN draws this stroke inside the measured border box. No negative
    // offsets, scale animation, shadow or elevation can enlarge its outline.
    zIndex: 1,
  },
});
