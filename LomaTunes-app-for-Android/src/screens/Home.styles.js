/** Styles for Home.js, split out unchanged. */
import { StyleSheet } from 'react-native';

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  contentContainer: {
    paddingHorizontal: 24,
    paddingTop: 20,
    paddingBottom: 30,
  },
  contentContainerTV: {
    paddingHorizontal: 34,
    paddingTop: 28,
    paddingBottom: 46,
    width: '100%',
    maxWidth: 1600,
    alignSelf: 'center',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#121212',
  },
  loadingText: {
    color: '#fff',
    marginTop: 10,
    fontSize: 16,
  },
  greetingSection: {
    marginBottom: 30,
  },
  greeting: {
    fontSize: 32,
    fontWeight: 'bold',
    color: '#fff',
  },
  dot: {
    color: '#1DB954',
  },
  subtitle: {
    fontSize: 18,
    color: '#b3b3b3',
    marginTop: 5,
  },
  section: {
    marginBottom: 30,
  },
  sectionTitle: {
    fontSize: 22,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 15,
  },
  horizontalList: {
    paddingRight: 20,
  },
  emptyText: {
    color: '#b3b3b3',
    fontSize: 14,
    fontStyle: 'italic',
  },
  mixCard: {
    width: 160,
    marginRight: 16,
  },
  mixImage: {
    width: 160,
    height: 160,
    borderRadius: 8,
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  mixPlaceholder: {
    fontSize: 40,
    color: '#b3b3b3',
  },
  mixArtist: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
    marginTop: 8,
  },
  mixInfo: {
    color: '#b3b3b3',
    fontSize: 12,
    marginTop: 2,
  },
  errorContainer: {
    backgroundColor: '#3d1f1f',
    padding: 15,
    borderRadius: 8,
    marginBottom: 20,
  },
  errorText: {
    color: '#ff6b6b',
    marginBottom: 10,
  },
  retryButton: {
    backgroundColor: '#1DB954',
    padding: 10,
    borderRadius: 5,
    alignItems: 'center',
  },
  retryText: {
    color: '#fff',
    fontWeight: '600',
  },
});

export default styles;
