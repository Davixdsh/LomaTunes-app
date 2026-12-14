import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  Alert,
  Share,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import Focusable from '../../components/Focusable';
import {
  DIAGNOSTIC_CATEGORIES,
  getLogs,
  getLogCount,
  getPerformanceSummary,
  getLogsText,
  clearLogs,
  onDiagnosticsChange,
  logEvent,
} from '../../services/diagnosticsService';
import styles from './Profile.styles';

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

/**
 * Diagnóstico e Logs do Perfil (sempre no fim da página). Componente
 * autocontido: possui seu próprio estado, assinatura de mudanças e ações.
 */
export default function ProfileDiagnostics({ pageScrollRef, pageOffsetRef }) {
  const [logCategory, setLogCategory] = useState('ALL');
  const [logs, setLogs] = useState([]);
  const [logCount, setLogCount] = useState(0);
  const [performanceSummary, setPerformanceSummary] = useState([]);
  const [expandedLogId, setExpandedLogId] = useState(null);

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

  // Diagnóstico e Logs (sempre no fim da página).
  return (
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
  );
}
