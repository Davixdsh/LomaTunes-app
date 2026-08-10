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
import { getFirestore } from 'firebase/firestore';
import { getAuth, getReactNativePersistence, initializeAuth } from 'firebase/auth';
import AsyncStorage from '@react-native-async-storage/async-storage';

// Configuração do Firebase - substitua com suas credenciais
// IMPORTANTE: As variáveis EXPO_PUBLIC_* devem estar definidas no .env
const firebaseConfig = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

// Validar configuração
const requiredKeys = [
  'apiKey',
  'authDomain',
  'projectId',
  'storageBucket',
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
    db = getFirestore(firebaseApp);

    // getAuth() uses an in-memory persistence in React Native. Explicitly
    // configure AsyncStorage so a successful login survives app restarts.
    try {
      auth = initializeAuth(firebaseApp, {
        persistence: getReactNativePersistence(AsyncStorage),
      });
    } catch (authError) {
      // Fast refresh can leave the default Auth instance registered already.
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
  if (!auth) {
    throw new Error(
      'Firebase não inicializado. Chame initializeFirebase() primeiro.'
    );
  }

  return auth;
}

export default {
  initializeFirebase,
  getDb,
  getFirebaseAuth,
};
