/**
 * Firebase Configuration - LomaTunes Mobile
 *
 * Configuração do Firebase usando JS SDK (compatível com Expo Go).
 * Em produção, use react-native-firebase para features nativas como push notifications.
 *
 * Segurança: As credenciais abaixo são públicas por design (client-side).
 * A segurança real está nas Firebase Security Rules configuradas no Console.
 */

import { initializeApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';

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
  try {
    if (!firebaseApp) {
      firebaseApp = initializeApp(firebaseConfig);
      db = getFirestore(firebaseApp);
      auth = getAuth(firebaseApp);

      // Firebase inicializado com sucesso
    }
  } catch (error) {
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
