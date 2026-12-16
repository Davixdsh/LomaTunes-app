import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, NativeModules } from 'react-native';
import * as YtDlp from '../native/YtDlpBridge';
import { normalizePlayerHeaders } from '../utils/streamMetadata';
import { searchTracks } from './searchService';
import { catalogPacket, loadBoxCatalog, loadBoxLyrics, loadBoxRecommendations, toBoxTrack } from './boxContent';

const BOX_SETTINGS = 'lomatunes:box-connection:v1';
const native = NativeModules.LomaTunesBox;
const catalogInterval = 5 * 60 * 1000;
const retryInterval = 20 * 1000;
let session = null;
let loaded = false;
let loading;
let runnerCount = 0;
let stopRunner;
let backgroundRun;
let catalog;
let catalogFlight;
let catalogRefreshAt = 0;
let catalogRetryAt = 0;
let lyricsFlight;
let coverFlight;
let recommendationsFlight;
let recommendationAttempt = { id: '', at: 0 };
let coverAttempt = { id: '', at: 0 };
let lyricsAttempt = { id: '', at: 0 };
let busyPolling = false;
let pendingRequest = null;
let pendingReply = null;
let sending = null;
let generation = 0;
let savedSettings = Promise.resolve();
const listeners = new Set();
let snapshot = {
  address: '', online: false, sending: '', notice: '', card: null, audio: null,
  background: false, syncing: false, contentError: '',
};

export function boxState() { return snapshot; }
export function subscribeBox(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function update(changes) {
  snapshot = { ...snapshot, ...changes };
  for (const listener of listeners) listener();
}

function message(error, fallback) {
  const value = typeof error?.message === 'string' ? error.message : fallback;
  return value.replace(/\s+/g, ' ').slice(0, 150);
}

function restore() {
  if (loading) return loading;
  loading = AsyncStorage.getItem(BOX_SETTINGS).then((raw) => {
    const settings = raw ? JSON.parse(raw) : null;
    if (settings?.address && /^[a-f0-9]{32}$/.test(settings.key)) {
      session = settings;
      update({ address: session.address });
    }
  }).catch(() => {}).finally(() => { loaded = true; });
  return loading;
}

function storeSession(next) {
  const write = () => next
    ? AsyncStorage.setItem(BOX_SETTINGS, JSON.stringify(next))
    : AsyncStorage.removeItem(BOX_SETTINGS);
  savedSettings = savedSettings.catch(() => {}).then(write);
  return savedSettings;
}

function changeSession(next) {
  generation += 1;
  native.cancelAudio();
  session = next;
  pendingRequest = pendingReply = sending = null;
  catalog = catalogFlight = lyricsFlight = coverFlight = recommendationsFlight = null;
  recommendationAttempt = { id: '', at: 0 };
  coverAttempt = { id: '', at: 0 };
  catalogRefreshAt = catalogRetryAt = 0;
  lyricsAttempt = { id: '', at: 0 };
  update({
    address: next?.address || '', online: false, sending: '', notice: '', card: null, audio: null,
    syncing: false, contentError: '',
  });
}

async function call(device, method, ...args) {
  return JSON.parse(await native[method](device.address, device.key, ...args));
}

export async function pairBox(address, pin) {
  if (!native) throw new Error('Use uma instalação Android do LomaTunes.');
  await restore();
  const ip = address.trim();
  const code = pin.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) || !/^\d{6}$/.test(code)) {
    throw new Error('Digite o IP e o código de seis dígitos exibidos na caixa.');
  }
  const { key } = JSON.parse(await native.pair(ip, code));
  await finishPairing(ip, key);
}

export async function pairWithPhoneCode(address, onCode, signal) {
  if (!native?.beginPhonePairing) throw new Error('Atualize o LomaTunes no Android.');
  const ip = address.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) throw new Error('Digite o IP local do LomaTunesBox.');
  await restore();
  if (signal?.aborted) return;
  const { pin, ticket } = JSON.parse(await native.beginPhonePairing(ip));
  if (signal?.aborted) return;
  if (!/^\d{6}$/.test(pin) || !/^[a-f0-9]{32}$/.test(ticket)) throw new Error('Código de pareamento inválido.');
  onCode(pin);
  const deadline = Date.now() + 120000;
  while (!signal?.aborted && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (signal?.aborted) return;
    const status = JSON.parse(await native.checkPhonePairing(ip, ticket));
    if (signal?.aborted) return;
    if (status.key) { await finishPairing(ip, status.key); return; }
    if (!status.pending) break;
  }
  if (!signal?.aborted) throw new Error('O código expirou. Abra um novo pareamento na caixa.');
}

