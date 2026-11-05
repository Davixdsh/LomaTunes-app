import { StyleSheet } from 'react-native';

// Copy the surface's corners, never its spacing: margins belong outside the ring.
const CORNERS = [
  'borderTopLeftRadius', 'borderTopRightRadius',
  'borderBottomLeftRadius', 'borderBottomRightRadius',
  'borderTopStartRadius', 'borderTopEndRadius',
  'borderBottomStartRadius', 'borderBottomEndRadius',
];

export function surfaceCorners(style) {
  const flat = StyleSheet.flatten(style) || {};
  const corners = { borderRadius: flat.borderRadius ?? 0 };
  CORNERS.forEach((key) => {
    if (flat[key] != null) corners[key] = flat[key];
  });
  return corners;
}

export function focusBounds(layout, corners) {
  if (!layout || !Number.isFinite(layout.width) || !Number.isFinite(layout.height) ||
      layout.width <= 0 || layout.height <= 0) return null;
  return {
    left: Number(layout.x) || 0,
    top: Number(layout.y) || 0,
    width: layout.width,
    height: layout.height,
    ...corners,
  };
}
