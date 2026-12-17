import React, { createContext, useContext, useRef, useEffect, useCallback, useState } from 'react';
import { View, Animated, StyleSheet, Platform } from 'react-native';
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
 * Wrapper for any D-pad-accessible action.
 * The outline is an absolute layer: it does not take part in layout and only
 * exists on the element the FocusManager marked as current.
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
    if (!focusable || Platform.OS === 'windows') return undefined;

    FocusManager.register(id, {
      group,
      order,
      // Keep the ref objects, not just current, to survive
      // re-renders and let focus control list scrolling.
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

  // Windows is mouse/keyboard-shortcut driven: no remote-control focus
  // ring, no FocusManager registration (Android/TV keeps both). The child
  // keeps its own onPress; text inputs still report editing state so the
  // Windows shell does not treat Backspace/Space as navigation.
  if (Platform.OS === 'windows') {
    const child = React.Children.only(children);
    const isTextInput = /TextInput/.test(child.type?.displayName || child.type?.name || '');
    const wrapped = isTextInput
      ? React.cloneElement(child, {
          onFocus: (event) => { global.__lomaTextInputFocused = true; child.props.onFocus?.(event); },
          onBlur: (event) => { global.__lomaTextInputFocused = false; child.props.onBlur?.(event); },
        })
      : child;
    return <View ref={viewRef} style={style}>{wrapped}</View>;
  }

  if (!focusable) {
    return <View ref={viewRef} style={style}>{children}</View>;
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
