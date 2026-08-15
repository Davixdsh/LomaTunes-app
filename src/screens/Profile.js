/**
 * Profile Screen - LomaTunes Mobile
 * 
 * Tela de perfil do usuário.
 * 
 * Funcionalidades:
 * - Exibir informações do usuário
 * - Login/Registro (se não estiver logado)
 * - Logout
 * - Estatísticas de uso
 * - Configurações
 * - Suporte a navegação por foco (controle remoto Bluetooth)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Image,
} from 'react-native';

import { 
  getCurrentUser, 
  loginUser, 
  registerUser, 
  logoutUser 
} from '../services/userService';
import { getMostPlayed, getHistory } from '../services/musicService';
import { translateFirebaseError } from '../utils/errors';
import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';

export default function ProfileScreen({ navigation }) {
  const [user, setUser] = useState(null);
  const [stats, setStats] = useState({
    totalPlays: 0,
    mostPlayedCount: 0,
    historyCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [error, setError] = useState('');
  const modalEmailRef = useRef(null);
  const modalPasswordRef = useRef(null);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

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

  useEffect(() => {
    loadUserData();
  }, [loadUserData]);

  const openLoginModal = () => {
    setError('');
    setShowLoginModal(true);
    setTimeout(() => FocusManager.setActiveGroups(['profile-modal', 'default'], 'profile-modal'), 0);
  };

  const closeLoginModal = () => {
    setShowLoginModal(false);
    setLoginEmail('');
    setLoginPassword('');
    setError('');
    setTimeout(() => FocusManager.setActiveGroups(['profile', 'default'], 'profile'), 0);
  };

  // Login rápido (para demonstração)
  const handleQuickLogin = async () => {
    setError('');
    
    if (!loginEmail || !loginPassword) {
      setError('Preencha email e senha');
      return;
    }
    
    const result = await loginUser(loginEmail, loginPassword);
    if (result.success) {
      setShowLoginModal(false);
      setLoginEmail('');
      setLoginPassword('');
      loadUserData();
    } else {
      setError(translateFirebaseError(result.error) || 'Erro ao fazer login');
    }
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
          <Focusable id="profile-login" group="profile" order={0} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={openLoginModal}>
            <TouchableOpacity focusable={false} style={styles.loginButton} onPress={openLoginModal}>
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

      {/* Modal de Login */}
      {showLoginModal && (
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Login</Text>
            {error ? (
              <View style={styles.errorContainer}>
                <Text style={styles.errorText}>{error}</Text>
              </View>
            ) : null}
            <Focusable id="profile-modal-email" group="profile-modal" order={0} onPress={() => modalEmailRef.current?.focus()}>
              <TextInput
                ref={modalEmailRef}
                style={styles.modalInput}
                placeholder="Email"
              placeholderTextColor="#727272"
              value={loginEmail}
              onChangeText={setLoginEmail}
              keyboardType="email-address"
                autoCapitalize="none"
              />
            </Focusable>
            <Focusable id="profile-modal-password" group="profile-modal" order={1} onPress={() => modalPasswordRef.current?.focus()}>
              <TextInput
                ref={modalPasswordRef}
                style={styles.modalInput}
                placeholder="Senha"
              placeholderTextColor="#727272"
              value={loginPassword}
              onChangeText={setLoginPassword}
                secureTextEntry
              />
            </Focusable>
            <View style={styles.modalButtons}>
              <Focusable id="profile-modal-cancel" group="profile-modal" order={0} onPress={closeLoginModal}>
                <TouchableOpacity
                  focusable={false}
                  style={styles.modalCancelButton}
                  onPress={closeLoginModal}
                >
                  <Text style={styles.modalCancelText}>Cancelar</Text>
                </TouchableOpacity>
              </Focusable>
              <Focusable id="profile-modal-confirm" group="profile-modal" order={1} onPress={handleQuickLogin}>
                <TouchableOpacity focusable={false} style={styles.modalConfirmButton} onPress={handleQuickLogin}>
                  <Text style={styles.modalConfirmText}>Entrar</Text>
                </TouchableOpacity>
              </Focusable>
            </View>
          </View>
        </View>
      )}

      {/* Informações */}
      <View style={styles.infoSection}>
        <Text style={styles.infoTitle}>Sobre o LomaTunes</Text>
        <Text style={styles.infoText}>
          Versão 1.0.23{'\n'}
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
  modalOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.7)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalContent: {
    backgroundColor: '#282828',
    borderRadius: 12,
    padding: 24,
    width: '80%',
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 20,
    textAlign: 'center',
  },
  modalInput: {
    backgroundColor: '#3d3d3d',
    borderRadius: 8,
    padding: 12,
    color: '#fff',
    fontSize: 16,
    marginBottom: 12,
  },
  modalButtons: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  modalCancelButton: {
    padding: 12,
  },
  modalCancelText: {
    color: '#b3b3b3',
    fontSize: 16,
  },
  modalConfirmButton: {
    backgroundColor: '#1DB954',
    borderRadius: 8,
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  modalConfirmText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 16,
  },
  errorContainer: {
    backgroundColor: 'rgba(255, 107, 107, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(255, 107, 107, 0.3)',
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
  },
  errorText: {
    color: '#ff6b6b',
    fontSize: 14,
    textAlign: 'center',
  },
});