async function finishPairing(ip, key) {
  if (!/^[a-f0-9]{32}$/.test(key)) throw new Error('Pareamento inválido.');
  const next = { address: ip, key };
  changeSession(next);
  await storeSession(next);
  await poll();
}

export async function forgetBox() {
  if (!native) return;
  await restore();
  changeSession(null);
  await storeSession(null);
  if (native.setBackground) await setBoxBackground(false);
}

export async function setBoxBackground(enabled) {
  if (!native?.setBackground) throw new Error('Atualize o LomaTunes no Android.');
  if (enabled && !session) throw new Error('Pareie o Android com a caixa primeiro.');
  await native.setBackground(enabled);
  if (!enabled) update({ background: false });
}

export async function refreshBoxCatalog() {
  catalogRefreshAt = catalogRetryAt = 0;
  await poll();
}

export async function searchBoxMusic(query) {
  const result = await searchTracks(query, { type: 'music', forceLocal: true, maxResults: 10 });
  if (!result.success) throw new Error(result.error || 'O celular não conseguiu buscar as músicas.');
  return result.tracks.map(toBoxTrack).filter(Boolean);
}

export async function sendTrackToBox(item) {
  const track = toBoxTrack(item);
  const device = session;
  if (!track) throw new Error('Faixa inválida.');
  if (!device || !snapshot.online) throw new Error('Conecte o celular e a caixa ao mesmo Wi-Fi.');
  if (sending) {
    if (sending.id === track.id) return sending.job;
    throw new Error('Aguarde o envio da faixa atual.');
  }
  const active = { id: track.id, job: null };
  sending = active;
  update({ sending: track.title, notice: '' });
  active.job = (async () => {
    if (!(await call(device, 'playSaved', track.id)).cached) {
      const uri = `https://www.youtube.com/watch?v=${track.id}`;
      let result = await YtDlp.getAudioStream(uri, 'high');
      if (session !== device) return;
      if (!result?.success || !result.url) {
        throw new Error(result?.error || 'O celular não conseguiu obter o áudio.');
      }
      for (let retry = 0; ; retry += 1) {
        try {
          await call(device, 'sendAudio', result.url,
            normalizePlayerHeaders(result.http_headers) ?? {}, JSON.stringify(track));
          break;
        } catch (error) {
          if (retry || error.code !== 'BOX_SOURCE' || session !== device) throw error;
          result = await YtDlp.getAudioStream(uri, 'high');
          if (session !== device) return;
          if (!result?.success || !result.url) throw error;
        }
      }
    }
    if (session === device) update({ notice: 'Faixa disponível na caixa.' });
  })().finally(() => {
    if (sending === active) {
      sending = null;
      update({ sending: '' });
    }
  });
  return active.job;
}

async function processRequest(request, device) {
  const reply = { seq: request.seq };
  try {
    if (request.type === 'search') reply.tracks = await searchBoxMusic(request.query);
    else if (request.type === 'play') await sendTrackToBox(request.track);
    else throw new Error('Atualize o app e o firmware para a mesma versão.');
  } catch (error) {
    reply.error = message(error, 'Falha ao processar o pedido no celular.');
    if (session === device) update({ notice: reply.error });
  }
  if (session === device) pendingReply = reply;
}

function syncCover(device, id, now) {
  if (!native.sendCover || !/^[A-Za-z0-9_-]{11}$/.test(id ?? '') ||
      coverFlight || (coverAttempt.id === id && now < coverAttempt.at)) return;
  const active = {};
  coverFlight = active;
  coverAttempt = { id, at: now + 60000 };
  void call(device, 'sendCover', id).catch(() => {
    // Artwork is optional and can be recovered on a next attempt.
  }).finally(() => {
    if (coverFlight === active) coverFlight = null;
  });
}

function syncRecommendations(device, seed, now) {
  const track = toBoxTrack(seed);
  if (!track || recommendationsFlight || (recommendationAttempt.id === track.id && now < recommendationAttempt.at)) return;
  const active = {};
  recommendationsFlight = active;
  recommendationAttempt = { id: track.id, at: now + retryInterval };
  void (async () => {
    try {
      const tracks = await loadBoxRecommendations(track, catalog?.uid);
      if (session === device) await call(device, 'publishContent', 'recommendations', JSON.stringify({ id: track.id, tracks }));
    } catch {
      // Retry after the interval if the query or sending fails.
    } finally {
      if (recommendationsFlight === active) recommendationsFlight = null;
    }
  })();
}

