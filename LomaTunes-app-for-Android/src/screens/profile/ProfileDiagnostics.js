import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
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
 * Copy without a new dependency: use React Native's own Clipboard when
 * available and, if it does not exist in the build, open sharing.
 */
async function copyText(text) {
  try {
    const { Clipboard } = require('react-native');
    if (Clipboard?.setString) {
      Clipboard.setString(text);
      return 'clipboard';
    }
  } catch (_) {
    // Fall through to sharing.
  }
  try {
    await Share.share({ message: text });
    return 'share';
  } catch (_) {
    return 'none';
  }
}

/**
 * Profile Diagnostics and Logs, on its own screen (Profile > button
 * below About). Self-contained component: has its own state, change
 * subscription and actions.
 */
export default function ProfileDiagnostics({ pageScrollRef, pageOffsetRef }) {
  const [logCategory, setLogCategory] = useState('ALL');
  const [logs, setLogs] = useState([]);
  const [logCount, setLogCount] = useState(0);
  const [performanceSummary, setPerformanceSummary] = useState([]);
  const [expandedLogId, setExpandedLogId] = useState(null);
  const [confirmingClear, setConfirmingClear] = useState(false);

  const refreshLogs = useCallback(() => {
    setLogs(getLogs({ category: logCategory, limit: LOG_DISPLAY_LIMIT }));
    setLogCount(getLogCount());
    setPerformanceSummary(getPerformanceSummary());
  }, [logCategory]);

  // Batch diagnostics updates while the Profile is in focus.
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

  // Inline confirmation, not Alert.alert: its buttons are unreliable
  // on Windows (same reason the history opt-in moved inline).
  const handleClearLogs = useCallback(() => setConfirmingClear(true), []);
  const confirmClearLogs = useCallback(async () => {
    setConfirmingClear(false);
    await clearLogs();
    setExpandedLogId(null);
    refreshLogs();
  }, [refreshLogs]);

  const handleRefreshLogs = useCallback(() => {
    refreshLogs();
    logEvent('REFRESH', 'Diagnósticos: snapshot aplicado à interface', { detail: { type: 'diagnostics', count: getLogCount() } });
  }, [refreshLogs]);

  // Diagnostics and Logs screen content.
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

      {/* Category filters */}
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

      {/* Actions */}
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

      {confirmingClear && (
        <View>
          <Text style={styles.logsHint}>Remover todos os registros de diagnóstico deste dispositivo?</Text>
          <View style={styles.logActions}>
            <Focusable id="logs-clear-confirm" group="profile" order={33}
              scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
              onPress={confirmClearLogs}>
              <TouchableOpacity focusable={false} onPress={confirmClearLogs}
                style={[styles.logActionButton, styles.logActionDanger]}>
                <Text style={[styles.logActionText, styles.logActionDangerText]}>Limpar</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id="logs-clear-cancel" group="profile" order={34}
              scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
              onPress={() => setConfirmingClear(false)}>
              <TouchableOpacity focusable={false} onPress={() => setConfirmingClear(false)}
                style={styles.logActionButton}>
                <Text style={styles.logActionText}>Cancelar</Text>
              </TouchableOpacity>
            </Focusable>
          </View>
        </View>
      )}

      {/* Records */}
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
