/**
 * UserService - LomaTunes Mobile
 * 
 * Gerencia autenticação e identificação de usuários.
 * Cada usuário recebe um ID único salvo no AsyncStorage (substituto do localStorage mobile).
 * 
 * Funcionalidades:
 * - Gerar/recuperar ID de usuário único
 * - Login/Registro via Firebase Auth
 * - Gerenciamento de sessão
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { 
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  onAuthStateChanged
} from 'firebase/auth';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { getDb, getFirebaseAuth } from '../config/firebase';

// Chave de armazenamento local
const USER_ID_KEY = '@loma_user_id';
const USER_DATA_KEY = '@loma_user_data';

/**
 * Gera um ID único para o usuário (quando não está logado).
 * Formato: usr_xxxxxxxx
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
 * Obtém ou cria o ID do usuário.
 * Prioriza: Firebase Auth > AsyncStorage > Novo ID
 */
export async function getUserId() {
  try {
    // 1. Verificar se há usuário logado no Firebase
    const auth = getFirebaseAuth();
    if (auth.currentUser) {
      return auth.currentUser.uid;
    }

    // 2. Verificar AsyncStorage
    const storedId = await AsyncStorage.getItem(USER_ID_KEY);
    if (storedId) {
      return storedId;
    }

    // 3. Gerar novo ID anônimo
    const newId = generateAnonymousId();
    await AsyncStorage.setItem(USER_ID_KEY, newId);
    return newId;
  } catch (error) {
    // O Firebase pode estar indisponível no modo visitante. Ainda assim, o ID
    // precisa ser persistido para não mudar a cada chamada.
    try {
      const storedId = await AsyncStorage.getItem(USER_ID_KEY);
      if (storedId) return storedId;

      const newId = generateAnonymousId();
      await AsyncStorage.setItem(USER_ID_KEY, newId);
      return newId;
    } catch (storageError) {
      console.error('Erro ao obter userId:', storageError);
      return generateAnonymousId();
    }
  }
}

/**
 * Registra um novo usuário com email e senha.
 */
export async function registerUser(email, password, displayName = '') {
  try {
    const auth = getFirebaseAuth();
    const userCredential = await createUserWithEmailAndPassword(auth, email, password);
    const user = userCredential.user;

    // O Auth é a fonte da verdade do login. Se a regra do Firestore estiver
    // incompleta, não transformar um cadastro autenticado em falso erro.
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

    // Salvar ID localmente
    await AsyncStorage.setItem(USER_ID_KEY, user.uid);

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
 * Faz login com email e senha.
 */
export async function loginUser(email, password) {
  try {
    const auth = getFirebaseAuth();
    const userCredential = await signInWithEmailAndPassword(auth, email, password);
    const user = userCredential.user;

    // Salvar ID localmente
    await AsyncStorage.setItem(USER_ID_KEY, user.uid);

    // O login não depende de uma leitura adicional do perfil. Isso evita
    // mostrar erro de autenticação quando apenas a regra do Firestore falha.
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
 * Faz logout do usuário.
 */
export async function logoutUser() {
  try {
    const auth = getFirebaseAuth();
    await firebaseSignOut(auth);
    // Nunca reutilizar o UID autenticado como identidade de visitante.
    await AsyncStorage.multiRemove([USER_ID_KEY, USER_DATA_KEY]);
    return { success: true };
  } catch (error) {
    console.error('Erro no logout:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Obtém os dados do usuário atual.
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

    // Usuário anônimo
    const anonymousId = await getUserId();
    return {
      uid: anonymousId,
      email: null,
      displayName: 'Usuário Anônimo',
      photoURL: null,
      isAnonymous: true,
    };
  } catch (error) {
    console.error('Erro ao obter usuário:', error);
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
 * Escuta mudanças no estado de autenticação.
 * Retorna uma função para cancelar a escuta.
 */
export function onAuthChange(callback) {
  let auth;

  try {
    auth = getFirebaseAuth();
  } catch (error) {
    // Firebase é opcional para o modo visitante. Quando não há configuração,
    // sinalizar o usuário anônimo e continuar o boot sem lançar no JS.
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
      // Sem sessão: o app permanece em modo visitante; a tela de login é uma
      // rota opcional aberta pelo usuário no Perfil.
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
