import { Platform, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

// Window and inset measurements are in logical points, including on Android TV.
export function getAppLayout(window, insets, isTV) {
  const width = Math.max(0, window.width - insets.left - insets.right);
  const height = Math.max(0, window.height - insets.top - insets.bottom);
  const wide = width >= 600;
  const topTabs = isTV || wide;
  const short = height < 480;
  const gutter = isTV ? Math.max(24, Math.round(width * 0.045)) : wide ? 28 : 16;
  const verticalInset = isTV ? Math.round(height * 0.04) : 0;
  const maxWidth = isTV ? 1520 : wide ? 1060 : 600;
  const contentWidth = Math.max(0, Math.min(width, maxWidth) - 2 * gutter);
  const splitPlayer = contentWidth >= 560 && width > height;
  const gap = isTV ? 32 : 20;
  const navHeight = (isTV ? 72 : short ? 52 : 64)
    + Math.ceil(16 * Math.max(0, Math.min(window.fontScale || 1, 1.5) - 1));
  const cardSize = Math.round(isTV ? Math.min(230, Math.max(144, contentWidth / 5.5))
    : wide ? 162 : Math.min(154, Math.max(104, (contentWidth - 24) / 2)));
  return {
    width, height, isTV, wide, short, topTabs, navHeight, gutter, verticalInset,
    showBrand: topTabs && width >= (isTV ? 740 : 620),
    pageStyle: { width: '100%', maxWidth, alignSelf: 'center', paddingHorizontal: gutter },
    contentWidth, splitPlayer, gap, cardSize,
  };
}

export function getArtworkBounds(layout, aspectRatio, readingLyrics) {
  const { splitPlayer, contentWidth, height, verticalInset } = layout;
  const usableHeight = Math.max(0, height - 2 * verticalInset);
  const maxWidth = splitPlayer ? Math.min(contentWidth * 0.35, 480) : Math.min(contentWidth, 380);
  const portraitCoverFraction = usableHeight < 640 ? 0.28 : 0.36;
  const maxHeight = usableHeight * (splitPlayer ? 0.62 : readingLyrics ? 0.19 : portraitCoverFraction);
  const ratio = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
  const width = Math.min(maxWidth, maxHeight * ratio);
  return { width, height: width / ratio };
}

export default function useAppLayout() {
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  return getAppLayout(window, insets, Platform.isTV === true);
}
