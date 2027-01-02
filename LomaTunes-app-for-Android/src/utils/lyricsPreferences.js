export function normalizeLyricsDisplay(value = {}) {
  return { fontScale: Math.max(0.75, Math.min(1.8, Number(value?.fontScale) || 1)), contrast: ['normal', 'high'].includes(value?.contrast) ? value.contrast : 'normal', script: ['original', 'romanized', 'both'].includes(value?.script) ? value.script : 'original', language: ['auto', 'ja', 'ko', 'zh'].includes(value?.language) ? value.language : 'auto', subtleAnimation: value?.subtleAnimation === true, showTranslation: value?.showTranslation === true, translationLanguage: ['pt','en','es','fr','de','it','ja','ko','zh-CN','ru','ar','hi'].includes(value?.translationLanguage) ? value.translationLanguage : (value?.showTranslation === true ? 'en' : 'pt') };
}

export function normalizeLyricsChoice(value) {
  if (!value || !Number.isSafeInteger(Number(value.id)) || Number(value.id) <= 0) return null;
  const lines = Array.isArray(value.lines) ? value.lines.filter(line => line && Number.isFinite(line.time) && line.time >= 0 && typeof line.text === 'string').map(line => ({ time: line.time, text: line.text.slice(0, 1000) })).slice(0, 2000).sort((a, b) => a.time - b.time) : [];
  const plainText = typeof value.plainText === 'string' ? value.plainText.trim() : '';
  if (!lines.length && !plainText) return null;
  const result = { id: Number(value.id), source: value.source || 'lrclib', provider: value.provider || value.source || 'lrclib', syncLevel: value.syncLevel || (lines.length ? 'line' : 'plain'), attribution: value.attribution?.name ? value.attribution : { name: 'LRCLIB', url: 'https://lrclib.net' }, title: String(value.title || '').slice(0, 300), artist: String(value.artist || '').slice(0, 300), album: String(value.album || '').slice(0, 300), duration: Number(value.duration) || 0, synced: lines.length > 0, lines, plainText: plainText || null, userApproved: true };
  return JSON.stringify(result).length <= 80000 ? result : null;
}
