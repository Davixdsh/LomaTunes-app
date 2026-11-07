/** Per-account recording choices and queue feedback; stable YouTube URLs only. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { collection, doc, getDoc, getDocs, runTransaction } from 'firebase/firestore';
import { getDb, getFirebaseAuth } from '../config/firebase';
import { getQueryData } from './trackIdentificationService';
import { normalizeName, getVideoId } from './artistService';
import { logEvent, startOperation } from './diagnosticsService';
import { normalizeLyricsChoice, normalizeLyricsDisplay } from '../utils/lyricsPreferences';

const PREFIX = '@loma/music-preferences/v1/';
const entries = new Map();
const loads = new Map();
const locks = new Map();
const syncing = new Map();
const libraries = new Map();
const listeners = new Set();
const blank = () => ({ approved: null, rejectedAudioIds: [], feedback: 'neutral', offsets: {}, dataSaver: false, approvedLyrics: null, lyricsDisplay: normalizeLyricsDisplay() });
let sequence = 0;

function normalizePreferences(data = {}) {
  const result = blank();
  const saved = data.approved;
  if (saved && validId(saved.videoId)) result.approved = {
    videoId: saved.videoId, uri: `https://www.youtube.com/watch?v=${saved.videoId}`,
    title: String(saved.title || ''), artist: String(saved.artist || ''), channel: String(saved.channel || ''),
    kind: 'user-approved', sourceType: 'User', confidence: 100, userApproved: true, fallback: false,
  };
  result.rejectedAudioIds = Array.isArray(data.rejectedAudioIds) ? data.rejectedAudioIds.filter(validId) : [];
  result.feedback = ['liked', 'blocked', 'neutral'].includes(data.feedback) ? data.feedback : 'neutral';
  for (const [key, value] of Object.entries(data.offsets || {})) {
    if (/^[A-Za-z0-9_-]{11}_[A-Za-z0-9_-]{11}$/.test(key) && Number.isFinite(value)) result.offsets[key] = Math.max(-120000, Math.min(120000, value));
  }
  result.dataSaver = data.dataSaver === true;
  result.approvedLyrics = normalizeLyricsChoice(data.approvedLyrics);
  result.lyricsDisplay = normalizeLyricsDisplay(data.lyricsDisplay);
  return result;
}

export function getPreferenceScope() {
  try { return getFirebaseAuth().currentUser?.uid || 'guest'; } catch (_) { return 'guest'; }
}
export function recordingPreferenceId(track) {
  const query = getQueryData(track);
  const artist = normalizeName(query.artist || track?.artist || '').replace(/\s+topic$/, '');
  const title = normalizeName(query.titleClean || query.title || track?.title || '');
  return `song_${encodeURIComponent(`${artist}::${title}`)}`;
}
function entryKey(scope, id) { return `${PREFIX}${scope}/${id}`; }
function notify(entry, previous = entry.data) {
  for (const listener of listeners) {
    try { listener({ scope: entry.scope, id: entry.id, sourceChanged: JSON.stringify([previous.approved, previous.rejectedAudioIds]) !== JSON.stringify([entry.data.approved, entry.data.rejectedAudioIds]), settingsChanged: previous.dataSaver !== entry.data.dataSaver, feedbackChanged: previous.feedback !== entry.data.feedback, lyricsChanged: JSON.stringify(previous.approvedLyrics) !== JSON.stringify(entry.data.approvedLyrics), displayChanged: JSON.stringify(previous.lyricsDisplay) !== JSON.stringify(entry.data.lyricsDisplay) }); } catch (error) { console.warn('[MusicPreferences] Listener:', error?.name); }
  }
}
export function onMusicPreferencesChange(listener) { listeners.add(listener); return () => listeners.delete(listener); }
function serialized(key, task) {
  const run = (locks.get(key) || Promise.resolve()).catch(() => {}).then(task);
  locks.set(key, run);
  run.finally(() => { if (locks.get(key) === run) locks.delete(key); }).catch(() => {});
  return run;
}
async function persist(entry) {
  await AsyncStorage.setItem(entryKey(entry.scope, entry.id), JSON.stringify({ data: entry.data, pending: entry.pending }));
}
async function load(id, scope = getPreferenceScope()) {
  const key = entryKey(scope, id);
  if (entries.has(key)) return entries.get(key);
  if (loads.has(key)) return loads.get(key);
  const promise = (async () => {
    let stored = null;
    try { stored = JSON.parse(await AsyncStorage.getItem(key) || 'null'); }
    catch (error) { logEvent('CACHE', 'Preferências locais indisponíveis', { level: 'warn', detail: { error: error.message } }); }
    const entry = { scope, id, data: normalizePreferences(stored?.data), pending: Array.isArray(stored?.pending) ? stored.pending : [], lastSync: 0, cloud: scope === 'guest' ? 'local' : 'pending' };
    entries.set(key, entry);
    return entry;
  })().finally(() => loads.delete(key));
  loads.set(key, promise);
  return promise;
}
export function applyMusicPreference(data, action) {
  const next = normalizePreferences(data);
  if (action.type === 'approve') {
    next.approved = action.source;
    next.rejectedAudioIds = next.rejectedAudioIds.filter(id => id !== action.source.videoId);
  } else if (action.type === 'reject') {
    if (!next.rejectedAudioIds.includes(action.videoId)) next.rejectedAudioIds.push(action.videoId);
    if (next.approved?.videoId === action.videoId) next.approved = null;
  } else if (action.type === 'allow') {
    next.rejectedAudioIds = next.rejectedAudioIds.filter(id => id !== action.videoId);
  } else if (action.type === 'unpin') next.approved = null;
  else if (action.type === 'feedback') next.feedback = action.value;
  else if (action.type === 'offset') next.offsets[action.pair] = Math.max(-120000, Math.min(120000, Math.round(Number(action.value) || 0)));
  else if (action.type === 'dataSaver') next.dataSaver = action.value === true;
  else if (action.type === 'lyrics') next.approvedLyrics = normalizeLyricsChoice(action.value);
  else if (action.type === 'lyricsDisplay') next.lyricsDisplay = normalizeLyricsDisplay({ ...next.lyricsDisplay, ...action.value });
  return next;
}
async function sync(entry) {
  if (entry.scope === 'guest' || getPreferenceScope() !== entry.scope) return false;
  const key = entryKey(entry.scope, entry.id);
  if (syncing.has(key)) return syncing.get(key);
  let completed = false;
  const run = (async () => {
    const sent = [...entry.pending];
    const operation = startOperation('CACHE', 'Sincronizando preferências no Firebase', { detail: { id: entry.id, actions: sent.length } });
    try {
      const reference = doc(getDb(), 'users', entry.scope, 'MusicPreferences', entry.id);
      let cloudData;
      if (sent.length) {
        cloudData = await runTransaction(getDb(), async transaction => {
          const snapshot = await transaction.get(reference);
          const updated = sent.reduce(applyMusicPreference, { ...blank(), ...(snapshot.exists() ? snapshot.data() : {}) });
          transaction.set(reference, { ...updated, updatedAt: new Date().toISOString() }, { merge: true });
          return updated;
        });
      } else {
        const snapshot = await getDoc(reference);
        cloudData = snapshot.exists() ? snapshot.data() : blank();
      }
      await serialized(key, async () => {
        const sentIds = new Set(sent.map(action => action.id));
        entry.pending = entry.pending.filter(action => !sentIds.has(action.id));
        const previous = entry.data;
        entry.data = entry.pending.reduce(applyMusicPreference, normalizePreferences(cloudData));
        entry.cloud = entry.pending.length ? 'pending' : 'synced';
        entry.lastSync = Date.now();
        await persist(entry);
        notify(entry, previous);
      });
      completed = true;
      if (entry.pending.length) operation.warn('Lote sincronizado; novas alterações aguardam envio', { pending: entry.pending.length });
      else operation.success('Preferências sincronizadas no Firebase', { writes: sent.length });
      return true;
    } catch (error) {
      entry.cloud = 'pending';
      operation.warn('Preferências locais; sincronização pendente', { code: error.code || error.name });
      return false;
    }
  })().finally(() => {
    syncing.delete(key);
    // Drain only new work after a successful batch. Failed requests wait for
    // the next read/retry instead of looping while the device is offline.
    if (completed && entry.pending.length && getPreferenceScope() === entry.scope) sync(entry);
  });
  syncing.set(key, run);
  return run;
}
async function bounded(promise, ms = 900) {
  let timer;
  try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); })]); }
  finally { clearTimeout(timer); }
}
function snapshot(entry) { return { ...entry.data, scope: entry.scope, cloud: entry.cloud, pending: entry.pending.length }; }
async function read(id, options = {}) {
  const entry = await load(id);
  if (options.cloud !== false && (entry.pending.length || Date.now() - entry.lastSync > 30000)) await bounded(sync(entry));
  return snapshot(entry);
}
export function getSongPreferences(track, options) { return read(recordingPreferenceId(track), options); }
export function getPlayerPreferences(options) { return read('player_settings', options); }
async function mutate(id, action) {
  const entry = await load(id);
  const key = entryKey(entry.scope, id);
  const operation = startOperation('CACHE', 'Salvando preferência musical', { detail: { id, action: action.type } });
  try {
    await serialized(key, async () => {
      const change = { ...action, id: `${Date.now()}-${++sequence}` };
      const previous = { data: entry.data, pending: entry.pending };
      entry.data = applyMusicPreference(entry.data, change);
      entry.pending = entry.scope === 'guest' ? [] : [...entry.pending, change];
      try { await persist(entry); } catch (error) { Object.assign(entry, previous); throw error; }
      notify(entry, previous.data);
    });
    operation.success('Preferência gravada no aparelho', { cloudPending: entry.pending.length });
  } catch (error) {
    operation.fail('Preferência não foi gravada', { error: error.code || error.message });
    throw error;
  }
  await bounded(sync(entry), 1500);
  return snapshot(entry);
}
function validId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id); }
export function approveStudioVersion(track, source) {
  const videoId = getVideoId(source) || source?.videoId;
  if (!validId(videoId)) return Promise.reject(new Error('Versão sem ID de vídeo válido.'));
  const saved = { videoId, uri: `https://www.youtube.com/watch?v=${videoId}`, title: String(source.title || track.title || ''),
    artist: String(source.artist || track.artist || ''), channel: String(source.channel || ''), kind: 'user-approved', sourceType: 'User', confidence: 100, fallback: false, userApproved: true };
  return mutate(recordingPreferenceId(track), { type: 'approve', source: saved });
}
export function rejectStudioVersion(track, source) {
  const videoId = getVideoId(source) || source?.videoId;
  if (!validId(videoId)) return Promise.reject(new Error('Versão sem ID de vídeo válido.'));
  return mutate(recordingPreferenceId(track), { type: 'reject', videoId });
}
export function allowStudioVersion(track, videoId) { return mutate(recordingPreferenceId(track), { type: 'allow', videoId }); }
export function clearApprovedStudio(track) { return mutate(recordingPreferenceId(track), { type: 'unpin' }); }
export function setSongFeedback(track, value) {
  if (!['liked', 'blocked', 'neutral'].includes(value)) return Promise.reject(new Error('Preferência inválida.'));
  return mutate(recordingPreferenceId(track), { type: 'feedback', value });
}
export function sourcePairKey(audio, video) {
  const a = audio?.videoId || getVideoId(audio), v = video?.videoId || getVideoId(video);
  return validId(a) && validId(v) ? `${a}_${v}` : null;
}
export function setPairOffset(track, audio, video, offsetMs) {
  const pair = sourcePairKey(audio, video);
  if (!pair) return Promise.reject(new Error('Prepare áudio e clipe antes de ajustar.'));
  return mutate(recordingPreferenceId(track), { type: 'offset', pair, value: offsetMs });
}
export function setDataSaver(value) { return mutate('player_settings', { type: 'dataSaver', value }); }
export function approveLyricsVersion(track, value) {
  const lyrics = normalizeLyricsChoice(value);
  if (!lyrics) return Promise.reject(new Error('A letra está vazia, inválida ou excede o limite de tamanho.'));
  return mutate(recordingPreferenceId(track), { type: 'lyrics', value: lyrics });
}
export function clearApprovedLyrics(track) { return mutate(recordingPreferenceId(track), { type: 'lyrics', value: null }); }
export function setLyricsDisplay(value) { return mutate('player_settings', { type: 'lyricsDisplay', value }); }
export async function retryMusicPreferenceSync(track) {
  const entry = await load(recordingPreferenceId(track));
  await bounded(sync(entry), 1500);
  const settings = await load('player_settings');
  await bounded(sync(settings), 1500);
  return snapshot(entry);
}

// Fetch user feedback once per five minutes; keep local edits if cloud is slow/offline.
async function syncLibrary() {
  const scope = getPreferenceScope();
  const existing = libraries.get(scope);
  if (existing && Date.now() - existing.at < 300000) return existing.promise;
  const promise = (async () => {
    if (scope === 'guest') return;
    try {
      const result = await getDocs(collection(getDb(), 'users', scope, 'MusicPreferences'));
      const merges = [];
      result.forEach(document => merges.push((async () => {
        const entry = await load(document.id, scope);
        await serialized(entryKey(scope, document.id), async () => {
          const previous = entry.data;
          entry.data = entry.pending.reduce(applyMusicPreference, normalizePreferences(document.data()));
          await persist(entry);
          notify(entry, previous);
        });
      })()));
      await Promise.all(merges);
    } catch (error) { logEvent('CACHE', 'Feedback da fila sem sincronização', { level: 'warn', detail: { code: error.code || error.name } }); }
  })();
  libraries.set(scope, { at: Date.now(), promise });
  return promise;
}
export async function personalizeQueue(tracks) {
  await bounded(syncLibrary());
  const preferences = await Promise.all(tracks.map(track => getSongPreferences(track, { cloud: false })));
  return tracks.map((track, index) => ({ track, preference: preferences[index], index }))
    .filter(item => item.preference.feedback !== 'blocked')
    .sort((a, b) => Number(b.preference.feedback === 'liked') - Number(a.preference.feedback === 'liked') || a.index - b.index)
    .map(item => item.track);
}