function syncContent(device, state) {
  if (state.content !== 1 || !native.publishContent) return;
  const now = Date.now();
  const refresh = !catalog || now >= catalogRefreshAt;
  if (!catalogFlight && now >= catalogRetryAt && (refresh || state.catalogRevision !== catalog.revision)) {
    const active = {};
    catalogFlight = active;
    update({ syncing: true });
    void (async () => {
      try {
        if (refresh) {
          const next = await loadBoxCatalog(catalog);
          if (session !== device) return;
          if (!next || (next.complete === false && !catalog && state.catalogRevision)) {
            catalogRetryAt = Date.now() + retryInterval;
            return;
          }
          catalog = next;
          catalogRefreshAt = Date.now() + catalogInterval;
        }
        if (state.catalogRevision !== catalog.revision) {
          await call(device, 'publishContent', 'catalog', catalogPacket(catalog));
        }
        if (session === device) update({ contentError: '' });
      } catch (error) {
        if (session === device) {
          catalogRetryAt = Date.now() + retryInterval;
          update({ contentError: message(error, 'Falha ao sincronizar as telas da caixa.') });
        }
      } finally {
        if (catalogFlight === active) {
          catalogFlight = null;
          update({ syncing: false });
        }
      }
    })();
  }

  syncCover(device, state.coverFor, now);
  syncRecommendations(device, state.recommendationsFor, now);
  const track = toBoxTrack(state.lyricsFor);
  if (!track || lyricsFlight || (lyricsAttempt.id === track.id && now < lyricsAttempt.at)) return;
  const active = {};
  lyricsFlight = active;
  lyricsAttempt = { id: track.id, at: now + retryInterval };
  void (async () => {
    try {
      const lyrics = await loadBoxLyrics(track);
      if (lyrics && session === device) {
        await call(device, 'publishContent', 'lyrics', JSON.stringify(lyrics));
      }
    } catch {
      // Network failures do not become missing lyrics. The next attempt can complete it.
    } finally {
      if (lyricsFlight === active) lyricsFlight = null;
    }
  })();
}

async function poll() {
  if (!loaded || !session || busyPolling || (!backgroundRun && AppState.currentState !== 'active')) return;
  busyPolling = true;
  const device = session;
  const currentGeneration = generation;
  try {
    const response = await call(device, 'state');
    if (currentGeneration !== generation) return;
    if (response.version !== 1) throw new Error('Atualize o app e o firmware para a mesma versão.');
    update({ online: true, card: response.sd, audio: response.audio });
    syncContent(device, response);

    const request = response.request;
    if (pendingReply) {
      const reply = pendingReply;
      // The box may already have received the response before the connection dropped.
      if (request?.seq === reply.seq) await call(device, 'reply', JSON.stringify(reply));
      if (currentGeneration !== generation) return;
      if (pendingReply === reply) pendingReply = null;
      if (pendingRequest?.seq === reply.seq) pendingRequest = null;
      if (request?.seq === reply.seq) return;
    }
    if (!pendingRequest && request && Number.isInteger(request.seq)) {
      pendingRequest = request;
      void processRequest(request, device);
    }
  } catch (error) {
    if (currentGeneration === generation) {
      update({
        online: false, card: null, audio: null,
        notice: error.code === 'BOX_HTTP_401'
          ? 'Abra um novo código na caixa e refaça o pareamento.'
          : message(error, 'LomaTunesBox indisponível no Wi-Fi.'),
      });
    }
  } finally {
    busyPolling = false;
  }
}

function retainRunner() {
  if (!native) return undefined;
  runnerCount += 1;
  if (runnerCount === 1) {
    let running = true;
    let timer;
    const tick = async () => {
      try {
        await poll();
      } finally {
        if (running) timer = setTimeout(tick, 1500);
      }
    };
    restore().then(() => { if (running) void tick(); });
    const wake = AppState.addEventListener('change', (state) => {
      if (state === 'active' || backgroundRun) void poll();
      else if (session) update({ online: false });
    });
    stopRunner = () => {
      running = false;
      clearTimeout(timer);
      wake.remove();
    };
  }
  return () => {
    runnerCount -= 1;
    if (runnerCount === 0) {
      stopRunner();
      stopRunner = null;
    }
  };
}

export function startBoxCompanion() {
  return retainRunner();
}

export async function runBoxBackground({ runId }) {
  if (!native || !runId) return;
  backgroundRun = runId;
  const release = retainRunner();
  try {
    update({ background: true });
    await restore();
    void poll();
    await native.waitForBackgroundStop(runId);
  } finally {
    if (backgroundRun === runId) {
      backgroundRun = null;
      const active = AppState.currentState === 'active';
      if (!active) native.cancelAudio();
      update({ background: false, ...(active ? {} : { online: false }) });
    }
    release();
  }
}
