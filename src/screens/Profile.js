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
 * - Diagnóstico e Logs (filtros por categoria, copiar, limpar, atualizar,
 *   detalhes) — sempre no fim da página
 * - Rolagem vertical funcional + suporte a D-pad (o foco rola a página)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  NativeModules,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Image,
  Share,
} from 'react-native';
import useAppLayout from '../layout/useAppLayout';
import { useFocusEffect } from '@react-navigation/native';

import {
  getCurrentUser,
  logoutUser
} from '../services/userService';
import { getMostPlayed, getHistory } from '../services/musicService';
import Focusable from '../components/Focusable';
import ApprovedChoicesModal from '../components/ApprovedChoicesModal';
import LyricsPickerModal from '../components/LyricsPickerModal';
import { checkFirebaseConnection } from '../config/firebase';
import { getCurrentTrack, getLastPlaybackTrack } from '../services/mediaService';
import * as YtDlpBridge from '../native/YtDlpBridge';
import {
  DIAGNOSTIC_CATEGORIES,
  getLogs,
  getLogCount,
  getPerformanceSummary,
  getLogsText,
  clearLogs,
  onDiagnosticsChange,
  logEvent,
} from '../services/diagnosticsService';

const LOG_DISPLAY_LIMIT = 80;

function formatDuration(durationMs) {
  if (!Number.isFinite(durationMs)) return '';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(2)}s`;
}

function logLevelColor(level) {
  if (level === 'success') return '#1DB954';
  if (level === 'warn') return '#f0b429';
  if (level === 'error') return '#ff6b6b';
  return '#b3b3b3';
}

/**
 * Copia sem dependência nova: usa o Clipboard do próprio React Native quando
 * disponível e, se ele não existir no build, abre o compartilhamento.
 */
async function copyText(text) {
  try {
    const { Clipboard } = require('react-native');
    if (Clipboard?.setString) {
      Clipboard.setString(text);
      return 'clipboard';
    }
  } catch (_) {
    // Segue para o compartilhamento.
  }
  try {
    await Share.share({ message: text });
    return 'share';
  } catch (_) {
    return 'none';
  }
}

export default function ProfileScreen({ navigation }) {
  const { pageStyle, isTV } = useAppLayout();
  const [user, setUser] = useState(null);
  const [approvalsVisible, setApprovalsVisible] = useState(false);
  const [lyricsSettingsVisible, setLyricsSettingsVisible] = useState(false);
  const [lyricsTrack, setLyricsTrack] = useState(null);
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
      setFirebaseStatus(error.code ? `Firebase: ${error.code}` : 'Firebase indisponível. Confira a configuração do APK.');
    } finally {
      setCheckingFirebase(false);
    }
  };
  const openLyricsSettings = () => {
    setLyricsTrack(getCurrentTrack() || getLastPlaybackTrack());
    setLyricsSettingsVisible(true);
  };
  const [stats, setStats] = useState({
    totalPlays: 0,
    mostPlayedCount: 0,
    historyCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [runtimeInfo, setRuntimeInfo] = useState(null);
  const [logCategory, setLogCategory] = useState('ALL');
  const [logs, setLogs] = useState([]);
  const [logCount, setLogCount] = useState(0);
  const [performanceSummary, setPerformanceSummary] = useState([]);
  const [expandedLogId, setExpandedLogId] = useState(null);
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

  // ---------------------------------------------------------------------
  // Diagnóstico e Logs
  // ---------------------------------------------------------------------

  const refreshLogs = useCallback(() => {
    setLogs(getLogs({ category: logCategory, limit: LOG_DISPLAY_LIMIT }));
    setLogCount(getLogCount());
    setPerformanceSummary(getPerformanceSummary());
  }, [logCategory]);

  // Agrupa atualizações de diagnóstico enquanto o Perfil estiver em foco.
  useFocusEffect(useCallback(() => {
    refreshLogs();
    let pending = null;
    const unsubscribe = onDiagnosticsChange(() => {
      if (pending !== null) return;
      pending = setTimeout(() => { pending = null; refreshLogs(); }, 200);
    });
    return () => { clearTimeout(pending); unsubscribe(); };
  }, [refreshLogs]));

  const handleCopyLogs = useCallback(async () => {
    const text = getLogsText({ category: logCategory });
    const mode = await copyText(text);
    logEvent('UI', mode === 'clipboard'
      ? 'Logs copiados para a área de transferência'
      : mode === 'share'
        ? 'Logs enviados para compartilhamento'
        : 'Não foi possível copiar os logs neste dispositivo', {
      level: mode === 'none' ? 'warn' : 'success',
    });
    refreshLogs();
  }, [logCategory, refreshLogs]);

  const handleClearLogs = useCallback(() => {
    Alert.alert(
      'Limpar logs',
      'Remover todos os registros de diagnóstico deste dispositivo?',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Limpar',
          style: 'destructive',
          onPress: async () => {
            await clearLogs();
            setExpandedLogId(null);
            refreshLogs();
          },
        },
      ]
    );
  }, [refreshLogs]);

  const handleRefreshLogs = useCallback(() => {
    refreshLogs();
    logEvent('REFRESH', 'Diagnósticos: snapshot aplicado à interface', { detail: { type: 'diagnostics', count: getLogCount() } });
  }, [refreshLogs]);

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

  const wifiEntry = NativeModules.LomaKioskWifi && (
        <Focusable id="profile-kiosk-wifi" group="profile" order={0.5} scrollRef={pageScrollRef}
          scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('KioskWifi')}>
          <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => navigation.navigate('KioskWifi')}>
            <Text style={styles.loginButtonText}>Internet / Wi-Fi</Text>
          </TouchableOpacity>
        </Focusable>
      );

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        {wifiEntry}
        <ActivityIndicator size="large" color="#1DB954" />
      </View>
    );
  }

  return (
    <View style={styles.container}>
    <ScrollView
      ref={pageScrollRef}
      style={styles.container}
      contentContainerStyle={[styles.content, pageStyle, { maxWidth: isTV ? 1040 : 760 }]}
      onScroll={event => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      showsVerticalScrollIndicator
      persistentScrollbar
      keyboardShouldPersistTaps="handled"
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

      {wifiEntry}

      <Focusable id="profile-approvals" group="profile" order={1} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={() => setApprovalsVisible(true)}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => setApprovalsVisible(true)}><Text style={styles.loginButtonText}>Gerenciar letras e versões aprovadas</Text></TouchableOpacity>
      </Focusable>

      <Focusable id="profile-lyrics-settings" group="profile" order={2} style={{ width: '100%', marginVertical: 16 }} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef} onPress={openLyricsSettings}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={openLyricsSettings}><Text style={styles.loginButtonText}>Configurar letras</Text></TouchableOpacity>
      </Focusable>

      {NativeModules.LomaTunesBox && (
        <Focusable id="profile-box-companion" group="profile" order={3} scrollRef={pageScrollRef}
          scrollOffsetRef={pageOffsetRef} onPress={() => navigation.navigate('BoxCompanion')}>
          <TouchableOpacity focusable={false} style={styles.loginButton} onPress={() => navigation.navigate('BoxCompanion')}>
            <Text style={styles.loginButtonText}>Configurar LomaTunesBox</Text>
          </TouchableOpacity>
        </Focusable>
      )}

      <Focusable id="profile-firebase-check" group="profile" order={4} scrollRef={pageScrollRef}
        scrollOffsetRef={pageOffsetRef} onPress={probeFirebase}>
        <TouchableOpacity focusable={false} style={styles.loginButton} onPress={probeFirebase} disabled={checkingFirebase}>
          <Text style={styles.loginButtonText}>Testar Firebase</Text>
        </TouchableOpacity>
      </Focusable>
      {!!firebaseStatus && <Text accessibilityLiveRegion="polite" style={styles.infoText}>{firebaseStatus}</Text>}

      {/* Informações */}
      <View style={styles.infoSection}>
        <Text style={styles.infoTitle}>Sobre o LomaTunes</Text>
        <Text style={styles.infoText}>
          Versão 1.0.65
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

      {/* Diagnóstico e Logs (sempre no fim da página) */}
      <View style={styles.logsSection}>
        <View style={styles.logsHeaderRow}>
          <Text style={styles.logsTitle}>Diagnóstico e Logs</Text>
          <Text style={styles.logsCount}>{logCount}</Text>
        </View>
        <Text style={styles.logsHint}>
          Tempos medidos com relógio monotônico. Nenhum token, credencial ou URL completa é registrado.
        </Text>
        <Text style={styles.logsTitle}>Desempenho</Text>
        <Text style={styles.logsHint}>Últimas medições independentes; podem ser de faixas diferentes. Mediana das últimas 20 amostras disponíveis por etapa.</Text>
        {performanceSummary.map(item => (
          <Text key={item.stage} style={styles.logsHint}>
            {item.label}: {item.count ? `${formatDuration(item.lastMs)} · mediana ${formatDuration(item.medianMs)} (${item.count})` : 'aguardando medição'}
          </Text>
        ))}

        {/* Filtros por categoria */}
        <View style={styles.filterRow}>
          {['ALL', ...DIAGNOSTIC_CATEGORIES].map((category, index) => {
            const active = logCategory === category;
            const label = category === 'ALL' ? 'TODOS' : category;
            return (
              <Focusable
                key={category}
                id={`logs-filter-${category}`}
                group="profile"
                order={10 + index}
                scrollRef={pageScrollRef}
                scrollOffsetRef={pageOffsetRef}
                onPress={() => setLogCategory(category)}
              >
                <TouchableOpacity
                  focusable={false}
                  onPress={() => setLogCategory(category)}
                  style={[styles.filterChip, active && styles.filterChipActive]}
                >
                  <Text style={[styles.filterChipText, active && styles.filterChipTextActive]}>
                    {label}
                  </Text>
                </TouchableOpacity>
              </Focusable>
            );
          })}
        </View>

        {/* Ações */}
        <View style={styles.logActions}>
          <Focusable
            id="logs-refresh"
            group="profile"
            order={30}
            scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef}
            onPress={handleRefreshLogs}
          >
            <TouchableOpacity focusable={false} onPress={handleRefreshLogs} style={styles.logActionButton}>
              <Text style={styles.logActionText}>Atualizar</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable
            id="logs-copy"
            group="profile"
            order={31}
            scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef}
            onPress={handleCopyLogs}
          >
            <TouchableOpacity focusable={false} onPress={handleCopyLogs} style={styles.logActionButton}>
              <Text style={styles.logActionText}>Copiar</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable
            id="logs-clear"
            group="profile"
            order={32}
            scrollRef={pageScrollRef}
            scrollOffsetRef={pageOffsetRef}
            onPress={handleClearLogs}
          >
            <TouchableOpacity focusable={false} onPress={handleClearLogs} style={[styles.logActionButton, styles.logActionDanger]}>
              <Text style={[styles.logActionText, styles.logActionDangerText]}>Limpar</Text>
            </TouchableOpacity>
          </Focusable>
        </View>

        {/* Registros */}
        {logs.length === 0 ? (
          <Text style={styles.logsEmpty}>
            Nenhum registro{logCategory !== 'ALL' ? ` em ${logCategory}` : ''} até agora.
          </Text>
        ) : (
          logs.map((entry, index) => {
            const expanded = expandedLogId === entry.id;
            const hasDetail = entry.detail && Object.keys(entry.detail).length > 0;
            return (
              <Focusable
                key={entry.id}
                id={`logs-entry-${entry.id}`}
                group="profile"
                order={40 + index}
                scrollRef={pageScrollRef}
                scrollOffsetRef={pageOffsetRef}
                onPress={() => setExpandedLogId(expanded ? null : entry.id)}
              >
                <TouchableOpacity
                  focusable={false}
                  activeOpacity={0.7}
                  onPress={() => setExpandedLogId(expanded ? null : entry.id)}
                  style={styles.logRow}
                >
                  <View style={styles.logRowHeader}>
                    <Text style={[styles.logCategory, { color: logLevelColor(entry.level) }]}>
                      {entry.category}
                    </Text>
                    <Text style={styles.logTime}>{entry.time}</Text>
                    {entry.durationMs != null && (
                      <Text style={styles.logDuration}>{formatDuration(entry.durationMs)}</Text>
                    )}
                    <Text style={[styles.logLevel, { color: logLevelColor(entry.level) }]}>
                      {entry.level.toUpperCase()}
                    </Text>
                  </View>
                  <Text style={styles.logMessage} numberOfLines={expanded ? undefined : 2}>
                    {entry.message}
                  </Text>
                  {expanded && hasDetail && (
                    <Text style={styles.logDetail} selectable>
                      {JSON.stringify(entry.detail, null, 2)}
                    </Text>
                  )}
                  {expanded && !hasDetail && (
                    <Text style={styles.logDetailMuted}>Sem detalhes adicionais.</Text>
                  )}
                </TouchableOpacity>
              </Focusable>
            );
          })
        )}
        {logs.length > 0 && logs.length < logCount && (
          <Text style={styles.logsFooter}>
            Mostrando os {logs.length} registros mais recentes de {logCount}.
          </Text>
        )}
      </View>
    </ScrollView>
    <ApprovedChoicesModal visible={approvalsVisible} onClose={() => setApprovalsVisible(false)} />
    <LyricsPickerModal visible={lyricsSettingsVisible} track={lyricsTrack} returnGroup="profile" returnFocusId="profile-lyrics-settings" onClose={() => setLyricsSettingsVisible(false)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  content: {
    padding: 20,
    paddingBottom: 80,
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
    gap: 12,
    flexDirection: 'row',
    flexWrap: 'wrap',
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
    textAlign: 'center',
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
    marginBottom: 30,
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
  logsSection: {
    width: '100%',
    backgroundColor: '#1c1c1c',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#2e2e2e',
    padding: 16,
  },
  logsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  logsTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#fff',
  },
  logsCount: {
    color: '#1DB954',
    fontSize: 14,
    fontWeight: '600',
  },
  logsHint: {
    color: '#727272',
    fontSize: 12,
    lineHeight: 17,
    marginBottom: 12,
  },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginBottom: 10,
  },
  filterChip: {
    minHeight: 48, justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
    backgroundColor: '#282828',
    borderWidth: 1,
    borderColor: '#333',
    marginRight: 8,
    marginBottom: 8,
  },
  filterChipActive: {
    backgroundColor: '#1DB954',
    borderColor: '#1DB954',
  },
  filterChipText: {
    color: '#b3b3b3',
    fontSize: 12,
    fontWeight: '600',
  },
  filterChipTextActive: {
    color: '#08140c',
  },
  logActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginBottom: 12,
  },
  logActionButton: {
    minHeight: 48, justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 8,
    backgroundColor: '#282828',
    borderWidth: 1,
    borderColor: '#3a3a3a',
    marginRight: 8,
    marginBottom: 8,
  },
  logActionDanger: {
    borderColor: '#ff6b6b',
  },
  logActionText: {
    color: '#e6e6e6',
    fontSize: 13,
    fontWeight: '600',
  },
  logActionDangerText: {
    color: '#ff6b6b',
  },
  logsEmpty: {
    color: '#727272',
    fontSize: 13,
    fontStyle: 'italic',
    paddingVertical: 14,
  },
  logRow: {
    width: '100%',
    borderTopWidth: 1,
    borderTopColor: '#2a2a2a',
    paddingVertical: 10,
  },
  logRowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 3,
  },
  logCategory: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  logTime: {
    color: '#727272',
    fontSize: 11,
    marginLeft: 8,
  },
  logDuration: {
    color: '#9a9a9a',
    fontSize: 11,
    marginLeft: 8,
  },
  logLevel: {
    fontSize: 10,
    fontWeight: '700',
    marginLeft: 'auto',
  },
  logMessage: {
    color: '#d6d6d6',
    fontSize: 13,
    lineHeight: 18,
  },
  logDetail: {
    color: '#9fe0b5',
    fontSize: 11,
    lineHeight: 16,
    fontFamily: 'monospace',
    backgroundColor: '#121212',
    borderRadius: 6,
    padding: 8,
    marginTop: 6,
  },
  logDetailMuted: {
    color: '#727272',
    fontSize: 11,
    marginTop: 4,
  },
  logsFooter: {
    color: '#727272',
    fontSize: 11,
    marginTop: 10,
  },
});
