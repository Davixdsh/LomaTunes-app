/**
 * Firebase Configuration - LomaTunes Mobile
 *
 * Configuração do Firebase usando JS SDK (compatível com Expo Go).
 * Em produção, use react-native-firebase para features nativas como push notifications.
 *
 * Segurança: As credenciais abaixo são públicas por design (client-side).
 * A segurança real está nas Firebase Security Rules configuradas no Console.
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

// Configuração do Firebase - substitua com suas credenciais
// IMPORTANTE: As variáveis EXPO_PUBLIC_* devem estar definidas no .env.
// O authDomain permite apenas um fallback determinístico para projectId quando
// o nome explícito não foi incluído no .env; o valor recomendado continua sendo
// configurar EXPO_PUBLIC_FIREBASE_PROJECT_ID diretamente.
const configuredDomain = process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN?.trim();
const derivedProjectId = configuredDomain?.match(/^([a-z0-9-]+)\.(?:firebaseapp\.com|web\.app)$/i)?.[1];
const projectId = process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID?.trim() || derivedProjectId;
const authDomain = configuredDomain || (projectId ? `${projectId}.firebaseapp.com` : undefined);
const firebaseConfig = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  authDomain,
  projectId,
  // Aceitar temporariamente o nome antigo com typo evita invalidar builds já
  // distribuídos; o nome correto continua sendo STORAGE_BUCKET.
  storageBucket: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET
    || process.env.EXPO_PUBLIC_FIREBASE_STOREGE_BUCKET,
  messagingSenderId: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

// Apenas estes campos são necessários para inicializar Auth/Firestore. Bucket e
// messagingSenderId são usados por recursos opcionais e não devem bloquear login.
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

// Inicializa o app Firebase (singleton)
let firebaseApp = null;
let db = null;
let auth = null;
let anonymousSession = null;

/**
 * Inicializa o Firebase de forma segura.
 * Chame uma vez no início do app.
 */
export function initializeFirebase() {
  // Não tente inicializar o SDK com uma configuração incompleta. Isso deixa o
  // app sem o [DEFAULT] app e faz getAuth() falhar durante o boot.
  if (missingKeys.length > 0) {
    console.error(
      `[Firebase] Inicialização ignorada: configuração incompleta (${missingKeys.join(', ')}).`
    );
    return { app: null, db: null, auth: null };
  }

  if (firebaseApp && db && auth) {
    return { app: firebaseApp, db, auth };
  }

  try {
    // Reutilizar o app padrão evita múltiplas instâncias em reloads do bundle.
    firebaseApp = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
    if (Platform.OS === 'android' && Platform.isTV) {
      // Algumas TVs antigas não mantêm a conexão de streaming do WebChannel.
      db = initializeFirestore(firebaseApp, { experimentalForceLongPolling: true });
    } else {
      db = getFirestore(firebaseApp);
    }
    // O Auth web usa memória no React Native se nenhuma persistência for
    // informada. A persistência nativa mantém a sessão após reiniciar a TV.
    try {
      const persistence = typeof getReactNativePersistence === 'function'
        ? getReactNativePersistence(AsyncStorage)
        : null;
      auth = persistence
        ? initializeAuth(firebaseApp, { persistence })
        : getAuth(firebaseApp);
    } catch (authError) {
      // Fast refresh pode já ter criado a instância; reutilizá-la é seguro.
      auth = getAuth(firebaseApp);
    }
  } catch (error) {
    // Não manter estado parcialmente inicializado: os consumidores poderão
    // entrar no modo visitante em vez de derrubar a aplicação.
    firebaseApp = null;
    db = null;
    auth = null;
    console.error('[Firebase] Erro ao inicializar:', error.message);
  }

  return {
    app: firebaseApp,
    db,
    auth,
  };
}

/**
 * Retorna a instância do Firestore.
 */
export function getDb() {
  if (!db) initializeFirebase();
  if (!db) {
    throw new Error(
      'Firebase não inicializado. Chame initializeFirebase() primeiro.'
    );
  }

  return db;
}

/**
 * Retorna a instância do Auth.
 */
export function getFirebaseAuth() {
  if (!auth) initializeFirebase();
  if (!auth) {
    throw new Error(
      'Firebase não inicializado. Chame initializeFirebase() primeiro.'
    );
  }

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
};
