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
  sha256Hex,
  utf8Bytes,
  describeInstalledHotUpdate,
} from '../services/hotUpdateCore.cjs';

export function isHotUpdateAvailable() {
  return appIdentity?.testing === true &&
    NativeLomaTunesPython != null &&
    typeof NativeLomaTunesPython.hotUpdate === 'function';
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
    const content = await fileResponse.text();
    if (utf8Bytes(content).length !== file.size ||
        sha256Hex(content) !== file.sha256) {
      throw new Error(`Integridade não confere: ${file.path}`);
    }
    downloads.push({path: file.path, content});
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
