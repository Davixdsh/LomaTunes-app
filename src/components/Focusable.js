/**
 * Focusable - wrapper comum para qualquer ação controlada por D-pad.
 * O foco visual é uma camada independente: não muda o layout do filho.
 */

import React, { useRef, useEffect, useCallback, useState } from 'react';
import { View, StyleSheet } from 'react-native';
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
  const viewRef = useRef(null);
  const [isFocused, setIsFocused] = useState(false);
  const onPressRef = useRef(onPress);
  const onFocusRef = useRef(onFocusCallback);
  const onBlurRef = useRef(onBlurCallback);

  useEffect(() => { onPressRef.current = onPress; }, [onPress]);
  useEffect(() => { onFocusRef.current = onFocusCallback; }, [onFocusCallback]);
  useEffect(() => { onBlurRef.current = onBlurCallback; }, [onBlurCallback]);

  const measureLayout = useCallback(() => {
    viewRef.current?.measure?.((x, y, width, height, pageX, pageY) => {
      FocusManager.updateLayout(id, { x, y, width, height, pageX, pageY });
    });
  }, [id]);

  useEffect(() => {
    if (!focusable || !id) return undefined;

    FocusManager.register(id, {
      group,
      order,
      viewRef: viewRef.current,
      onPress: () => onPressRef.current?.(),
      onFocus: () => {
        setIsFocused(true);
        onFocusRef.current?.();
      },
      onBlur: () => {
        setIsFocused(false);
        onBlurRef.current?.();
      },
    });

    const timer = setTimeout(measureLayout, 0);
    const unsubscribe = FocusManager.on(FOCUS_EVENTS.FOCUS_CHANGE, measureLayout);
    return () => {
      clearTimeout(timer);
      unsubscribe();
      FocusManager.unregister(id);
    };
  }, [id, focusable, group, order, measureLayout]);

  if (!focusable) return <View ref={viewRef}>{children}</View>;

  return (
    <View
      ref={viewRef}
      collapsable={false}
      onLayout={measureLayout}
      focusable
      importantForAccessibility="yes"
      hasTVPreferredFocus={false}
      accessibilityRole="button"
      accessibilityState={{ focused: isFocused }}
      style={styles.container}
    >
      {children}
      {isFocused && (
        <View
          pointerEvents="none"
          style={[styles.focusIndicator, focusStyle]}
          accessible={false}
        />
      )}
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
    borderRadius: 999,
    borderWidth: 3,
    borderColor: '#FFFFFF',
    shadowColor: '#FFFFFF',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.75,
    shadowRadius: 8,
    elevation: 8,
  },
});
