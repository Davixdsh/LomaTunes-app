/**
 * UserService - LomaTunes
 *
 * Local identity only. There is no LomaTunes account and no remote
 * user service: each local profile gets a stable id in AsyncStorage,
 * and playlists/history/preferences keyed by that id stay on this
 * device. An id stored by an older build is kept as-is, so local
 * data already keyed by it remains reachable after the update.
 * The Google/YouTube logins live in their own services and are
 * unrelated to this id.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { profileScopedKey } from './profileService';

const USER_ID_KEY = '@loma_user_id';

/**
 * Generate a unique local id.
 * Format: usr_xxxxxxxxxxxx
 */
function generateLocalId() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = 'usr_';
  for (let i = 0; i < 12; i++) {
    id += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return id;
}

/**
 * Get or create this profile's stable local id. The stored value is
 * never rotated: local playlists, history and preferences are keyed
 * by it (or by scopes consolidated into it).
 */
export async function getUserId() {
  try {
    const storedId = await AsyncStorage.getItem(profileScopedKey(USER_ID_KEY));
    if (storedId) return storedId;
    const newId = generateLocalId();
    await AsyncStorage.setItem(profileScopedKey(USER_ID_KEY), newId);
    return newId;
  } catch (error) {
    console.error('Erro ao obter userId:', error);
    return generateLocalId();
  }
}

/**
 * The current local user. Always a device-local identity: the
 * connected Google/YouTube account, when there is one, is reported
 * separately by youtubeAccountService and wins in the UI.
 */
export async function getCurrentUser() {
  const uid = await getUserId();
  return {
    uid,
    email: null,
    displayName: 'Usuário Anônimo',
    photoURL: null,
    isAnonymous: true,
  };
}

export default {
  getUserId,
  getCurrentUser,
};
