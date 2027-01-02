/**
 * Android "Verificar atualizações" (Davi 2027-01-01): checks
 * the fixed GitHub manifest for this APK's variant (Normal or
 * Testing -- an update never crosses variants), and on
 * Atualizar agora downloads the new APK with its SHA-256
 * checked natively before the Android system installer opens
 * over the current app. Android always asks the person to
 * confirm the install, and installing packages needs the
 * per-app permission: when it is missing we explain, open the
 * system setting, and the next Atualizar agora continues --
 * the downloaded APK is reused after its hash is rechecked.
 * Every failure is an honest message; the app stays usable.
 */
import {NativeModules, NativeEventEmitter, Platform} from 'react-native';
import {
  apkManifestUrl, apkVariantOf, decideApkUpdate,
} from './apkUpdateCore';

const native = () => NativeModules.LomaApkUpdate || null;

export function isApkUpdateAvailable() {
  return Platform.OS === 'android' && Boolean(native());
}

async function fetchManifest(variant) {
  const controller = typeof AbortController !== 'undefined'
    ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), 15000) : null;
  try {
    const response = await fetch(apkManifestUrl(variant), {
      headers: {'Cache-Control': 'no-cache'},
      signal: controller?.signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error('O servidor de atualizações respondeu '
        + response.status + '.');
    }
    return await response.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function checkForApkUpdates(onStatus = () => {}) {
  if (!isApkUpdateAvailable()) return {kind: 'unavailable'};
  onStatus('Verificando atualizações…');
  const installed = await native().getInstalledInfo();
  const manifest = await fetchManifest(apkVariantOf(installed));
  if (!manifest) {
    // Nothing published yet for this variant: silence on Home,
    // an honest line when the person asked in Profile.
    return {
      kind: 'unavailable',
      label: 'Ainda não há atualização publicada para esta '
        + 'versão do aplicativo.',
    };
  }
  return decideApkUpdate({installed, remoteManifest: manifest});
}

function progressLabel(downloaded, total) {
  const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(1)
    .replace('.', ',');
  if (total > 0) {
    const percent = Math.min(
      100, Math.round((downloaded / total) * 100));
    return 'Baixando a atualização… ' + percent + '% ('
      + mb(downloaded) + ' de ' + mb(total) + ' MB)';
  }
  return 'Baixando a atualização… ' + mb(downloaded) + ' MB';
}

export async function applyApkUpdate(decision, onStatus = () => {}) {
  if (!isApkUpdateAvailable()) return {kind: 'unavailable'};
  const remote = decision?.remote || {};
  if (!remote.url || !remote.sha256 || !remote.file) {
    throw new Error('A atualização encontrada está incompleta; '
      + 'verifique de novo em Perfil > Verificar atualizações.');
  }
  const canInstall = await native().canInstallPackages();
  if (!canInstall) {
    // Permission first, with the reason on screen before the
    // system setting opens; nothing is downloaded yet.
    onStatus('Para atualizar, o Android precisa da sua '
      + 'permissão para o LomaTunes instalar aplicativos. '
      + 'Abrindo a configuração…');
    await native().openInstallPermissionSettings();
    return {
      kind: 'needs-permission',
      label: 'Permita o LomaTunes instalar aplicativos na '
        + 'configuração que abriu, volte aqui e toque em '
        + 'Atualizar agora de novo.',
    };
  }
  onStatus('Baixando a atualização…');
  const emitter = new NativeEventEmitter(native());
  const subscription = emitter.addListener(
    'apkUpdateProgress', (event) => {
      onStatus(progressLabel(
        Number(event?.downloaded || 0), Number(event?.total || 0)));
    });
  try {
    const result = await native().downloadAndInstall(
      remote.url, remote.file, remote.sha256, remote.size);
    return {
      kind: 'installer-launched',
      label: result?.reused
        ? 'Atualização já baixada e conferida. O instalador '
          + 'do Android abriu: confirme para atualizar por cima, '
          + 'sem perder seus dados.'
        : 'Download conferido. O instalador do Android abriu: '
          + 'confirme para atualizar por cima, sem perder seus '
          + 'dados.',
    };
  } finally {
    subscription.remove();
  }
}
