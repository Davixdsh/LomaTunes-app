/**
 * Romanization of fetched lyrics (provider lines first, otherwise the
 * native bridge), cached per exact line set. Split from lyricsService;
 * behavior unchanged.
 */

import { startOperation } from './diagnosticsService';
import * as YtDlpBridge from '../native/YtDlpBridge';
import { scheduleBackgroundWork, PRIORITY } from './backgroundWorkScheduler';

const romanizations = new Map();

export async function romanizeLyricsData(data, language = 'auto') {
  if (Array.isArray(data?.romanization?.lines) && data.romanization.lines.some(Boolean)) {
    return { success: true, lines: data.romanization.lines.map((line, i) => line || data.lines?.[i]?.text || ''), language: data.romanization.lang || 'provider' };
  }
  const lines = data?.synced ? (data.lines || []).map(line => line.text) : String(data?.plainText || '').split('\n');
  if (![...lines.join('')].some(char => /\p{L}/u.test(char) && !/\p{Script=Latin}/u.test(char))) return { success: true, lines, language: 'original' };
  const key = JSON.stringify([language, lines]);
  if (romanizations.has(key)) return romanizations.get(key);
  const operation = startOperation('LYRICS', 'Romanização iniciada', { detail: { language, count: lines.length } });
  // Visible-lyrics work, but still one heavy native call: it goes
  // through the gradual scheduler (ahead of next-track lyrics and
  // counterpart, behind next audio) instead of bursting in
  // parallel with extraction at track start. The single whole-song
  // call is preserved on purpose: chunking would change the
  // Python side's whole-song language detection and its zh/ja
  // unavailable semantics.
  const pending = scheduleBackgroundWork({
    label: 'romanization',
    priority: PRIORITY.HIGH + 2,
    run: () => YtDlpBridge.romanizeLyrics(lines, language),
  }).then(result => {
    if (!result?.success || !Array.isArray(result.lines) || result.lines.length !== lines.length || result.lines.some(line => typeof line !== 'string')) {
      operation.warn('Romanização indisponível; preservando original', { code: result?.code || 'INVALID_ROMANIZATION' });
      romanizations.delete(key); return { success: false, error: result?.error || 'Romanização indisponível neste build.' };
    }
    operation.success('Romanização recebida e alinhada', { count: result.lines.length }); return result;
  }).catch(error => { romanizations.delete(key); operation.warn('Falha na romanização', { error: error.message }); return { success: false, error: error.message }; });
  romanizations.set(key, pending);
  if (romanizations.size > 30) romanizations.delete(romanizations.keys().next().value);
  return pending;
}

export function clearRomanizationCache() {
  romanizations.clear();
}
