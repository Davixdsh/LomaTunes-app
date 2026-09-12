/**
 * Profile Screen - LomaTunes Mobile
 * 
 * Tela de perfil do usuário.
 * 
 * Funcionalidades:
 * - Exibir informações do usuário
 * - Login (navega para a tela de autenticação)
 * - Logout
 * - Estatísticas de uso
 * - Configurações
 * - Suporte a navegação por foco (controle remoto Bluetooth)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Image,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import { 
  getCurrentUser, 
  logoutUser 
} from '../services/userService';
import { getMostPlayed, getHistory } from '../services/musicService';
import Focusable from '../components/Focusable';
import * as YtDlpBridge from '../native/YtDlpBridge';

export default function ProfileScreen({ navigation }) {
  const [user, setUser] = useState(null);
  const [stats, setStats] = useState({
    totalPlays: 0,
    mostPlayedCount: 0,
    historyCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [runtimeInfo, setRuntimeInfo] = useState(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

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

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
      </View>
    );
  }

  return (
    <ScrollView
      ref={pageScrollRef}
      style={styles.container}
      contentContainerStyle={styles.content}
      onScroll={(event) => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
    >
      {/* Avatar e Nome */}
      <View style={styles.header}>
        {user?.photoURL ? (
          <Image source={{ uri: user.photoURL }} style={styles.avatar} />
        ) : (
          <View style={styles.avatarPlaceholder}>
            <Text style={styles.avatarText}>
              {(user?.displayName || 'U').charAt(0).toUpperCase()}
            </Text>
          </View>
        )}
        <Text style={styles.name}>{user?.displayName || 'Usuário'}</Text>
        <Text style={styles.email}>{user?.email || 'Anônimo'}</Text>
      </View>

      {/* Estatísticas */}
      <View style={styles.statsContainer}>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.totalPlays}</Text>
          <Text style={styles.statLabel}>Reproduções</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.mostPlayedCount}</Text>
          <Text style={styles.statLabel}>Mais Tocadas</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.historyCount}</Text>
          <Text style={styles.statLabel}>No Histórico</Text>
        </View>
      </View>

      {/* Botões de Ação */}
      <View style={styles.actions}>
        {user?.isAnonymous ? (
          <Focusable id="profile-login" group="profile" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={openLogin}>
            <TouchableOpacity focusable={false} style={styles.loginButton} onPress={openLogin}>
              <Text style={styles.loginButtonText}>Fazer Login</Text>
            </TouchableOpacity>
          </Focusable>
        ) : (
          <Focusable id="profile-logout" group="profile" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={handleLogout}>
            <TouchableOpacity focusable={false} style={styles.logoutButton} onPress={handleLogout}>
              <Text style={styles.logoutButtonText}>Sair da Conta</Text>
            </TouchableOpacity>
          </Focusable>
        )}
      </View>

      {/* Informações */}
      <View style={styles.infoSection}>
        <Text style={styles.infoTitle}>Sobre o LomaTunes</Text>
        <Text style={styles.infoText}>
          Versão 1.0.45
          {runtimeInfo?.available ? (
            <>
              {'\n'}
              Processamento: LOCAL{`\n`}
              yt-dlp {runtimeInfo.ytDlpVersion || 'v?'} • Python {String(runtimeInfo.pythonVersion || '').split(' ')[0] || '?'}
            </>
          ) : (
            <>
              {'\n'}
              Processamento: NÃO DISPONÍVEL NESTE BUILD
            </>
          )}
          {'\n'}
          Seu ID: {user?.uid || 'N/A'}
        </Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  content: {
    padding: 20,
    paddingBottom: 46,
    alignItems: 'center',
    width: '100%',
    maxWidth: 1200,
    alignSelf: 'center',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#121212',
  },
  header: {
    alignItems: 'center',
    marginBottom: 30,
  },
  avatar: {
    width: 100,
    height: 100,
    borderRadius: 50,
    marginBottom: 15,
  },
  avatarPlaceholder: {
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 15,
  },
  avatarText: {
    fontSize: 40,
    fontWeight: 'bold',
    color: '#fff',
  },
  name: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 5,
  },
  email: {
    fontSize: 16,
    color: '#727272',
  },
  statsContainer: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    width: '100%',
    backgroundColor: '#282828',
    borderRadius: 12,
    padding: 20,
    marginBottom: 30,
  },
  statItem: {
    alignItems: 'center',
  },
  statNumber: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#1DB954',
  },
  statLabel: {
    fontSize: 12,
    color: '#b3b3b3',
    marginTop: 5,
  },
  actions: {
    width: '100%',
    marginBottom: 30,
  },
  loginButton: {
    backgroundColor: '#1DB954',
    padding: 15,
    borderRadius: 25,
    alignItems: 'center',
  },
  loginButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  logoutButton: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: '#ff6b6b',
    padding: 15,
    borderRadius: 25,
    alignItems: 'center',
  },
  logoutButtonText: {
    color: '#ff6b6b',
    fontSize: 16,
    fontWeight: '600',
  },
  infoSection: {
    width: '100%',
    backgroundColor: '#282828',
    borderRadius: 12,
    padding: 20,
  },
  infoTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#fff',
    marginBottom: 10,
  },
  infoText: {
    fontSize: 14,
    color: '#727272',
    lineHeight: 20,
  },
});
