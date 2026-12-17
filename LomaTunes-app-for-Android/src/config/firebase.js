/**
 * Firebase Configuration - LomaTunes Mobile
 *
 * Firebase setup using the JS SDK (compatible with Expo Go).
 * In production, use react-native-firebase for native features such as push notifications.
 *
 * Security: The credentials below are public by design (client-side).
 * Real security is in the Firebase Security Rules set in the Console.
 */

import { getApp, getApps, initializeApp } from 'firebase/app';
import { doc, getDocFromServer, getFirestore, initializeFirestore } from 'firebase/firestore';
import { Platform } from 'react-native';
import {
  getAuth,
  initializeAuth,
  getReactNativePersistence,
  signInAnonymously,
  onAuthStateChanged,
} from 'firebase/auth';
import AsyncStorage from '@react-native-async-storage/async-storage';

// Firebase configuration - replace with your credentials
// IMPORTANT: The EXPO_PUBLIC_* variables must be defined in .env.
// authDomain only allows a deterministic fallback for projectId when
// the explicit name was not included in .env; the recommended value is still
// to set EXPO_PUBLIC_FIREBASE_PROJECT_ID directly.
const configuredDomain = process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN?.trim();
const derivedProjectId = configuredDomain?.match(/^([a-z0-9-]+)\.(?:firebaseapp\.com|web\.app)$/i)?.[1];
const projectId = process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID?.trim() || derivedProjectId;
const authDomain = configuredDomain || (projectId ? `${projectId}.firebaseapp.com` : undefined);
const firebaseConfig = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  authDomain,
  projectId,
  // Temporarily accepting the old misspelled name avoids invalidating builds
  // already distributed; the correct name remains STORAGE_BUCKET.
  storageBucket: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET
    || process.env.EXPO_PUBLIC_FIREBASE_STOREGE_BUCKET,
  messagingSenderId: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

// Only these fields are needed to initialize Auth/Firestore. Bucket and
// messagingSenderId are used by optional features and must not block login.
const requiredKeys = [
  'apiKey',
  'authDomain',
  'projectId',
  'appId',
];

const missingKeys = requiredKeys.filter(
  key =>
    !firebaseConfig[key] ||
    firebaseConfig[key].startsWith('YOUR_')
);

if (missingKeys.length > 0 && typeof __DEV__ !== 'undefined' && __DEV__) {
  console.warn(
    `[Firebase] Variáveis de ambiente não configuradas: ${missingKeys.join(
      ', '
    )}. Configure o arquivo .env`
  );
}

// Initialize the Firebase app (singleton)
let firebaseApp = null;
let db = null;
let auth = null;
let anonymousSession = null;
let unavailableLogged = false;

/**
 * Firebase is optional: without the EXPO_PUBLIC_* variables (or if the SDK
 * fails to start) the app runs guest/offline-first on local data. Callers
 * that can degrade must check this instead of surfacing a technical error
 * to the user.
 */
export function isFirebaseConfigured() {
  return missingKeys.length === 0;
}

export const FIREBASE_UNAVAILABLE_CODE = 'firebase/unavailable';

export function isFirebaseUnavailableError(error) {
  return error?.code === FIREBASE_UNAVAILABLE_CODE;
}

function firebaseUnavailableError() {
  const error = new Error(
    'Firebase não inicializado. Chame initializeFirebase() primeiro.'
  );
  error.code = FIREBASE_UNAVAILABLE_CODE;
  return error;
}

/**
 * Initialize Firebase safely.
 * Call once at app startup.
 */
export function initializeFirebase() {
  // Do not try to initialize the SDK with an incomplete configuration. That
  // leaves the app without the [DEFAULT] app and makes getAuth() fail at boot.
  if (missingKeys.length > 0) {
    // Guest/offline-first is a supported mode, not an error: warn once so
    // every screen that probes Firebase does not spam the log.
    if (!unavailableLogged) {
      unavailableLogged = true;
      console.warn(
        `[Firebase] Sem configuração (${missingKeys.join(', ')}); usando modo visitante/offline.`
      );
    }
    return { app: null, db: null, auth: null };
  }

  if (firebaseApp && db && auth) {
    return { app: firebaseApp, db, auth };
  }

  try {
    // Reusing the default app avoids multiple instances on bundle reloads.
    firebaseApp = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
    if (Platform.OS === 'android' && Platform.isTV) {
      // Some old TVs do not keep the WebChannel streaming connection.
      db = initializeFirestore(firebaseApp, { experimentalForceLongPolling: true });
    } else {
      db = getFirestore(firebaseApp);
    }
    // Web Auth uses memory in React Native if no persistence is
    // provided. Native persistence keeps the session after restarting the TV.
    try {
      const persistence = typeof getReactNativePersistence === 'function'
        ? getReactNativePersistence(AsyncStorage)
        : null;
      auth = persistence
        ? initializeAuth(firebaseApp, { persistence })
        : getAuth(firebaseApp);
    } catch (authError) {
      // Fast refresh may have already created the instance; reusing it is safe.
      auth = getAuth(firebaseApp);
    }
  } catch (error) {
    // Do not keep partially initialized state: consumers can
    // enter guest mode instead of crashing the app.
    firebaseApp = null;
    db = null;
    auth = null;
    if (!unavailableLogged) {
      unavailableLogged = true;
      console.warn('[Firebase] Indisponível; usando modo visitante/offline:', error.message);
    }
  }

  return {
    app: firebaseApp,
    db,
    auth,
  };
}

/**
 * Return the Firestore instance.
 */
export function getDb() {
  if (!db) initializeFirebase();
  if (!db) throw firebaseUnavailableError();

  return db;
}

/**
 * Return the Auth instance.
 */
export function getFirebaseAuth() {
  if (!auth) initializeFirebase();
  if (!auth) throw firebaseUnavailableError();

  return auth;
}

// Visitors use the same Firebase project without a login form. Anonymous
// Authentication must be enabled in its console; errors remain visible/pending.
export async function ensurePreferencesSession() {
  if (!auth) initializeFirebase();
  const currentAuth = getFirebaseAuth();
  if (typeof currentAuth.authStateReady === 'function') await currentAuth.authStateReady();
  else await new Promise((resolve, reject) => {
    let remove = () => {}, finished = false;
    const ready = () => { finished = true; remove(); resolve(); };
    remove = onAuthStateChanged(currentAuth, ready, reject);
    if (finished) remove();
  });
  if (currentAuth.currentUser) return currentAuth.currentUser;
  if (!anonymousSession) anonymousSession = signInAnonymously(currentAuth).then(result => result.user).finally(() => { anonymousSession = null; });
  return anonymousSession;
}

export async function checkFirebaseConnection() {
  const user = await ensurePreferencesSession();
  await getDocFromServer(doc(getDb(), 'users', user.uid, 'MusicPreferences', 'player_settings'));
}

export default {
  initializeFirebase,
  getDb,
  getFirebaseAuth,
  isFirebaseConfigured,
  isFirebaseUnavailableError,
};
