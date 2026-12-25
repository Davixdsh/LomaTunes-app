/**
 * Recording/lyric choices and personal queue/display preferences,
 * stored only on this device, per local profile. Older builds also
 * kept copies under a per-account scope inside the same profile;
 * the first read after updating consolidates those scopes into the
 * profile's local scope and removes the emptied keys, so approved
 * versions, approved lyrics, favorites/feedback, offsets and display
 * settings already on the device stay in effect. Nothing here is
 * shared with other devices or other people anymore.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getQueryData } from './trackIdentificationService';
import { normalizeName, getVideoId, cleanArtistName, cleanNormalizedArtistKey } from './artistService';
import { logEvent, startOperation } from './diagnosticsService';
import { normalizeLyricsChoice, normalizeLyricsDisplay } from '../utils/lyricsPreferences';
import { profileScopedScope } from './profileService';

const PREFIX = '@loma/music-preferences/v1/';
const entries = new Map();
const loads = new Map();
const locks = new Map();
const listeners = new Set();
const blank = () => ({ approved: null, rejectedAudioIds: [], feedback: 'neutral', offsets: {}, dataSaver: false, approvedLyrics: null, lyricsDisplay: normalizeLyricsDisplay() });
const KNOWLEDGE_FIELDS = ['approved', 'rejectedAudioIds', 'approvedLyrics', 'offsets'];
const knowledgeData = data => Object.fromEntries(KNOWLEDGE_FIELDS.map(key => [key, data[key]]));
const hasKnowledge = data => !!(data.approved || data.approvedLyrics || data.rejectedAudioIds?.length || Object.keys(data.offsets || {}).length);

function normalizePreferences(data = {}) {
  const result = blank();
  const saved = data.approved;
  if (saved && validId(saved.videoId)) result.approved = {
    videoId: saved.videoId, uri: `https://www.youtube.com/watch?v=${saved.videoId}`,
    title: String(saved.title || ''), artist: cleanArtistName(saved.artist), channel: cleanArtistName(saved.channel),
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

export function resetMusicPreferencesMemory() {
  entries.clear(); loads.clear();
  aliasChecked.clear(); aliasLoads.clear(); allKeysPromise = null;
  consolidatedScopes.clear();
}

export function getPreferenceScope() {
  // One local scope per local profile; extra profiles keep their own
  // preferences/likes/feedback, isolated from the default profile.
  return profileScopedScope('guest');
}
function identityParts(track) {
  const query = getQueryData(track);
  const artist = cleanNormalizedArtistKey(
    normalizeName(cleanArtistName(query.artist) || cleanArtistName(track?.artist))
      .replace(/\s+topic$/, ''));
  const title = normalizeName(query.titleClean || query.title || track?.title || '');
  return { artist, title: title || getVideoId(track) || '', query };
}

function idFromIdentity(artist, title) {
  const identity = `${artist}::${title}`;
  const id = `song_${encodeURIComponent(identity)}`;
  if (id.length <= 1200) return id;
  // Keep storage keys bounded: Unicode code points stay intact and a
  // stable 64-bit suffix covers unusually long recording names.
  let left = 0x811c9dc5, right = 0x9e3779b9;
  for (let index = 0; index < identity.length; index++) { left = Math.imul(left ^ identity.charCodeAt(index), 16777619); right = Math.imul(right ^ identity.charCodeAt(index), 2246822519); }
  return `song_${encodeURIComponent([...identity].slice(0, 80).join(''))}_${(left >>> 0).toString(16).padStart(8, '0')}${(right >>> 0).toString(16).padStart(8, '0')}`;
}

export function recordingPreferenceId(track) {
  const { artist, title } = identityParts(track);
  return idFromIdentity(artist, title);
}

// Ids an older build may have written for this recording while the
// artist was contaminated ("M\u00fasica \u2022 X" -> "musica x", the whole
// subtitle, or the category alone). Reading them is an ALIAS only:
// knowledge is copied into the clean id and the legacy local entry
// is never deleted or rewritten.
const LEGACY_CATEGORY_PREFIXES = ['musica', 'song', 'music', 'video',
  'clipe', 'clip', 'cancion', 'chanson', 'single', 'album', 'ep', 'playlist'];
export function legacyRecordingPreferenceIds(track) {
  const { artist, title, query } = identityParts(track);
  const forms = [];
  const add = (form) => { if (form && !forms.includes(form)) forms.push(form); };
  // Exact contaminated form, when the caller still holds the old track.
  add(normalizeName(query.artist || '').replace(/\s+topic$/, ''));
  add(normalizeName(track?.artist || '').replace(/\s+topic$/, ''));
  for (const category of LEGACY_CATEGORY_PREFIXES) {
    if (artist) add(`${category} ${artist}`);
  }
  for (const category of ['musica', 'song', 'music', 'video']) add(category);
  if (artist) {
    add(`${artist} album`); add(`${artist} single`); add(`${artist} ep`);
    add(`musica ${artist} album`); add(`musica ${artist} single`);
  }
  const cleanId = idFromIdentity(artist, title);
  return forms
    .filter(form => form && form !== artist)
    .map(form => idFromIdentity(form, title))
    .filter(id => id !== cleanId);
}

/** Primary wins; fallback only fills what primary does not know. */
function mergePreferenceData(primary, fallback) {
  const main = normalizePreferences(primary);
  const extra = normalizePreferences(fallback);
  return normalizePreferences({
    approved: main.approved || extra.approved,
    rejectedAudioIds: [...new Set([...main.rejectedAudioIds, ...extra.rejectedAudioIds])],
    feedback: main.feedback !== 'neutral' ? main.feedback : extra.feedback,
    offsets: { ...extra.offsets, ...main.offsets },
    dataSaver: main.dataSaver,
    approvedLyrics: main.approvedLyrics || extra.approvedLyrics,
    lyricsDisplay: main.lyricsDisplay,
  });
}

