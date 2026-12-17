import { useCallback, useState } from 'react';
import { useWindowDimensions } from 'react-native';

/**
 * Real container size for adaptive layout.
 *
 * Davi's 0.3.1 recording: narrowing the Windows window to ~970px (then
 * ~530px) kept the wide side-by-side player -- cover ~485px, lyrics cut
 * at the right edge -- because useWindowDimensions kept reporting the
 * maximized 1366px size on RNW instead of the actual window client
 * area. Measuring the screen's own root view with onLayout always
 * reflects the space the layout really has (window resize, Android
 * rotation, split screen), so breakpoints follow the visible area.
 * The window dimensions remain only as the first-frame fallback.
 */
export default function useMeasuredDimensions() {
  const window = useWindowDimensions();
  const [measured, setMeasured] = useState(null);
  const onLayout = useCallback((event) => {
    const { width, height } = event?.nativeEvent?.layout || {};
    if (!width || !height) return;
    setMeasured((previous) => (
      previous && Math.abs(previous.width - width) < 1 && Math.abs(previous.height - height) < 1
        ? previous
        : { width, height }
    ));
  }, []);
  return {
    width: measured?.width || window.width,
    height: measured?.height || window.height,
    onLayout,
  };
}
