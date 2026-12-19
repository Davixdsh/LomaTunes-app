/**
 * UserService - LomaTunes Mobile
 * 
 * Manages user authentication and identification.
 * Each user gets a unique ID saved in AsyncStorage (mobile localStorage substitute).
 * 
 * Features:
 * - Generate/retrieve a unique user ID
 * - Login/Register via Firebase Auth
 * - Session management
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { 
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  onAuthStateChanged
} from 'firebase/auth';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { getDb, getFirebaseAuth, isFirebaseUnavailableError } from '../config/firebase';
import { profileScopedKey } from './profileService';

// Local storage key
const USER_ID_KEY = '@loma_user_id';
const USER_DATA_KEY = '@loma_user_data';

/**
 * Generate a unique ID for the user (when not logged in).
 * Format: usr_xxxxxxxx
 */
function generateAnonymousId() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = 'usr_';
  for (let i = 0; i < 12; i++) {
    id += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return id;
}

/**
 * Get or create the user ID.
 * Priority: Firebase Auth > AsyncStorage > New ID
 */
export async function getUserId() {
  try {
    // 1. Check whether a user is logged in to Firebase
    const auth = getFirebaseAuth();
    if (auth.currentUser) {
      return auth.currentUser.uid;
    }

    // 2. Check AsyncStorage
    const storedId = await AsyncStorage.getItem(profileScopedKey(USER_ID_KEY));
    if (storedId) {
      return storedId;
    }

    // 3. Generate a new anonymous ID
    const newId = generateAnonymousId();
    await AsyncStorage.setItem(profileScopedKey(USER_ID_KEY), newId);
    return newId;
  } catch (error) {
    // Firebase may be unavailable in guest mode. Even so, the ID
    // must be persisted so it does not change on every call.
    try {
      const storedId = await AsyncStorage.getItem(profileScopedKey(USER_ID_KEY));
      if (storedId) return storedId;

      const newId = generateAnonymousId();
      await AsyncStorage.setItem(profileScopedKey(USER_ID_KEY), newId);
      return newId;
    } catch (storageError) {
      console.error('Erro ao obter userId:', storageError);
      return generateAnonymousId();
    }
  }
}

/**
 * Register a new user with email and password.
 */
export async function registerUser(email, password, displayName = '') {
  try {
    const auth = getFirebaseAuth();
    const userCredential = await createUserWithEmailAndPassword(auth, email, password);
    const user = userCredential.user;

    // Auth is the login source of truth. If the Firestore rule is
    // incomplete, do not turn an authenticated sign-up into a false error.
    try {
      const db = getDb();
      await setDoc(doc(db, 'users', user.uid), {
        email: user.email,
        displayName: displayName || email.split('@')[0],
        createdAt: new Date().toISOString(),
        photoURL: null,
      });
    } catch (profileError) {
      console.warn('[Auth] Cadastro autenticado; perfil Firestore pendente:', profileError.message);
    }

    // Save the ID locally
    await AsyncStorage.setItem(profileScopedKey(USER_ID_KEY), user.uid);

    return { 
      success: true, 
      user: {
        uid: user.uid,
        email: user.email,
        displayName: displayName || email.split('@')[0],
      }
    };
  } catch (error) {
    console.error('Erro no registro:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Log in with email and password.
 */
export async function loginUser(email, password) {
  try {
    const auth = getFirebaseAuth();
    const userCredential = await signInWithEmailAndPassword(auth, email, password);
    const user = userCredential.user;

    // Save the ID locally
    await AsyncStorage.setItem(profileScopedKey(USER_ID_KEY), user.uid);

    // Login does not depend on an extra profile read. This avoids
    // showing an authentication error when only the Firestore rule fails.
    let userData = {};
    try {
      const db = getDb();
      const userDoc = await getDoc(doc(db, 'users', user.uid));
      userData = userDoc.exists() ? userDoc.data() : {};
    } catch (profileError) {
      console.warn('[Auth] Login concluído; perfil Firestore indisponível:', profileError.message);
    }

    return {
      success: true,
      user: {
        uid: user.uid,
        email: user.email,
        displayName: userData.displayName || user.email.split('@')[0],
        photoURL: userData.photoURL || null,
      }
    };
  } catch (error) {
    console.error('Erro no login:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Log the user out.
 */
export async function logoutUser() {
  try {
    const auth = getFirebaseAuth();
    await firebaseSignOut(auth);
    // Never reuse the authenticated UID as a guest identity.
    await AsyncStorage.multiRemove([profileScopedKey(USER_ID_KEY), profileScopedKey(USER_DATA_KEY)]);
    return { success: true };
  } catch (error) {
    console.error('Erro no logout:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Get the current user's data.
 */
export async function getCurrentUser() {
  try {
    const auth = getFirebaseAuth();
    
    if (auth.currentUser) {
      if (auth.currentUser.isAnonymous) return { uid: auth.currentUser.uid, email: null, displayName: 'Visitante', photoURL: null, isAnonymous: true };
      let userData = {};
      try {
        const db = getDb();
        const userDoc = await getDoc(doc(db, 'users', auth.currentUser.uid));
        userData = userDoc.exists() ? userDoc.data() : {};
      } catch (profileError) {
        console.warn('[Auth] Perfil indisponível; usando dados do Auth:', profileError.message);
      }

      return {
        uid: auth.currentUser.uid,
        email: auth.currentUser.email,
        displayName: userData.displayName || auth.currentUser.email?.split('@')[0] || 'Usuário',
        photoURL: userData.photoURL || auth.currentUser.photoURL || null,
        isAnonymous: false,
      };
    }

    // Anonymous user
    const anonymousId = await getUserId();
    return {
      uid: anonymousId,
      email: null,
      displayName: 'Usuário Anônimo',
      photoURL: null,
      isAnonymous: true,
    };
  } catch (error) {
    // No Firebase configuration means guest mode, not a failure.
    if (!isFirebaseUnavailableError(error)) {
      console.warn('Erro ao obter usuário; usando visitante:', error.code || error.message);
    }
    const anonymousId = await getUserId();
    return {
      uid: anonymousId,
      email: null,
      displayName: 'Usuário',
      photoURL: null,
      isAnonymous: true,
    };
  }
}

/**
 * Listen for authentication state changes.
 * Returns a function to cancel listening.
 */
export function onAuthChange(callback) {
  let auth;

  try {
    auth = getFirebaseAuth();
  } catch (error) {
    // Firebase is optional for guest mode. When there is no configuration,
    // signal the anonymous user and continue boot without throwing in JS.
    console.warn('[Auth] Firebase indisponível; usando modo visitante.');
    getUserId().then((anonymousId) => {
      callback({
        uid: anonymousId,
        email: null,
        displayName: 'Usuário Anônimo',
        isAnonymous: true,
      });
    });
    return () => {};
  }
  return onAuthStateChanged(auth, async (user) => {
    if (user) {
      const userData = await getCurrentUser();
      callback(userData);
    } else {
      // No session: the app stays in guest mode; the login screen is an
      // optional route opened by the user in Profile.
      callback(null);
    }
  });
}

export default {
  getUserId,
  registerUser,
  loginUser,
  logoutUser,
  getCurrentUser,
  onAuthChange,
};
