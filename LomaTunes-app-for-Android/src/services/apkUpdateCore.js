/**
 * Android "Verificar atualizações" core (Davi 2027-01-01): the
 * same spirit as the Windows updater -- the app reads a manifest
 * from ONE fixed GitHub location, compares with the installed
 * version, and only then downloads the new APK, with its SHA-256
 * checked before the system installer opens over the current
 * app (same signature, data kept).
 *
 * Pure decisions only, so the behaviour is testable without the
 * network or the screen. Security contract mirrors the Windows
 * hot update: anonymous HTTPS reads from a fixed branch, no
 * credentials, no arbitrary URLs -- the manifest carries no URL
 * at all, only the exact APK file name for its variant/version,
 * and the download address is derived here.
 */

export const APK_UPDATE_BASE =
  'https://raw.githubusercontent.com/Davixdsh/LomaTunes-app/apkupdate/';

// A 35 MB APK today; the cap only refuses absurd payloads.
export const APK_UPDATE_MAX_BYTES = 256 * 1024 * 1024;

export function apkVariantOf(installed) {
  return installed?.testing === true ? 'testing' : 'normal';
}

export function apkManifestUrl(variant) {
  return APK_UPDATE_BASE + 'manifest-'
    + (variant === 'testing' ? 'testing' : 'normal') + '.json';
}

export function expectedApkFileName(variant, version) {
  return 'LomaTunes-v' + version
    + (variant === 'testing' ? '-Testing' : '') + '.apk';
}

function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/**
 * Validate a remote manifest for the installed variant. Returns
 * {ok:true, manifest} or {ok:false, error}. The file name must
 * be exactly the one this variant/version produces, so a
 * malformed or swapped manifest cannot point the installer at
 * some other package.
 */
export function validateApkManifest(raw, variant) {
  if (!raw || typeof raw !== 'object') {
    return {ok: false, error: 'manifest-not-object'};
  }
  if (raw.format !== 1) return {ok: false, error: 'manifest-format'};
  if (raw.variant !== variant) {
    return {ok: false, error: 'manifest-variant'};
  }
  if (!/^\d+\.\d+\.\d+$/.test(String(raw.version || ''))) {
    return {ok: false, error: 'manifest-version'};
  }
  if (!Number.isInteger(raw.versionCode) || raw.versionCode <= 0) {
    return {ok: false, error: 'manifest-version-code'};
  }
  if (raw.file !== expectedApkFileName(variant, raw.version)) {
    return {ok: false, error: 'manifest-file'};
  }
  if (!isSha256(raw.sha256)) return {ok: false, error: 'manifest-hash'};
  if (!Number.isInteger(raw.size) || raw.size <= 0
      || raw.size > APK_UPDATE_MAX_BYTES) {
    return {ok: false, error: 'manifest-size'};
  }
  return {ok: true, manifest: raw};
}

/**
 * Decide what a check means. installed: {versionName,
 * versionCode, testing} from the native module. The decision
 * shape matches the Windows one ({kind:'update', remote:
 * {versionDisplay}}) so the Home pop-up policy works unchanged;
 * source marks the Android APK path for the apply step.
 */
export function decideApkUpdate({installed, remoteManifest}) {
  if (!installed || !Number.isInteger(installed.versionCode)) {
    return {kind: 'unavailable', reason: 'no-installed-info'};
  }
  const variant = apkVariantOf(installed);
  const valid = validateApkManifest(remoteManifest, variant);
  if (!valid.ok) return {kind: 'invalid', reason: valid.error};
  const remote = valid.manifest;
  const versionDisplay = remote.version
    + (variant === 'testing' ? 'Testing' : '');
  if (remote.versionCode <= installed.versionCode) {
    return {
      kind: 'up-to-date',
      label: 'Você já está na versão mais recente ('
        + (installed.versionName || remote.version) + ').',
    };
  }
  return {
    kind: 'update',
    source: 'android-apk',
    label: 'Nova versão ' + versionDisplay + ' disponível.',
    remote: {
      versionDisplay,
      version: remote.version,
      versionCode: remote.versionCode,
      variant,
      file: remote.file,
      size: remote.size,
      sha256: remote.sha256,
      url: APK_UPDATE_BASE + remote.file,
      label: 'Versão ' + versionDisplay + ' do LomaTunes'
        + (variant === 'testing' ? ' Testing' : '') + '.',
    },
  };
}
