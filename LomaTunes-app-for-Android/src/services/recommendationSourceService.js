import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey, onProfileChange } from './profileService';

/**
 * Recommendation source choice (Davi 2026-12-23): the next-up queue
 * recommendations come from YouTube Music (default, unchanged) or
 * from normal YouTube. Per profile, like the history opt-in.
 * Music search always stays YouTube Music either way.
 */
const KEY = '@loma_recommendation_source_v1';
export const RECOMMENDATION_SOURCES = ['youtube-music', 'youtube'];
let cached; // undefined = not loaded yet

onProfileChange(() => { cached = undefined; });

export function normalizeRecommendationSource(value) {
  return value === 'youtube' ? 'youtube' : 'youtube-music';
}

export async function getRecommendationSource() {
  if (cached !== undefined) return cached;
  try {
    cached = normalizeRecommendationSource(
      await AsyncStorage.getItem(profileScopedKey(KEY)));
  } catch (_) {
    cached = 'youtube-music';
  }
  return cached;
}

export async function setRecommendationSource(value) {
  cached = normalizeRecommendationSource(value);
  try {
    await AsyncStorage.setItem(profileScopedKey(KEY), cached);
  } catch (_) {}
  return cached;
}
