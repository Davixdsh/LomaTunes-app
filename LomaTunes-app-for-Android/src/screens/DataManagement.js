/**
 * Gerenciamento de dados e cache — opened from Profile.
 *
 * The cache-clear buttons that used to live directly in Profile moved
 * here, together with clear-all-cache and clear-app-data. Every action
 * confirms first and says exactly what it removes.
 */
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, ScrollView, TouchableOpacity, StyleSheet } from 'react-native';

import Focusable from '../components/Focusable';
import { clearLyricsCache } from '../services/lyricsService';
import { clearMediaCache } from '../services/cacheMaintenanceService';
import { clearCoverCache } from '../services/coverCacheService';
import { clearAllCache, clearProfileData, clearAppData, getStorageUsage } from '../services/dataManagementService';
import { deleteAllOfflineDownloads } from '../services/offlineService';

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const ACTIONS = [
  {
    id: 'all-cache', label: 'Limpar todo o cache', run: clearAllCache,
    confirm: 'Apagar todo o cache (letras, músicas, videoclipes e capas)? Seus dados, contas e a sessão web permanecem — limpar cache não desconecta nada.',
  },
  {
    id: 'lyrics', label: 'Limpar cache de letras', run: clearLyricsCache,
    confirm: 'Apagar somente: cache de letras? Os outros caches e seus dados permanecem.',
  },
  {
    id: 'audio', label: 'Limpar cache de músicas', run: () => clearMediaCache('audio'),
    confirm: 'Apagar somente: cache de músicas? Os outros caches e seus dados permanecem.',
  },
  {
    id: 'video', label: 'Limpar cache de videoclipes', run: () => clearMediaCache('video'),
    confirm: 'Apagar somente: cache de videoclipes? Os outros caches e seus dados permanecem.',
  },
  {
    id: 'covers', label: 'Limpar cache de capas', run: clearCoverCache,
    confirm: 'Apagar somente: cache de capas? Os outros caches e seus dados permanecem.',
  },
  {
    id: 'downloads', label: 'Apagar todas as músicas baixadas', run: deleteAllOfflineDownloads, danger: true,
    confirm: 'Apagar todas as músicas baixadas deste perfil, incluindo os arquivos de áudio e capa? As playlists e os outros dados permanecem.',
  },
  {
    id: 'profile-data', label: 'Limpar dados do perfil', run: clearProfileData, danger: true,
    confirm: 'Apagar os dados do perfil ativo (playlists, favoritos, histórico, recomendações, preferências, downloads registrados e cache), incluindo a cópia sincronizada na conta, e sair da conta Google e apagar a sessão web deste perfil? Os outros perfis não são afetados.',
  },
  {
    id: 'data', label: 'Limpar dados do aplicativo', run: clearAppData, danger: true,
    confirm: 'Apagar TODOS os dados do aplicativo: todos os perfis, playlists, favoritos, histórico, recomendações, preferências, downloads registrados e cache, incluindo a cópia sincronizada na conta, e sair de todas as contas Google, apagar todas as sessões web e sair do LomaTunes?',
  },
];

export default function DataManagementScreen({ navigation }) {
  const [confirming, setConfirming] = useState(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState(null);
  const refreshUsage = () => { getStorageUsage().then(setUsage).catch(() => {}); };
  useEffect(refreshUsage, []);
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  const execute = async (action) => {
    setBusy(true); setConfirming(null);
    try {
      const result = await action.run();
      setStatus(result?.success === false
        ? `${action.label}: ${result.error || 'falhou.'}`
        : `${action.label}: concluído${result?.removed != null ? ` (${result.removed} item(ns))` : ''}.`);
    } catch (error) {
      setStatus(`${action.label}: erro — ${error?.message || error}`);
    } finally { setBusy(false); refreshUsage(); }
  };

  const confirmingAction = ACTIONS.find(a => a.id === confirming);

  return (
    <ScrollView
      ref={pageScrollRef}
      style={styles.container}
      contentContainerStyle={styles.content}
      onScroll={event => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      scrollEnabled
      showsVerticalScrollIndicator
      persistentScrollbar
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.title}>Gerenciamento de dados e cache</Text>
      <Text style={styles.info}>
        Cache é descartável e volta sozinho ao usar o aplicativo. Dados são suas
        playlists locais, favoritos, histórico, recomendações e preferências.
      </Text>
      {!!usage && (
        <Text style={styles.info}>
          {`Músicas baixadas: ${usage.downloads.count} (${formatBytes(usage.downloads.bytes)})\n`}
          {`Cache de músicas: ${formatBytes(usage.media?.audio?.bytes)}\n`}
          {`Cache de videoclipes: ${formatBytes(usage.media?.video?.bytes)}\n`}
          {`Cache de letras, capas e buscas: ${formatBytes(usage.keyCacheBytes)}\n`}
          {`Dados do aplicativo: ${formatBytes(usage.dataBytes)}\n`}
          {`Total: ${formatBytes(usage.totalBytes)}`}
        </Text>
      )}

      {ACTIONS.map((action, index) => (
        <Focusable key={action.id} id={`data-management-${action.id}`} group="profile"
          order={index} scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
          onPress={() => { if (!busy) setConfirming(action.id); }}>
          <TouchableOpacity focusable={false} disabled={busy} activeOpacity={0.8}
            style={action.danger ? styles.dangerButton : styles.button}
            onPress={() => { if (!busy) setConfirming(action.id); }}>
            <Text style={styles.buttonText}>{action.label}</Text>
          </TouchableOpacity>
        </Focusable>
      ))}

      {confirmingAction && (
        <View style={styles.confirmBox}>
          <Text style={styles.info}>{confirmingAction.confirm}</Text>
          <Focusable id="data-management-confirm" group="profile" order={10}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => execute(confirmingAction)}>
            <TouchableOpacity focusable={false} style={styles.dangerButton}
              onPress={() => execute(confirmingAction)}>
              <Text style={styles.buttonText}>Confirmar</Text>
            </TouchableOpacity>
          </Focusable>
          <Focusable id="data-management-cancel" group="profile" order={11}
            scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
            onPress={() => setConfirming(null)}>
            <TouchableOpacity focusable={false} style={styles.button}
              onPress={() => setConfirming(null)}>
              <Text style={styles.buttonText}>Cancelar</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}

      {!!status && <Text accessibilityLiveRegion="polite" style={styles.info}>{status}</Text>}

      <Focusable id="data-management-back" group="profile" order={12}
        scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
        onPress={() => navigation.goBack()}>
        <TouchableOpacity focusable={false} style={styles.button}
          onPress={() => navigation.goBack()}>
          <Text style={styles.buttonText}>Voltar</Text>
        </TouchableOpacity>
      </Focusable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  content: { padding: 24, paddingBottom: 46, width: '100%', maxWidth: 900, alignSelf: 'center' },
  title: { color: '#fff', fontSize: 26, fontWeight: 'bold', marginBottom: 10 },
  info: { color: '#b3b3b3', fontSize: 15, lineHeight: 21, marginBottom: 16 },
  button: {
    backgroundColor: '#282828', borderRadius: 29, minHeight: 58,
    paddingHorizontal: 20, justifyContent: 'center', alignItems: 'center', marginBottom: 14,
  },
  dangerButton: {
    backgroundColor: '#5a1f1f', borderRadius: 29, minHeight: 58,
    paddingHorizontal: 20, justifyContent: 'center', alignItems: 'center', marginBottom: 14,
  },
  buttonText: { color: '#fff', fontSize: 15, fontWeight: '700', textAlign: 'center' },
  confirmBox: { marginTop: 6, marginBottom: 10 },
});