const aliasChecked = new Set();
const aliasLoads = new Map();
let allKeysPromise = null;
function existingStorageKeys() {
  if (!allKeysPromise) {
    allKeysPromise = (typeof AsyncStorage.getAllKeys === 'function'
      ? AsyncStorage.getAllKeys() : Promise.resolve(null))
      .then(keys => (Array.isArray(keys) ? new Set(keys.map(String)) : null))
      .catch(() => null);
  }
  return allKeysPromise;
}
function invalidateAliasIndex() {
  aliasChecked.clear();
  allKeysPromise = null;
}

/**
 * Copy any legacy contaminated-id knowledge for this track into the
 * clean id, in local storage. Runs once per song per session; the
 * storage key list is scanned once, so a queue full of songs does
 * not fan out into per-song reads when no legacy entry exists.
 */
async function ensureLegacyAlias(track) {
  const scope = getPreferenceScope();
  const id = recordingPreferenceId(track);
  const entry = await load(id, scope);
  entry.legacyIds = legacyRecordingPreferenceIds(track);
  const checkKey = `${scope}/${id}`;
  // Concurrent callers must wait for the same alias run: returning
  // early here would let a later mutation overtake an earlier one
  // that is still waiting for the alias merge.
  if (aliasLoads.has(checkKey)) return aliasLoads.get(checkKey);
  if (aliasChecked.has(checkKey)) return entry;
  const run = (async () => {
    // A stored clean entry is authoritative, even when it was
    // cleared to blank: legacy knowledge must not resurrect what
    // the person removed. Track mutations alias-check before they
    // create the clean entry, so nothing is lost by skipping here.
    const cleanStored = await AsyncStorage.getItem(entryKey(scope, id));
    if (cleanStored) { aliasChecked.add(checkKey); return entry; }
    const knownKeys = await existingStorageKeys();
    {
      for (const legacyId of entry.legacyIds) {
        const key = entryKey(scope, legacyId);
        if (knownKeys && !knownKeys.has(key)) continue;
        let stored = null;
        try { stored = JSON.parse(await AsyncStorage.getItem(key) || 'null'); }
        catch (_) { stored = null; }
        if (!stored?.data) continue;
        const legacyData = normalizePreferences(stored.data);
        if (!hasKnowledge(legacyData) && legacyData.feedback === 'neutral') continue;
        await serialized(entryKey(scope, id), async () => {
          const previous = entry.data;
          entry.data = mergePreferenceData(entry.data, legacyData);
          await persist(entry);
          notify(entry, previous);
        });
      }
    }
    aliasChecked.add(checkKey);
    return entry;
  })().catch(() => entry).finally(() => aliasLoads.delete(checkKey));
  aliasLoads.set(checkKey, run);
  return run;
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
  await AsyncStorage.setItem(entryKey(entry.scope, entry.id), JSON.stringify({ data: entry.data }));
}
async function load(id, scope = getPreferenceScope()) {
  const key = entryKey(scope, id);
  if (entries.has(key)) return entries.get(key);
  if (loads.has(key)) return loads.get(key);
  const promise = (async () => {
    let stored = null;
    try { stored = JSON.parse(await AsyncStorage.getItem(key) || 'null'); }
    catch (error) { logEvent('CACHE', 'Preferências locais indisponíveis', { level: 'warn', detail: { error: error.message } }); }
    // A stored pending-action queue from an older build is ignored:
    // its effects are already applied in the stored data itself.
    const entry = { scope, id, data: normalizePreferences(stored?.data) };
    entries.set(key, entry);
    return entry;
  })().finally(() => loads.delete(key));
  loads.set(key, promise);
  return promise;
}

