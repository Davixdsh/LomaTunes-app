const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const readWindows = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative), 'utf8');
const readShared = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'shared', relative), 'utf8');

// Load offlineService with stubbed bridges (same pattern as profiles).
function loadOfflineService({ storage, bridge, lyrics, playlists }) {
  const source = read('src/services/offlineService.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/export default \{[\s\S]*?\};?\s*$/, '')
    .replace(/^export\s+/gm, '');
  const clean = (track) => ({ ...track });
  return new Function(
    'AsyncStorage', 'YtDlpBridge', 'fetchLyricsForTrack', 'getVideoId',
    'cleanArtistName', 'cleanTrackArtistFields', 'officialAudioCounterpart',
    'profileScopedKey', 'profileScopedKeyFor', 'getActiveProfileId',
    'loadProfiles', 'onProfileChange', 'listLocalPlaylists',
    'getLocalPlaylistTracks', 'logEvent',
    `${source}; return { offlineTrackKey, getOfflineEntry, getOfflineEntries,
      downloadTrackOffline, downloadTracksOffline, removeOfflineTrack,
      deleteUnreferencedOfflineFiles, getDownloadsPlaylistTracks,
      offlineCoverUrl, DOWNLOADS_PLAYLIST_ID };`,
  )(
    storage, bridge,
    lyrics || (async () => ({ ok: true, data: { lines: [] } })),
    (track) => track?.videoId || track?.id || null,
    (name) => name || '',
    clean,
    (track) => {
      const cp = track?.counterpart;
      if (!cp?.videoId) return null;
      if (String(cp.musicVideoType || '').endsWith('_ATV')) return cp;
      if (!cp.musicVideoType
        && String(track.musicVideoType || '').endsWith('_OMV')) return cp;
      return null;
    },
    (key) => key,
    (id, key) => (id === 'principal' ? key : `${key}::profile:${id}`),
    () => 'principal',
    async () => ({ profiles: [{ id: 'principal' }, { id: 'maria' }] }),
    () => {},
    async () => ({ playlists: playlists || [] }),
    async (userId, playlistId) => ({
      tracks: (playlists || []).find(p => p.id === playlistId)?.tracks || [],
    }),
    () => {},
  );
}

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async getItem(key) { return values.has(key) ? values.get(key) : null; },
    async setItem(key, value) { values.set(key, value); },
    async removeItem(key) { values.delete(key); },
    async getAllKeys() { return [...values.keys()]; },
    async multiRemove(keys) { for (const key of keys) values.delete(key); },
  };
}

const track = {
  id: 'abc123XYZ', videoId: 'abc123XYZ', title: 'Song', artist: 'Artist',
  uri: 'https://www.youtube.com/watch?v=abc123XYZ', duration: 200,
};

