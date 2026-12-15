// Windows copy of shared profile data hook: identical logic/visual state,
// only the Firebase configuration message is platform-neutral (no "APK").
import { useState, useEffect, useCallback } from 'react';
import { Alert } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import {
  getCurrentUser,
  logoutUser
} from '../../../LomaTunes-app-for-Android/src/services/userService';
import { getMostPlayed, getHistory } from '../../../LomaTunes-app-for-Android/src/services/musicService';
import { checkFirebaseConnection } from '../../../LomaTunes-app-for-Android/src/config/firebase';
import * as YtDlpBridge from '../../../LomaTunes-app-for-Android/src/native/YtDlpBridge';

/**
 * Estado e lógica de dados do Perfil: usuário, estatísticas, runtime
 * (yt-dlp/Python), Firebase e login/logout. Não renderiza nada.
 */
export default function useProfileData(navigation) {
  const [user, setUser] = useState(null);
  const [firebaseStatus, setFirebaseStatus] = useState('');
  const [checkingFirebase, setCheckingFirebase] = useState(false);
  const probeFirebase = async () => {
    if (checkingFirebase) return;
    setCheckingFirebase(true);
    setFirebaseStatus('Verificando conexão…');
    try {
      await checkFirebaseConnection();
      setFirebaseStatus('Firebase conectado');
    } catch (error) {
      setFirebaseStatus(error.code ? `Firebase: ${error.code}` : 'Firebase indisponível. Confira a configuração do aplicativo.');
    } finally {
      setCheckingFirebase(false);
    }
  };
  const [stats, setStats] = useState({
    totalPlays: 0,
    mostPlayedCount: 0,
    historyCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [runtimeInfo, setRuntimeInfo] = useState(null);

  // Diagnóstico seguro do processamento local (sem credenciais/URLs): mostra
  // se o yt-dlp/Chaquopy está ativo na build e as versões reais em runtime.
  useEffect(() => {
    let active = true;
    YtDlpBridge.getPythonStatus().then((result) => {
      if (active) setRuntimeInfo(result);
    }).catch(() => {
      if (active) setRuntimeInfo(null);
    });
    return () => { active = false; };
  }, []);

  // Carregar dados do usuário
  const loadUserData = useCallback(async () => {
    try {
      setLoading(true);

      const currentUser = await getCurrentUser();
      setUser(currentUser);

      // Carregar estatísticas
      if (currentUser.uid) {
        const [mostPlayed, history] = await Promise.all([
          getMostPlayed(currentUser.uid),
          getHistory(currentUser.uid),
        ]);

        setStats({
          totalPlays: mostPlayed.tracks.reduce((sum, t) => sum + t.count, 0),
          mostPlayedCount: mostPlayed.count,
          historyCount: history.count,
        });
      }
    } catch (err) {
      console.error('Erro ao carregar perfil:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Recarregar sempre que a tela ganhar foco: cobre o retorno da tela de login
  // (após login/cadastro) e o logout, sem depender de remontagem da tab.
  useFocusEffect(
    useCallback(() => {
      loadUserData();
    }, [loadUserData])
  );

  // A tela de login agora é uma rota própria do Stack. "Fazer Login" navega
  // para ela; o usuário volta ao Perfil após concluir ou cancelar.
  const openLogin = () => {
    navigation.navigate('Auth');
  };

  // Logout
  const handleLogout = async () => {
    Alert.alert(
      'Sair',
      'Tem certeza que deseja sair?',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Sair',
          style: 'destructive',
          onPress: async () => {
            await logoutUser();
            loadUserData();
          },
        },
      ]
    );
  };

  return {
    user,
    stats,
    loading,
    runtimeInfo,
    firebaseStatus,
    checkingFirebase,
    probeFirebase,
    openLogin,
    handleLogout,
    loadUserData,
  };
}