/**
 * Consolidate preference scopes an older build left inside this
 * local profile into the profile's local scope, once per scope per
 * session. The local copy wins field by field; the older copy only
 * fills what the local one does not know (mergePreferenceData), and
 * its key is removed only after the merged copy is persisted. A
 * corrupt entry is left untouched and retried on the next launch.
 */
const consolidatedScopes = new Set();
let consolidationPromise = null;

function scopeBelongsToProfile(scope, targetScope) {
  const match = /^profile:([A-Za-z0-9_-]+):/.exec(targetScope);
  if (match) return scope.startsWith(`profile:${match[1]}:`);
  return !scope.startsWith('profile:');
}

async function consolidatePreferenceScopes() {
  const target = getPreferenceScope();
  if (consolidatedScopes.has(target)) return;
  if (consolidationPromise) return consolidationPromise;
  consolidationPromise = (async () => {
    consolidatedScopes.add(target);
    try {
      if (typeof AsyncStorage.getAllKeys !== 'function') return;
      const keys = await AsyncStorage.getAllKeys();
      for (const key of keys) {
        const text = String(key);
        if (!text.startsWith(PREFIX)) continue;
        const rest = text.slice(PREFIX.length);
        const slash = rest.indexOf('/');
        if (slash <= 0) continue;
        const scope = rest.slice(0, slash);
        const id = rest.slice(slash + 1);
        if (scope === target || !scopeBelongsToProfile(scope, target)) continue;
        let stored = null;
        try { stored = JSON.parse(await AsyncStorage.getItem(text) || 'null'); }
        catch (_) { continue; }
        if (!stored?.data) continue;
        const targetStored = await AsyncStorage.getItem(entryKey(target, id));
        const entry = await load(id, target);
        await serialized(entryKey(target, id), async () => {
          const previous = entry.data;
          // No local copy yet: the older copy moves over whole, so
          // settings like dataSaver/lyricsDisplay survive too.
          entry.data = targetStored
            ? mergePreferenceData(entry.data, normalizePreferences(stored.data))
            : normalizePreferences(stored.data);
          await persist(entry);
          notify(entry, previous);
        });
        await AsyncStorage.removeItem(text);
        entries.delete(entryKey(scope, id));
      }
      invalidateAliasIndex();
    } catch (error) {
      consolidatedScopes.delete(target);
      logEvent('CACHE', 'Consolidação local de preferências pendente', { level: 'warn', detail: { error: error.message } });
    }
  })().finally(() => { consolidationPromise = null; });
  return consolidationPromise;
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
  else if (action.type === 'clearKnowledge') Object.assign(next, knowledgeData(blank()));
  return next;
}
function snapshot(entry) { return { ...entry.data, scope: entry.scope }; }
async function read(id) {
  await consolidatePreferenceScopes();
  const entry = await load(id);
  if (entry.scope !== getPreferenceScope()) return read(id);
  return snapshot(entry);
}
export async function getSongPreferences(track) {
  await consolidatePreferenceScopes();
  await ensureLegacyAlias(track).catch(() => null);
  return read(recordingPreferenceId(track));
}
async function mutateForTrack(track, action) {
  await consolidatePreferenceScopes();
  await ensureLegacyAlias(track).catch(() => null);
  return mutate(recordingPreferenceId(track), action);
}
export function getPlayerPreferences() { return read('player_settings'); }
async function mutate(id, action) {
  await consolidatePreferenceScopes();
  const entry = await load(id);
  const key = entryKey(entry.scope, id);
  const operation = startOperation('CACHE', 'Salvando preferência musical', { detail: { id, action: action.type } });
  try {
    await serialized(key, async () => {
      const previous = entry.data;
      entry.data = applyMusicPreference(entry.data, action);
      try { await persist(entry); } catch (error) { entry.data = previous; throw error; }
      notify(entry, previous);
    });
    operation.success('Preferência gravada no aparelho');
  } catch (error) {
    operation.fail('Preferência não foi gravada', { error: error.code || error.message });
    throw error;
  }
  return snapshot(entry);
}
function validId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id); }
export function approveStudioVersion(track, source) {
  const videoId = getVideoId(source) || source?.videoId;
  if (!validId(videoId)) return Promise.reject(new Error('Versão sem ID de vídeo válido.'));
  const saved = { videoId, uri: `https://www.youtube.com/watch?v=${videoId}`, title: String(source.title || track.title || ''),
    artist: cleanArtistName(source.artist) || cleanArtistName(track.artist), channel: cleanArtistName(source.channel), kind: 'user-approved', sourceType: 'User', confidence: 100, fallback: false, userApproved: true };
  return mutateForTrack(track, { type: 'approve', source: saved });
}
export function rejectStudioVersion(track, source) {
  const videoId = getVideoId(source) || source?.videoId;
  if (!validId(videoId)) return Promise.reject(new Error('Versão sem ID de vídeo válido.'));
  return mutateForTrack(track, { type: 'reject', videoId });
}
export function allowStudioVersion(track, videoId) { return mutateForTrack(track, { type: 'allow', videoId }); }
export function clearApprovedStudio(track) { return mutateForTrack(track, { type: 'unpin' }); }
export function setSongFeedback(track, value) {
  if (!['liked', 'blocked', 'neutral'].includes(value)) return Promise.reject(new Error('Preferência inválida.'));
  return mutateForTrack(track, { type: 'feedback', value });
}
export function sourcePairKey(audio, video) {
  const a = audio?.videoId || getVideoId(audio), v = video?.videoId || getVideoId(video);
  return validId(a) && validId(v) ? `${a}_${v}` : null;
}
export function setPairOffset(track, audio, video, offsetMs) {
  const pair = sourcePairKey(audio, video);
  if (!pair) return Promise.reject(new Error('Prepare áudio e clipe antes de ajustar.'));
  return mutateForTrack(track, { type: 'offset', pair, value: offsetMs });
}
export function setDataSaver(value) { return mutate('player_settings', { type: 'dataSaver', value }); }
export function approveLyricsVersion(track, value) {
  const lyrics = normalizeLyricsChoice(value);
  if (!lyrics) return Promise.reject(new Error('A letra está vazia, inválida ou excede o limite de tamanho.'));
  return mutateForTrack(track, { type: 'lyrics', value: lyrics });
}
export function clearApprovedLyrics(track) { return mutateForTrack(track, { type: 'lyrics', value: null }); }
export function clearSavedChoice(id, type = 'all') {
  if (!String(id).startsWith('song_')) return Promise.reject(new Error('Registro musical inválido.'));
  return mutate(id, { type: type === 'audio' ? 'unpin' : type === 'lyrics' ? 'lyrics' : 'clearKnowledge', value: null });
}
export function setLyricsDisplay(value) { return mutate('player_settings', { type: 'lyricsDisplay', value }); }
/** Local catalog of approved choices for this profile. */
export async function listApprovedChoices() {
  await consolidatePreferenceScopes();
  const scope = getPreferenceScope();
  const keys = typeof AsyncStorage.getAllKeys === 'function' ? await AsyncStorage.getAllKeys() : [];
  for (const key of keys.filter(key => key.startsWith(`${PREFIX}${scope}/song_`))) {
    await load(key.slice(`${PREFIX}${scope}/`.length), scope);
  }
  const byIdentity = new Map();
  for (const entry of entries.values()) {
    if (entry.scope !== scope || !entry.id.startsWith('song_') || !hasKnowledge(entry.data)) continue;
    let name = entry.id.slice(5);
    try { name = decodeURIComponent(name); } catch (error) { console.warn('[MusicPreferences] Identidade antiga inválida:', error.name); }
    const [rawArtist, title] = name.split('::');
    // A legacy contaminated id and its clean copy are one recording:
    // list it once, under the cleaned artist, preferring the clean id.
    const artist = cleanNormalizedArtistKey(rawArtist) || rawArtist;
    const record = { id: entry.id, artist, title, ...snapshot(entry) };
    const identity = `${artist}::${title}`;
    const existing = byIdentity.get(identity);
    if (!existing || (rawArtist === artist && existing._legacy)) {
      byIdentity.set(identity, { ...record, _legacy: rawArtist !== artist });
    }
  }
  const records = [...byIdentity.values()].map(({ _legacy, ...record }) => record)
    .sort((a, b) => String(a.artist).localeCompare(String(b.artist)) || String(a.title).localeCompare(String(b.title)));
  return { records };
}
export async function personalizeQueue(tracks, {preserveOrder = false} = {}) {
  const preferences = await Promise.all(tracks.map(track => getSongPreferences(track)));
  return tracks.map((track, index) => ({ track, preference: preferences[index], index }))
    .filter(item => item.preference.feedback !== 'blocked')
    .sort((a, b) => preserveOrder
      ? a.index - b.index
      : Number(b.preference.feedback === 'liked') - Number(a.preference.feedback === 'liked') || a.index - b.index)
    .map(item => item.track);
}
