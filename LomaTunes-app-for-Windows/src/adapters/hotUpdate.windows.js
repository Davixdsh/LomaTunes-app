/**
 * Hot update ("git pull") — LomaTunes Testing ONLY, Windows only.
 *
 * The button compares the applied files with the payload published on
 * the `hotupdate-testing` branch of the public repo (anonymous HTTPS,
 * no credentials), downloads only changed files, verifies each SHA-256
 * against the manifest, and hands verified content to native code,
 * which writes whitelisted paths under
 * %LOCALAPPDATA%\LomaTunes Testing\hotupdate and swaps copies.
 * The main app never shows this: appIdentity.testing is false in main
 * builds and native refuses every action for the main identity.
 */
import NativeLomaTunesPython from '../specs/NativeLomaTunesPython';
import appIdentity from '../appIdentity.json';
import {
  HOTUPDATE_MANIFEST_URL,
  decideUpdate,
  hotUpdateFileUrl,
  isTextHotUpdatePath,
  sha256Bytes,
  base64Encode,
  describeInstalledHotUpdate,
} from '../services/hotUpdateCore.cjs';

export function isHotUpdateAvailable() {
  return appIdentity?.testing === true &&
    NativeLomaTunesPython != null &&
    typeof NativeLomaTunesPython.hotUpdate === 'function';
}

/**
 * UTF-8 decode without TextDecoder: Hermes (RNW) does not
 * guarantee the global, and a ReferenceError here would break
 * every hot update carrying a text payload (the JS bundle /
 * Python sources). WHATWG-shaped: a leading BOM is dropped,
 * invalid/truncated sequences become U+FFFD consuming the
 * maximal valid subpart, overlong forms and surrogates are
 * rejected. Code units are flushed in chunks so a multi-MB
 * bundle never builds one giant argument list or string by
 * quadratic concatenation.
 */
export function decodeUtf8(bytes) {
  const parts = [];
  let chunk = [];
  const push = (codeUnit) => {
    chunk.push(codeUnit);
    if (chunk.length >= 8192) {
      parts.push(String.fromCharCode.apply(null, chunk));
      chunk = [];
    }
  };
  const pushCodePoint = (codePoint) => {
    if (codePoint < 0x10000) {
      push(codePoint);
    } else {
      const value = codePoint - 0x10000;
      push(0xd800 + (value >> 10));
      push(0xdc00 + (value & 0x3ff));
    }
  };
  let index = 0;
  // Drop one leading BOM, as TextDecoder('utf-8') does.
  if (bytes.length >= 3
      && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    index = 3;
  }
  while (index < bytes.length) {
    const lead = bytes[index];
    if (lead < 0x80) {
      push(lead);
      index += 1;
      continue;
    }
    let needed;
    let codePoint;
    let lower = 0x80;
    let upper = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) {
      needed = 1;
      codePoint = lead & 0x1f;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      needed = 2;
      codePoint = lead & 0x0f;
      if (lead === 0xe0) lower = 0xa0; // no overlong
      if (lead === 0xed) upper = 0x9f; // no surrogates
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      needed = 3;
      codePoint = lead & 0x07;
      if (lead === 0xf0) lower = 0x90; // no overlong
      if (lead === 0xf4) upper = 0x8f; // <= U+10FFFF
    } else {
      push(0xfffd);
      index += 1;
      continue;
    }
    let consumed = 1;
    let valid = true;
    for (let offset = 1; offset <= needed; offset += 1) {
      const continuation = bytes[index + offset];
      const min = offset === 1 ? lower : 0x80;
      const max = offset === 1 ? upper : 0xbf;
      if (continuation === undefined
          || continuation < min || continuation > max) {
        valid = false;
        break;
      }
      codePoint = (codePoint << 6) | (continuation & 0x3f);
      consumed += 1;
    }
    if (valid) {
      pushCodePoint(codePoint);
      index += needed + 1;
    } else {
      // One replacement for the maximal valid subpart; the
      // offending byte is reprocessed on the next pass.
      push(0xfffd);
      index += consumed;
    }
  }
  if (chunk.length) parts.push(String.fromCharCode.apply(null, chunk));
  return parts.join('');
}

async function native(action, payload = {}) {
  const result = JSON.parse(
    await NativeLomaTunesPython.hotUpdate(action, JSON.stringify(payload)));
  if (!result?.success) {
    throw new Error(result?.error || `hotUpdate ${action} failed`);
  }
  return result;
}

export async function ackHotUpdateBoot() {
  if (!isHotUpdateAvailable()) return;
  try { await native('ackBoot'); } catch (e) { /* never block startup */ }
}