test('download reports this song percent and saves lyrics+cover', async () => {
  let lyricsCalls = 0;
  const bridge = {
    async downloadOfflineTrack(url, artworkUrl, downloadId) {
      assert.match(artworkUrl, /i\.ytimg\.com\/vi\/abc123XYZ/); // cover requested
      this.percent = 55;
      await new Promise(r => setTimeout(r, 30));
      return { success: true, filePath: '/data/offline/abc123XYZ.m4a',
        artworkPath: '/data/offline/abc123XYZ.jpg', ext: 'm4a', fileSize: 10 };
    },
    async offlineDownloadStatus() { return { success: true, percent: this.percent || 0 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork() { return { success: false }; },
  };
  const svc = loadOfflineService({
    storage: fakeStorage(), bridge,
    lyrics: async () => { lyricsCalls += 1; return { ok: true, data: { lines: [1] } }; },
  });
  const percents = [];
  const result = await svc.downloadTrackOffline(track, {
    onProgress: ({ percent }) => percents.push(percent),
  });
  assert.equal(result.success, true);
  assert.ok(percents.includes(55), `percents ${percents}`);
  assert.equal(percents[percents.length - 1], 100);
  assert.equal(lyricsCalls, 1); // missing lyrics were requested
  assert.deepEqual(result.entry.lyrics, { lines: [1] });
  assert.equal(result.entry.artworkPath, '/data/offline/abc123XYZ.jpg');
});

test('cancel mid-batch stops, partial never registered, rest never start', async () => {
  const started = [];
  const bridge = {
    async downloadOfflineTrack(url) {
      started.push(url);
      await new Promise(r => setTimeout(r, 40));
      return this.cancelled
        ? { success: false, cancelled: true, code: 'CANCELLED' }
        : { success: true, filePath: '/data/offline/x.m4a', ext: 'm4a' };
    },
    async offlineDownloadStatus() { return { success: true, percent: 30 }; },
    async cancelOfflineDownload() { this.cancelled = true; return { success: true }; },
    async downloadOfflineArtwork() { return { success: false }; },
  };
  const svc = loadOfflineService({ storage: fakeStorage(), bridge });
  const controller = { cancelled: false, cancelCurrent: null };
  const other = { ...track, id: 'zzz999XYZ', videoId: 'zzz999XYZ',
    uri: 'https://www.youtube.com/watch?v=zzz999XYZ' };
  const promise = svc.downloadTracksOffline([track, other], null, controller);
  setTimeout(() => { controller.cancelled = true; controller.cancelCurrent?.(); }, 10);
  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(started.length, 1);
  assert.equal(await svc.getOfflineEntry(track), null);
});

test('remove deletes file only when no other profile references it', async () => {
  const entry = { key: 'vid:abc123XYZ', filePath: '/data/offline/abc123XYZ.m4a',
    artworkPath: '/data/offline/abc123XYZ.jpg', track };
  const deleted = [];
  const bridge = {
    async deleteOfflineFiles(files) { deleted.push(...files); return { success: true, removed: files }; },
  };
  // Maria also downloaded it: file stays.
  let storage = fakeStorage({
    '@lomatunes_offline_v1': JSON.stringify({ 'vid:abc123XYZ': entry }),
    '@lomatunes_offline_v1::profile:maria': JSON.stringify({ 'vid:abc123XYZ': entry }),
  });
  let svc = loadOfflineService({ storage, bridge });
  let result = await svc.removeOfflineTrack(track);
  assert.equal(result.success, true);
  assert.equal(result.keptForOtherProfile, true);
  assert.deepEqual(deleted, []);
  assert.equal(await svc.getOfflineEntry(track), null);

  // Nobody else references it: file and cover are deleted.
  storage = fakeStorage({
    '@lomatunes_offline_v1': JSON.stringify({ 'vid:abc123XYZ': entry }),
  });
  svc = loadOfflineService({ storage, bridge });
  result = await svc.removeOfflineTrack(track);
  assert.equal(result.success, true);
  assert.deepEqual(deleted.sort(),
    ['/data/offline/abc123XYZ.jpg', '/data/offline/abc123XYZ.m4a']);
});

test('orphan sweep keeps referenced files, deletes the rest', async () => {
  const entry = { key: 'vid:abc123XYZ', filePath: '/data/offline/abc123XYZ.m4a',
    artworkPath: null, track };
  const deleted = [];
  const bridge = {
    async listOfflineFiles() {
      return { success: true, files: [
        '/data/offline/abc123XYZ.m4a', '/data/offline/orphan.m4a',
        '/data/offline/orphan.jpg'] };
    },
    async deleteOfflineFiles(files) { deleted.push(...files); return { success: true, removed: files }; },
  };
  const storage = fakeStorage({
    '@lomatunes_offline_v1::profile:maria': JSON.stringify({ 'vid:abc123XYZ': entry }),
  });
  const svc = loadOfflineService({ storage, bridge });
  const result = await svc.deleteUnreferencedOfflineFiles(['maria']);
  assert.equal(result.success, true);
  assert.deepEqual(deleted.sort(),
    ['/data/offline/orphan.jpg', '/data/offline/orphan.m4a']);
});

test('Downloads playlist holds only downloads in no playlist', async () => {
  const inPlaylist = { ...track, id: 'inpl12345', videoId: 'inpl12345',
    uri: 'https://www.youtube.com/watch?v=inpl12345', title: 'In playlist' };
  const registry = {
    'vid:abc123XYZ': { key: 'vid:abc123XYZ', downloadedAt: 2,
      filePath: '/data/offline/abc123XYZ.m4a',
      artworkPath: '/data/offline/abc123XYZ.jpg', track },
    'vid:inpl12345': { key: 'vid:inpl12345', downloadedAt: 3,
      filePath: '/data/offline/inpl12345.m4a', artworkPath: null, track: inPlaylist },
  };
  const svc = loadOfflineService({
    storage: fakeStorage({ '@lomatunes_offline_v1': JSON.stringify(registry) }),
    bridge: {},
    playlists: [{ id: 'p1', tracks: [inPlaylist] }],
  });
  const tracks = await svc.getDownloadsPlaylistTracks('guest');
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].title, 'Song');
  assert.match(tracks[0].artworkUrl, /^file:\/\//);
});

test('already downloaded fills missing lyrics and cover', async () => {
  const entry = { key: 'vid:abc123XYZ', filePath: '/data/offline/abc123XYZ.m4a',
    artworkPath: null, lyrics: null, track };
  const bridge = {
    async downloadOfflineTrack() {
      // Python validated the file on disk and reused it.
      return { success: true, fromCache: true,
        filePath: '/data/offline/abc123XYZ.m4a', artworkPath: null,
        ext: 'm4a', fileSize: 10,
        artworkError: { code: 'OFFLINE_ARTWORK_NETWORK', error: 'sem rede' } };
    },
    async offlineDownloadStatus() { return { success: true, percent: 100 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork(filePath, url) {
      assert.match(url, /ytimg/);
      return { success: true, artworkPath: '/data/offline/abc123XYZ.jpg' };
    },
  };
  const svc = loadOfflineService({
    storage: fakeStorage({ '@lomatunes_offline_v1': JSON.stringify({ 'vid:abc123XYZ': entry }) }),
    bridge,
    lyrics: async () => ({ ok: true, data: { lines: [2] } }),
  });
  const result = await svc.downloadTrackOffline(track);
  assert.equal(result.alreadyDownloaded, true);
  assert.deepEqual(result.entry.lyrics, { lines: [2] });
  assert.equal(result.entry.artworkPath, '/data/offline/abc123XYZ.jpg');
});

test('audio failure registers nothing and reports the specific error', async () => {
  const bridge = {
    async downloadOfflineTrack() {
      return { success: false, code: 'INNERTUBE_PROVIDER_BLOCKED',
        stage: 'OFFLINE_DOWNLOAD',
        error: 'CDN recusou o download do áudio (HTTP 403)',
        artworkPath: '/data/offline/abc123XYZ.jpg' };
    },
    async offlineDownloadStatus() { return { success: true, percent: 0 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork() { return { success: false }; },
  };
  const storage = fakeStorage();
  const svc = loadOfflineService({ storage, bridge });
  const result = await svc.downloadTrackOffline(track);
  assert.equal(result.success, false);
  assert.equal(result.code, 'INNERTUBE_PROVIDER_BLOCKED');
  assert.match(result.error, /CDN recusou/);
  assert.equal(await svc.getOfflineEntry(track), null);
});

test('cover failure warns instead of faking complete success', async () => {
  const bridge = {
    async downloadOfflineTrack() {
      return { success: true, filePath: '/data/offline/abc123XYZ.m4a',
        artworkPath: null, ext: 'm4a', fileSize: 10, complete: false,
        artworkError: { code: 'OFFLINE_ARTWORK_NETWORK',
          error: 'Não foi possível baixar a capa (HTTP 404).' } };
    },
    async offlineDownloadStatus() { return { success: true, percent: 100 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork() {
      return { success: false, error: 'Não foi possível baixar a capa (HTTP 404).' };
    },
  };
  const svc = loadOfflineService({ storage: fakeStorage(), bridge });
  const result = await svc.downloadTrackOffline(track);
  assert.equal(result.success, true); // audio really saved
  assert.equal(result.complete, false);
  assert.match(result.warning, /capa/);
  assert.match(result.warning, /Baixar de novo/);
  assert.equal((await svc.getOfflineEntry(track)).filePath,
    '/data/offline/abc123XYZ.m4a');
});

test('stale registry entry is revalidated and really re-downloaded', async () => {
  const entry = { key: 'vid:abc123XYZ', filePath: '/data/offline/abc123XYZ.m4a',
    artworkPath: '/data/offline/abc123XYZ.jpg', lyrics: { lines: [1] }, track };
  let downloads = 0;
  const bridge = {
    async downloadOfflineTrack() {
      downloads += 1;
      return { success: true, fromCache: false,
        filePath: '/data/offline/abc123XYZ.m4a',
        artworkPath: '/data/offline/abc123XYZ.jpg', ext: 'm4a', fileSize: 10 };
    },
    async offlineDownloadStatus() { return { success: true, percent: 100 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork() { return { success: false }; },
  };
  const svc = loadOfflineService({
    storage: fakeStorage({ '@lomatunes_offline_v1': JSON.stringify({ 'vid:abc123XYZ': entry }) }),
    bridge,
  });
  const result = await svc.downloadTrackOffline(track);
  assert.equal(downloads, 1); // registry alone was not trusted
  assert.equal(result.success, true);
  assert.equal(result.alreadyDownloaded, false);
});

test('registry write failure is not reported as downloaded', async () => {
  const bridge = {
    async downloadOfflineTrack() {
      return { success: true, filePath: '/data/offline/abc123XYZ.m4a',
        artworkPath: '/data/offline/abc123XYZ.jpg', ext: 'm4a', fileSize: 10 };
    },
    async offlineDownloadStatus() { return { success: true, percent: 100 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork() { return { success: false }; },
  };
  const storage = fakeStorage();
  storage.setItem = async () => { throw new Error('disk full'); };
  const svc = loadOfflineService({ storage, bridge });
  const result = await svc.downloadTrackOffline(track);
  assert.equal(result.success, false);
  assert.equal(result.code, 'OFFLINE_REGISTRY_WRITE_ERROR');
  assert.equal(await svc.getOfflineEntry(track), null);
});

test('download uses the selected ATV itself, never searches another audio', async () => {
  const urls = [];
  const bridge = {
    async downloadOfflineTrack(url) {
      urls.push(url);
      return { success: true, filePath: '/data/offline/abc123XYZ.m4a',
        artworkPath: '/data/offline/abc123XYZ.jpg', ext: 'm4a', fileSize: 10 };
    },
    async offlineDownloadStatus() { return { success: true, percent: 100 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork() { return { success: false }; },
  };
  const svc = loadOfflineService({ storage: fakeStorage(), bridge });
  const atv = { ...track, id: 'abc123XYZ_1', videoId: 'abc123XYZ_1',
    musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
    uri: 'https://music.youtube.com/watch?v=abc123XYZ_1' };
  const result = await svc.downloadTrackOffline(atv);
  assert.equal(result.success, true);
  assert.deepEqual(urls, ['https://www.youtube.com/watch?v=abc123XYZ_1']);
});

test('OMV downloads its official ATV counterpart; without one, its own audio', async () => {
  const urls = [];
  const bridge = {
    async downloadOfflineTrack(url) {
      urls.push(url);
      return { success: true, filePath: '/data/offline/x.m4a',
        artworkPath: '/data/offline/x.jpg', ext: 'm4a', fileSize: 10 };
    },
    async offlineDownloadStatus() { return { success: true, percent: 100 }; },
    async cancelOfflineDownload() { return { success: true }; },
    async downloadOfflineArtwork() { return { success: false }; },
  };
  const svc = loadOfflineService({ storage: fakeStorage(), bridge });
  const omv = { ...track, id: 'clip123XYZ0', videoId: 'clip123XYZ0',
    uri: 'https://www.youtube.com/watch?v=clip123XYZ0',
    musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    counterpart: { videoId: 'audio123XY1', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' } };
  await svc.downloadTrackOffline(omv);
  const bare = { ...omv, id: 'clip999XYZ0', videoId: 'clip999XYZ0',
    uri: 'https://www.youtube.com/watch?v=clip999XYZ0', counterpart: null };
  await svc.downloadTrackOffline(bare);
  assert.deepEqual(urls, [
    'https://www.youtube.com/watch?v=audio123XY1',
    'https://www.youtube.com/watch?v=clip999XYZ0',
  ]);
});

test('UI and bridge wiring for percent, cancel, remove, Downloads', () => {
  const playlist = read('src/screens/PlaylistDetail.js');
  assert.match(playlist, /percent/);
  assert.match(playlist, /Cancelar download|label="Cancelar/);
  assert.match(playlist, /confirmRemoveDownload/);
  assert.match(playlist, /DOWNLOADS_PLAYLIST_ID/);
  const library = read('src/screens/Library.js');
  assert.match(library, /Downloads/);
  assert.match(library, /getDownloadsPlaylistTracks/);
  const modal = read('src/components/AddToPlaylistModal.js');
  assert.match(modal, /Baixar música/);
  assert.match(modal, /Remover download/);
  const player = read('src/screens/Player.js');
  assert.match(player, /offlineCoverUrl/);
  const data = read('src/services/dataManagementService.js');
  assert.equal((data.match(/deleteUnreferencedOfflineFiles/g) || []).length, 3);
  const androidBridge = read('src/native/YtDlpBridge.js');
  const windowsBridge = readWindows('src/adapters/YtDlpBridge.windows.js');
  for (const name of ['offlineDownloadStatus', 'cancelOfflineDownload',
    'downloadOfflineArtwork', 'listOfflineFiles']) {
    assert.match(androidBridge, new RegExp(name));
    assert.match(windowsBridge, new RegExp(name));
  }
  const windowsNative = readWindows('native/LomaTunesPython/EmbeddedPython.cpp');
  assert.match(windowsNative, /Lane::Offline/);
  assert.match(windowsNative, /workerLoop, this, Lane::Offline/);
  const androidNative = read(
    'android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt');
  assert.match(androidNative, /offlineExecutor/);
  const main = readShared('python/ytdlp/main.py');
  for (const action of ['offline_download_status', 'offline_download_cancel',
    'offline_artwork', 'offline_list_files']) {
    assert.match(main, new RegExp(action));
  }
});
