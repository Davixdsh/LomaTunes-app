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
const firebaseConfig = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY || 'YOUR_API_KEY',
  authDomain: process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN || 'your-project.firebaseapp.com',
  projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID || 'your-project-id',
  storageBucket: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET || 'your-project.appspot.com',
  messagingSenderId: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '000000000000',
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID || '1:000000000000:web:0000000000000000',
};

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
      console.log('✅ Firebase inicializado com sucesso');
    }
  } catch (error) {
    console.error('❌ Erro ao inicializar Firebase:', error.message);
  }
  
  return { app: firebaseApp, db, auth };
}

/**
 * Retorna a instância do Firestore.
 */
export function getDb() {
  if (!db) {
    throw new Error('Firebase não inicializado. Chame initializeFirebase() primeiro.');
  }
  return db;
}

/**
 * Retorna a instância do Auth.
 */
export function getFirebaseAuth() {
  if (!auth) {
    throw new Error('Firebase não inicializado. Chame initializeFirebase() primeiro.');
  }
  return auth;
}

export default { initializeFirebase, getDb, getFirebaseAuth };
