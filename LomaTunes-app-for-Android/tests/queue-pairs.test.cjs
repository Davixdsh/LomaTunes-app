const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { harness } = require('./regression.cjs');

let count = 0;
async function test(name, fn) { await fn(); count++; console.log(`PASS ${name}`); }
const atv = (id, title = 'Dynamite') => ({
  id, videoId: id, title, artist: 'BTS', channel: 'BTS - Topic',
  uri: `https://youtube.com/watch?v=${id}`,
  musicVideoType: 'MUSIC_VIDEO_TYPE_ATV', duration: 199,
});
const omv = (id, title = 'BTS - Dynamite (Official MV)') => ({
  id, videoId: id, title, artist: 'HYBE LABELS', channel: 'HYBE LABELS',
  uri: `https://youtube.com/watch?v=${id}`,
  musicVideoType: 'MUSIC_VIDEO_TYPE_OMV', duration: 224,
});

(async () => {
  await test('ATV/OMV pair is one audio queue slot, clip via counterpart', async () => {
    const h = harness();
    const { dedupeAudioVideoPairs } = h.load('src/utils/queuePairs.js');
    const { queue, index } = dedupeAudioVideoPairs(
      [omv('bbbbbbbbbbb'), atv('aaaaaaaaaaa'), atv('ccccccccccc', 'Butter')], 0);
    assert.equal(queue.length, 2);
    assert.equal(queue[0].videoId, 'aaaaaaaaaaa');
    assert.equal(queue[0].counterpart.videoId, 'bbbbbbbbbbb');
    assert.equal(queue[0].counterpart.musicVideoType,
      'MUSIC_VIDEO_TYPE_OMV');
    assert.equal(index, 0);
    const reverse = dedupeAudioVideoPairs(
      [atv('aaaaaaaaaaa'), omv('bbbbbbbbbbb')], 1);
    assert.equal(reverse.queue.length, 1);
    assert.equal(reverse.index, 0);
  });

  await test('counterpart ids pair even when titles differ', async () => {
    const h = harness();
    const { dedupeAudioVideoPairs } = h.load('src/utils/queuePairs.js');
    const audio = {
      ...atv('aaaaaaaaaaa', 'Song'),
      counterpart: { videoId: 'bbbbbbbbbbb', musicVideoType: 'MUSIC_VIDEO_TYPE_OMV' },
    };
    const { queue } = dedupeAudioVideoPairs(
      [audio, omv('bbbbbbbbbbb', 'Completely different title')]);
    assert.equal(queue.length, 1);
    assert.equal(queue[0].videoId, 'aaaaaaaaaaa');
  });

  await test('lone OMV history stays; OMV with ATV counterpart becomes audio slot', async () => {
    const h = harness();
    const { dedupeAudioVideoPairs } = h.load('src/utils/queuePairs.js');
    const lone = dedupeAudioVideoPairs([omv('bbbbbbbbbbb')]).queue;
    assert.equal(lone[0].videoId, 'bbbbbbbbbbb');
    const paired = dedupeAudioVideoPairs([{
      ...omv('bbbbbbbbbbb'),
      counterpart: {
        videoId: 'aaaaaaaaaaa', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
        durationMs: 199000,
        segmentMap: [{ primaryStartMs: 6000, counterpartStartMs: 0, durationMs: 1000 }],
      },
    }]).queue;
    assert.equal(paired[0].videoId, 'aaaaaaaaaaa');
    assert.equal(paired[0].musicVideoType, 'MUSIC_VIDEO_TYPE_ATV');
    assert.equal(paired[0].counterpart.videoId, 'bbbbbbbbbbb');
    assert.equal(JSON.stringify(paired[0].counterpart.segmentMap),
      JSON.stringify([{ primaryStartMs: 0, counterpartStartMs: 6000, durationMs: 1000 }]));
  });

  await test('artist Mix prefers studio audio over the clip twin', async () => {
    const h = harness();
    const { buildArtistMix } = h.load('src/services/artistMix.js');
    const queue = buildArtistMix({
      artistName: 'BTS',
      topTracks: [{ ...omv('bbbbbbbbbbb'), artist: 'BTS' },
        atv('ccccccccccc', 'Butter')],
      radioTracks: [atv('aaaaaaaaaaa')],
      loggedIn: false,
    });
    assert.equal(queue.map((t) => t.videoId).join(','),
      'aaaaaaaaaaa,ccccccccccc');
    assert.equal(queue[0].counterpart.videoId, 'bbbbbbbbbbb');
  });

  await test('explicit video rows and history storage are not rewritten', async () => {
    const read = (rel) => fs.readFileSync(
      path.join(__dirname, '..', rel), 'utf8');
    const artist = read('src/screens/Artist.js');
    assert.ok(artist.includes("mediaType === 'video'"));
    assert.ok(artist.includes('dedupeAudioVideoPairs(list, index)'));
    const section = read('src/screens/ArtistSection.js');
    assert.ok(section.includes("kind === 'video'"));
    const library = read('src/screens/Library.js');
    assert.ok(library.includes(
      'dedupeAudioVideoPairs(\n      dedupeSongs(history, youtubeHistoryTracks))'));
  });

  console.log(`${count} queue-pairs tests passed`);
})().catch((error) => { console.error(error); process.exit(1); });
