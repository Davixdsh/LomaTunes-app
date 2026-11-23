import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, NativeModules } from 'react-native';
import * as YtDlp from '../native/YtDlpBridge';
import { normalizePlayerHeaders } from '../utils/streamMetadata';
import { searchTracks } from './searchService';

const BOX_SETTINGS = 'lomatunes:box-connection:v1';
const native = NativeModules.LomaTunesBox;
const videoId = /^[A-Za-z0-9_-]{11}$/;
let session = null;
let loaded = false;
let loading;
let timer;
let busyPolling = false;
let pendingRequest = null;
let pendingReply = null;
let sending = null;
let generation = 0;
let savedSettings = Promise.resolve();
const listeners = new Set();
let snapshot = { address: '', online: false, sending: '', notice: '', card: null, audio: null };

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
  update({ address: next?.address || '', online: false, sending: '', notice: '', card: null, audio: null });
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
}

function asTrack(item) {
  const id = item?.videoId || item?.id || '';
  if (!videoId.test(id)) return null;
  return { id, title: String(item.title || 'Sem título').slice(0, 100), artist: String(item.artist || '').slice(0, 100) };
}

export async function searchBoxMusic(query) {
  const result = await searchTracks(query, { type: 'music', forceLocal: true, maxResults: 10 });
  if (!result.success) throw new Error(result.error || 'O celular não conseguiu buscar as músicas.');
  return result.tracks.map(asTrack).filter(Boolean);
}

export async function sendTrackToBox(item) {
  const track = asTrack(item);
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

async function poll() {
  if (!loaded || !session || busyPolling || AppState.currentState !== 'active') return;
  busyPolling = true;
  const device = session;
  const currentGeneration = generation;
  try {
    const response = await call(device, 'state');
    if (currentGeneration !== generation) return;
    if (response.version !== 1) throw new Error('Atualize o app e o firmware para a mesma versão.');
    update({ online: true, card: response.sd, audio: response.audio });

    const request = response.request;
    if (pendingReply) {
      const reply = pendingReply;
      // A caixa pode já ter recebido a resposta antes da conexão cair.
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

export function startBoxCompanion() {
  if (!native) return undefined;
  let running = true;
  const tick = async () => {
    try {
      await poll();
    } finally {
      if (running) timer = setTimeout(tick, 1500);
    }
  };
  restore().then(() => { if (running) void tick(); });
  const wake = AppState.addEventListener('change', (state) => {
    if (state === 'active') void poll();
    else if (session) update({ online: false });
  });
  return () => {
    running = false;
    clearTimeout(timer);
    wake.remove();
  };
}
