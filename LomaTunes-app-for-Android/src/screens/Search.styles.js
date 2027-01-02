/** Styles for Search.js, split out unchanged. */
import { StyleSheet } from 'react-native';

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  header: {
    paddingHorizontal: 20,
    paddingBottom: 8,
    backgroundColor: '#121212',
  },
  headerTV: {
    paddingHorizontal: 34,
    paddingBottom: 14,
  },
  headerTitle: {
    fontSize: 28,
    fontWeight: 'bold',
    color: '#FFFFFF',
  },
  headerTitleTV: {
    fontSize: 36,
  },
  searchContainer: {
    paddingHorizontal: 20,
    paddingBottom: 15,
  },
  searchContainerTV: {
    paddingHorizontal: 34,
    paddingBottom: 22,
    alignItems: 'center',
  },
  searchInputContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    position: 'relative',
  },
  searchInputContainerTV: {
    maxWidth: 1200,
  },
  searchFocusable: {
    flex: 1,
  },
  // The grey pill IS the focusable surface: the focus ring copies
  // this box, so it hugs the pill instead of floating inside it
  // (Davi, TiVo 2027-01-01).
  searchField: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#282828',
    borderRadius: 12,
    paddingHorizontal: 15,
    height: 50,
  },
  searchFieldTV: {
    height: 66,
    borderRadius: 16,
    paddingHorizontal: 22,
  },
  searchClearOverlay: {
    position: 'absolute',
    right: 12,
    top: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
  },
  searchIcon: {
    fontSize: 18,
    marginRight: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    color: '#FFFFFF',
  },
  clearButton: {
    padding: 5,
  },
  clearButtonText: {
    fontSize: 16,
    color: '#727272',
  },
  listContent: {
    paddingHorizontal: 20,
    paddingBottom: 20,
    width: '100%',
    maxWidth: 1400,
    alignSelf: 'center',
  },
  emptyList: {
    flex: 1,
  },
  trackItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#282828',
  },
  artistImageWrap: {
    width: 56, height: 56, borderRadius: 999, overflow: 'hidden',
    marginRight: 14, backgroundColor: '#282828',
  },
  artistImage: { width: '100%', height: '100%' },
  artistChevron: { color: '#b3b3b3', fontSize: 28, paddingHorizontal: 8 },
  trackImage: {
    width: 56,
    height: 56,
    borderRadius: 8,
  },
  clipImage: {
    width: 96,
    height: 54,
    borderRadius: 8,
  },
  modeContainer: {
    flexDirection: 'row',
    gap: 10,
    marginHorizontal: 20,
    marginBottom: 12,
  },
  modeContainerTV: {
    width: '100%',
    maxWidth: 1200,
    alignSelf: 'center',
    marginHorizontal: 0,
  },
  modeButton: {
    paddingHorizontal: 20,
    paddingVertical: 9,
    borderRadius: 20,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modeButtonActive: {
    backgroundColor: '#1DB954',
  },
  modeButtonText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#B3B3B3',
  },
  searchSourceText: {
    color: '#b3b3b3',
    fontSize: 13,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  modeButtonTextActive: {
    color: '#FFFFFF',
  },
  trackImagePlaceholder: {
    width: 56,
    height: 56,
    borderRadius: 8,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  trackImagePlaceholderText: {
    fontSize: 24,
  },
  trackInfo: {
    flex: 1,
    marginLeft: 12,
  },
  trackTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#FFFFFF',
    marginBottom: 4,
  },
  trackArtist: {
    fontSize: 14,
    color: '#B3B3B3',
  },
  trackDuration: {
    fontSize: 12,
    color: '#727272',
    marginTop: 4,
  },
  playButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playButtonText: {
    fontSize: 16,
    color: '#FFFFFF',
    marginLeft: 2,
  },
  emptyContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 40,
  },
  emptyEmoji: {
    fontSize: 48,
    marginBottom: 16,
  },
  emptyText: {
    fontSize: 18,
    fontWeight: '600',
    color: '#FFFFFF',
    marginBottom: 8,
    textAlign: 'center',
  },
  emptySubtext: {
    fontSize: 14,
    color: '#727272',
    textAlign: 'center',
  },
  errorEmoji: {
    fontSize: 48,
    marginBottom: 16,
  },
  errorText: {
    fontSize: 16,
    color: '#FF6B6B',
    textAlign: 'center',
    marginBottom: 16,
  },
  retryButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
    backgroundColor: '#1DB954',
    borderRadius: 24,
  },
  retryButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#FFFFFF',
  },
});

export default styles;