export async function getHotUpdateStatus() {
  if (!isHotUpdateAvailable()) return null;
  const status = await native('status');
  let localManifest = null;
  try { localManifest = status.manifest ? JSON.parse(status.manifest) : null; }
  catch (e) { localManifest = null; }
  return {...status, localManifest};
}

/**
 * Check + apply. onStatus receives Portuguese progress text for the UI.
 * Returns {kind, ...} from decideUpdate, with kind 'applied' after a
 * successful swap (restart still required to load the new files).
 */
export async function getInstalledHotUpdateLine() {
  if (!isHotUpdateAvailable()) return '';
  try {
    return describeInstalledHotUpdate(
      await getHotUpdateStatus(), appIdentity?.versionDisplay);
  } catch (e) {
    return 'Arquivos em uso: não consegui ler o estado da atualização';
  }
}

export async function checkAndApplyHotUpdate(onStatus = () => {}) {
  if (!isHotUpdateAvailable()) return {kind: 'unavailable'};
  onStatus('Verificando arquivos no GitHub…');
  const response = await fetch(HOTUPDATE_MANIFEST_URL, {cache: 'no-store'});
  if (!response.ok) throw new Error(`GitHub respondeu ${response.status}`);
  const remoteManifest = await response.json();
  const status = await getHotUpdateStatus();
  const decision = decideUpdate({
    identity: appIdentity,
    localManifest: status?.localManifest ?? null,
    remoteManifest,
  });
  if (decision.kind === 'needs-build') {
    onStatus(decision.reason === 'newer-base'
      ? 'O pacote publicado é para um instalador mais novo: ' +
        'instale a nova versão de teste (build) primeiro.'
      : 'Mudou código nativo ou dependência: precisa de uma nova ' +
        'versão de teste (build), atualização quente não basta.');
    return decision;
  }
  if (decision.kind === 'up-to-date') {
    onStatus(decision.reason === 'stale-base'
      ? 'O pacote publicado é de uma base anterior ao instalador ' +
        'atual; nada foi aplicado.'
      : `Já está atualizado (${decision.remote.sourceCommit.slice(0, 7)}).`);
    return decision;
  }
  if (decision.kind !== 'update') {
    onStatus('Atualização indisponível: ' + (decision.reason || decision.kind));
    return decision;
  }
  // Download + verify everything BEFORE touching staging, so a network
  // or integrity failure leaves the applied copy untouched.
  const downloads = [];
  for (const file of decision.changed) {
    onStatus(`Baixando ${file.path}…`);
    const url = hotUpdateFileUrl(file.path);
    const fileResponse = await fetch(url, {cache: 'no-store'});
    if (!fileResponse.ok) {
      throw new Error(`Download falhou (${fileResponse.status}): ${file.path}`);
    }
    // Bytes, not text: Metro assets are binary and a text()
    // round-trip would corrupt them (and fail the hash). Text
    // payloads (bundle/Python) are decoded only after the exact
    // downloaded bytes verify; assets travel base64 to native.
    const bytes = new Uint8Array(await fileResponse.arrayBuffer());
    if (bytes.length !== file.size || sha256Bytes(bytes) !== file.sha256) {
      throw new Error(`Integridade não confere: ${file.path}`);
    }
    if (isTextHotUpdatePath(file.path)) {
      downloads.push({
        path: file.path,
        content: decodeUtf8(bytes),
      });
    } else {
      downloads.push({path: file.path, contentBase64: base64Encode(bytes)});
    }
  }
  onStatus('Aplicando arquivos…');
  await native('prepareStaging');
  for (const file of downloads) {
    await native('writeStagingFile', file);
  }
  for (const path of decision.removed) {
    await native('deleteStagingFile', {path});
  }
  await native('writeStagingFile', {
    path: 'manifest.json',
    content: JSON.stringify(decision.remote),
  });
  await native('activate');
  onStatus(`Atualizado para ${decision.remote.sourceCommit.slice(0, 7)} ` +
    `(${downloads.length} arquivo(s)). Reinicie para aplicar.`);
  return {...decision, kind: 'applied'};
}

export async function rollbackHotUpdate(onStatus = () => {}) {
  if (!isHotUpdateAvailable()) return {kind: 'unavailable'};
  await native('rollback');
  onStatus('Atualização revertida. Reinicie para voltar à cópia anterior.');
  return {kind: 'rolled-back'};
}

export async function restartForHotUpdate() {
  if (!isHotUpdateAvailable()) return;
  await native('restart');
}
