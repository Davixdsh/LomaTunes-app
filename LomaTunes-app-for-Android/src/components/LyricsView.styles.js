/**
 * Shared styles for LyricsView, its line rows and the karaoke fill.
 * Split from LyricsView; values unchanged.
 */

import { StyleSheet } from 'react-native';

export const lyricsViewStyles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  centerState: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 30,
  },
  stateEmoji: {
    fontSize: 40,
    marginBottom: 12,
  },
  stateText: {
    color: '#9b9b9b',
    fontSize: 17,
    textAlign: 'center',
    lineHeight: 24,
  },
  retryText: {
    color: '#1DB954',
    fontSize: 15,
    fontWeight: '700',
    marginTop: 14,
    paddingVertical: 8,
    paddingHorizontal: 18,
  },
  syncedContent: {
    paddingVertical: 0,
  },
  lineWrap: {
    paddingVertical: 12,
    paddingHorizontal: 10,
  },
  line: {
    lineHeight: 30,
    textAlign: 'center',
    fontWeight: '800',
    color: '#fff',
  },
  plainContent: {
    paddingVertical: 12,
    paddingHorizontal: 10,
  },
  plainText: {
    color: '#dcdcdc',
    fontSize: 17,
    lineHeight: 27,
    textAlign: 'center',
  },
  // Green karaoke fill clip: absolute inset over the segment; the
  // reveal inside it is counter-translated transforms (native
  // driver), so no layout property changes per frame.
  segmentClip: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    overflow: 'hidden',
    alignItems: 'flex-start',
  },
  // Hidden space-width probe: absolute + transparent, out of flow.
  spaceProbe: {
    position: 'absolute',
    left: 0,
    top: 0,
    height: 0,
    overflow: 'hidden',
    opacity: 0,
  },
});
