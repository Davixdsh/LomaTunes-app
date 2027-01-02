import { personalizeQueue } from './musicPreferencesService';
import {
  getRecommendationProfile,
  recordRecommendationSignals,
  recommendationArtistKey,
  recommendationGenres,
  topProfileEntries,
} from './recommendationProfileService';
/**
 * RecommendationService - LomaTunes Mobile
 *
 * Generates and maintains the automatic queue of related songs, combining:
 *  1. Songs by the same artist the user has already heard (history / most played)
 *  2. Artist search results (current relevance/popularity)
 *  3. Gradual expansion when the artist has few songs (other artists the
 *     user likes, broader searches)
 *
 * MAIN RULE (current queue): the same song cannot appear twice
 * in the same queue. Deduplication is done at TWO levels:
 *  - video (videoId/URI), the media's reliable identity;
 *  - song (normalized artist + title), so versions of the same
 *    hit (official, audio, lyric) do not stack side by side.
 *
 * The queue never blocks playback: it is built/extended in the background.
 */

import { getMostPlayed, getHistory, getPlaylists, getPlaylistTracks } from './musicService';
import { isMusicCandidate } from './musicContentPolicy';
import { logEvent } from './diagnosticsService';
import { searchTracks } from './searchService';
import { youtubeRadio } from '../native/YtDlpBridge';
import { getRecommendationSource } from './recommendationSourceService';
import { getActiveProfileId } from './profileService';
import {
  cleanTitleText,
  sameTrack,
  cleanArtistName,
  cleanTrackArtistFields,
} from './artistService';
import {
  trackIdentityKey,
  musicIdentityKey,
  normalizeArtistAlias,
  rankRecommendationCandidates,
  createSeen,
  markSeen,
  dedupeAndSlice,
  belongsToArtist,
  pickArtistQueryName,
  annotateSource,
  mergeCandidatePool,
  validVideoId,
  queueIdsHash,
  filterRadioTracks,
} from './recommendationRanking';

export {
  trackIdentityKey,
  musicIdentityKey,
  normalizeArtistAlias,
  rankRecommendationCandidates,
  belongsToArtist,
  pickArtistQueryName,
  validVideoId,
  queueIdsHash,
  filterRadioTracks,
};

/**
 * Local recommendation queue RE-ENABLED by Davi 2026-12-23 (it was
 * temporarily disabled 2026-12-19; without an account there was no
 * queue at all). The connected account queue (web-account /
 * web-youtube) stays preferred in its exact order whenever present;
 * local recommendations only fill when radio/account cannot provide
 * (no account, failure or exhaustion) and are labelled local/
 * anonymous honestly, never as the account queue. Playlists stay
 * playlists (closed queue, untouched).
 */
export const LOCAL_QUEUE_ENABLED = true;

// Proven account queue labels: YouTube Music (web-account) or, when
// Davi's choice says so, normal YouTube (web-youtube). Both keep
// the account's exact order and are the only queues allowed while
// the local queue is disabled.
export function isAccountQueueSource(source) {
  return source === 'web-account' || source === 'web-youtube';
}

/**
 * May local recommendations fill a short radio page? Yes whenever
 * the page is short and is NOT a proven account queue -- including
 * a stored web session that expired or errored (accountState
 * expired/error/empty/unproven): the old `radio.accountState`
 * blocker treated any stored session as a reason to return the
 * short/empty anonymous page untouched, so an expired session
 * silently starved the queue even with the local queue re-enabled.
 * A proven account page keeps the account's exact order and is
 * never spliced with local tracks; the fill is labelled fallback/
 * local by gridSourceOf, never as the account.
 */
export function shouldFillLocalQueue(radio, maxResults) {
  if (!radio || radio.tracks.length >= maxResults) return false;
  if (isAccountQueueSource(radio.source) && radio.tracks.length > 0) {
    return false;
  }
  return true;
}

// Query variations to find more songs by the same artist (music
// search on YouTube Music, ATV only -- never an audio-version
// search like "official audio"/"- topic", Davi's rule 2026-12-20).
// The first is the most direct; the others are used in queue extensions.
// Ordered so the artist's most famous songs come first: a plain artist
// search on YouTube Music returns the top songs in popularity order, and
// "top hits" reinforces that. Obscure variants only fill later pages.
const QUERY_VARIANTS = [
  (artist) => artist,
  (artist) => `${artist} top hits`,
  (artist) => `${artist} música`,
];

// Last variations used only when direct artist searches are
// exhausted and the queue still needs content.
const FALLBACK_QUERIES = [
  (artist) => `${artist} top hits`,
  (artist) => `${artist} playlist`,
];


async function candidatesFromPlaylists(userId) {
  try {
    const { playlists = [] } = await getPlaylists(userId);
    const groups = await Promise.all(playlists.slice(0, 8).map(playlist =>
      getPlaylistTracks(userId, playlist.id, 50).then(result => result.tracks || []).catch(() => [])
    ));
    return groups.flat();
  } catch (_) { return []; }
}

async function candidatesFromUser(userId) {
  const [mostPlayed, history, playlistTracks] = await Promise.all([
    userId ? getMostPlayed(userId, 50).catch(() => ({ tracks: [] })) : Promise.resolve({ tracks: [] }),
    userId ? getHistory(userId, 50).catch(() => ({ history: [] })) : Promise.resolve({ history: [] }),
    candidatesFromPlaylists(userId),
  ]).catch(() => [{ tracks: [] }, { history: [] }, []]);
  return {
    // The user's own playlists are a first-class recommendation source.
    playlist: annotateSource(playlistTracks, 'playlist'),
    history: annotateSource([...(mostPlayed.tracks || []), ...(history.history || [])], 'history'),
  };
}

/**
 * Run an artist search, accepting results that look like the artist
 * and filling in with the other search results when needed.
 */
async function searchArtistTracks(artistName, seen, limit, { requireRelated = true, referenceTrack = null } = {}) {
  if (!artistName) return [];
  try {
    // Start with a small catalog page to fill the prefetch window.
    // Only request more results if the first page is not enough.
    const firstLimit = Math.max(limit, 12);
    const expandedLimit = Math.max(limit + 8, 25);
    const accepted = [];
    for (const maxResults of [firstLimit, expandedLimit]) {
      const result = await searchTracks(artistName, { maxResults });
      if (!result.success) break;
      let tracks = await personalizeQueue(result.tracks || []);
      if (requireRelated && referenceTrack) {
        tracks = tracks.filter((track) => belongsToArtist(track, referenceTrack));
      }
      accepted.push(...dedupeAndSlice(tracks, seen, limit - accepted.length));
      if (accepted.length >= limit || result.count < maxResults) break;
    }
    return accepted;
  } catch (error) {
    console.warn('[Recommendation] Busca por artista falhou:', error?.message);
    return [];
  }
}

/** Run the artist search variations that have not been used yet. */
async function runArtistSearchVariants(artistName, seen, limit, usedVariants = [], { requireRelated = false, referenceTrack = null } = {}) {
  if (!artistName || limit <= 0) return { tracks: [], used: [] };
  const result = [];
  const used = [];
  const remainingIndexes = QUERY_VARIANTS
    .map((_, index) => index)
    .filter((index) => !usedVariants.includes(index));
  for (const index of remainingIndexes) {
    if (result.length >= limit) break;
    if (used.length >= 2) break;
    const query = QUERY_VARIANTS[index]?.(artistName);
    if (!query) continue;
    const tracks = await searchArtistTracks(query, seen, limit - result.length, {
      referenceTrack,
      requireRelated,
    });
    used.push(index);
    if (tracks.length) result.push(...tracks);
  }
  return { tracks: result.slice(0, limit), used };
}

/** Broader searches (last resort before running out of options). */
async function runFallbackSearches(seedTrack, artistName, seen, limit) {
  if (limit <= 0) return [];
  const result = [];
  const seedTitle = cleanTitleText(seedTrack?.title || '');
  const queries = [];
  (seedTitle ? [`${seedTitle} song`] : []).forEach((query) => queries.push(query));
  FALLBACK_QUERIES.forEach((builder) => {
    if (artistName) queries.push(builder(artistName));
  });
  for (const query of queries) {
    if (result.length >= limit) break;
    const tracks = await searchArtistTracks(query, seen, limit - result.length, {
      referenceTrack: null,
      requireRelated: false,
    });
    result.push(...tracks);
  }
  return result.slice(0, limit);
}

export async function localRecommendationSeed(userId = null) {
  try {
    const local = await candidatesFromUser(userId);
    const ordered = [...local.history, ...local.playlist];
    for (const track of ordered) {
      const videoId = validVideoId(track);
      if (videoId && track?.title && isMusicCandidate(track)) {
        return cleanTrackArtistFields({...track, id: videoId, videoId});
      }
    }
  } catch (_) {}
  return null;
}

// Identical radio builds in flight share ONE Python next-panel
// execution. The queue rebuild, the counterpart metadata fetch
// (current + next three) and queue extension could all ask for
// the same seed page concurrently; each duplicate reset the
// Python radio buffer and logged the same radio call again.
// Identity is seed + page size + reset + resolved source +
// click context; callers keep their own seen/blocked filtering
// on the shared page (see wrapper below).
const pendingRadioQueues = new Map();

async function radioQueueTracks(seedTrack, options = {}) {
  const {
    maxResults, seen, reset = false,
    recommendationSource = null,
  } = options;
  const sourceChoice = recommendationSource
    || await getRecommendationSource().catch(() => 'youtube-music');
  const seedVideoId = validVideoId(seedTrack);
  if (!seedVideoId) return {tracks: [], exhausted: true, source: 'none'};
  const context = seedTrack?.queueContext || {};
  const key = JSON.stringify([
    getActiveProfileId(), seedVideoId, maxResults, reset === true, sourceChoice,
    context.originKind || 'unknown',
    context.musicVideoType || seedTrack?.musicVideoType
      || seedTrack?.videoType || '',
    context.playlistId || '', context.params || '',
    Number.isInteger(context.index) ? context.index : -1,
    context.counterpartVideoId || '',
  ]);
  const pending = pendingRadioQueues.get(key);
  if (pending) {
    logEvent('PREFETCH', 'Rádio idêntico em andamento; reutilizando a mesma chamada', {
      detail: { seedIdHash: queueIdsHash([seedTrack]), maxResults, reset: reset === true, sourceChoice },
    });
    const shared = await pending;
    return {
      ...shared,
      // This caller's seen/blocked registry still decides what
      // it keeps, and is marked exactly as a fresh build would.
      tracks: dedupeAndSlice(shared.tracks || [], seen, maxResults),
    };
  }
  const request = radioQueueTracksOnce(seedTrack, options, sourceChoice, seedVideoId);
  pendingRadioQueues.set(key, request);
  try {
    return await request;
  } finally {
    if (pendingRadioQueues.get(key) === request) {
      pendingRadioQueues.delete(key);
    }
  }
}

async function radioQueueTracksOnce(seedTrack, {
  maxResults, seen, blockedKeys = [], reset = false,
  localQueueEnabled = LOCAL_QUEUE_ENABLED,
}, sourceChoice, seedVideoId) {
  try {
    // Ask Python only for the page this call will keep. The old code
    // always requested 50 and sliced to the caller's page (10), so
    // Davi's log showed received=50 kept=10 and positions 11-50 were
    // popped from Python's buffer and thrown away; the next page
    // jumped to the continuation and anonymous fallback entered
    // early. Now the queue page is 50, all 50 are kept (minus hard
    // filters), and any shortfall from filtering pulls the next
    // items from the same buffer/continuation instead of discarding
    // surplus. A source change mid-page (account exhausted ->
    // anonymous) is never mixed into the same page.
    const tracks = [];
    let source = 'none';
    let accountState = '';
    let exhausted = false;
    let received = 0;
    let state = 'empty';
    let filteredOut = 0;
    const attempts = [];
    let seedCounterpart = null;
    let seedCounterpartAbsentAuthoritative = false;
    let first = true;
    let pages = 0;
    while (tracks.length < maxResults && pages < 8) {
      pages += 1;
      const wanted = maxResults - tracks.length;
      // Enter like the site: the seed's click context (origin,
      // real type, endpoint playlist/params) rides along instead
      // of a bare videoId the Python side had to guess from.
      const seedContext = {
        ...(seedTrack?.queueContext || {
          originKind: 'unknown',
          musicVideoType: seedTrack?.musicVideoType
            || seedTrack?.videoType || '',
        }),
        recommendationSource: sourceChoice,
      };
      const result = await youtubeRadio(
        seedVideoId, Math.min(50, wanted + (first ? 1 : 0)),
        first && reset, seedContext);
      const pageSource = result?.diagnostics?.source || 'none';
      // The seed slot of the next response carries its official
      // counterpart; the seed itself is filtered out of the next
      // songs below, so keep the pair aside for the current track.
      // Authoritative absence needs a proven account page that
      // DID deliver counterparts for other slots: if a page ever
      // carries none at all (client limitation), absence on it
      // proves nothing and the button must stay.
      const pageCounterparts = (result?.diagnostics?.attempts || [])
        .reduce((sum, a) => sum + (Number(a.counterpartCount) || 0), 0);
      const authoritativeAbsence = pageSource === 'web-account'
        && pageCounterparts > 0;
      if (!seedCounterpart) {
        const seedSlot = (result?.tracks || []).find(
          (item) => validVideoId(item) === seedVideoId);
        if (seedSlot?.counterpart) seedCounterpart = seedSlot.counterpart;
        else if (seedSlot && authoritativeAbsence) {
          seedCounterpartAbsentAuthoritative = true;
        }
      }
      accountState = result?.diagnostics?.accountState || accountState;
      state = result?.diagnostics?.state || state;
      attempts.push(...(result?.diagnostics?.attempts || []).map((a) => ({
        source: a.source, state: a.state, httpStatus: a.httpStatus,
        received: a.received, kept: a.kept, code: a.code,
        // Safe proof of WHAT was asked and WHO answered: endpoint,
        // seed hash, categorical params, auth proof label and
        // account-marker counts. Never ids, titles or secrets.
        endpoint: a.endpoint, client: a.client,
        seedIdHash: a.seedIdHash, playlistKind: a.playlistKind,
        paramsKind: a.paramsKind, tunerSettingValue: a.tunerSettingValue,
        isAudioOnly: a.isAudioOnly, authProof: a.authProof,
        pages: a.pages, panelSource: a.panelSource,
        panelItems: a.panelItems,
        counterpartDiscarded: a.counterpartDiscarded,
        counterpartCount: a.counterpartCount,
        segmentMapCount: a.segmentMapCount,
        outsidePanelDiscarded: a.outsidePanelDiscarded,
        continuationPresent: a.continuationPresent,
        continuationKind: a.continuationKind,
        seedPosition: a.seedPosition, seedSelected: a.seedSelected,
        selectedCount: a.selectedCount, atvCount: a.atvCount,
        omvCount: a.omvCount, unknownTypeCount: a.unknownTypeCount,
        likeStatusCount: a.likeStatusCount,
        feedbackTokenCount: a.feedbackTokenCount,
        inLibraryCount: a.inLibraryCount,
        panelSourceFirst: a.panelSourceFirst,
        chipCount: a.chipCount, chipLabels: a.chipLabels,
        familiarPresent: a.familiarPresent,
        familiarSelected: a.familiarSelected,
        selectedChipKind: a.selectedChipKind,
        familiarApplyFailed: a.familiarApplyFailed,
        chipParamsPresent: a.chipParamsPresent,
        chipParamsLen: a.chipParamsLen,
        headerKind: a.headerKind,
        overlapAllFamiliar: a.overlapAllFamiliar,
        wrapperCount: a.wrapperCount,
        pagesDetail: a.pagesDetail,
        continuationGate: a.continuationGate,
        originKind: a.originKind,
        seedVideoType: a.seedVideoType,
        counterpartSeed: a.counterpartSeed,
        proofState: a.proofState,
      })));
      if (!first && pageSource !== source) {
        // Do not splice a different source onto this page; the
        // caller reseeds/falls back explicitly and labelled.
        exhausted = true;
        break;
      }
      source = pageSource;
      received += result?.tracks?.length || 0;
      const filtered = await filterRadioTracks(result?.tracks || [], {
        seedVideoId,
        // Account radio: YouTube's order is the recommendation.
        // Anonymous radio: light local taste may reorder.
        preserveOrder: isAccountQueueSource(source),
        blockedKeys,
      });
      const kept = dedupeAndSlice(
        annotateSource(filtered, source), seen, wanted)
        .map((item) => (authoritativeAbsence && item.counterpartAbsent
          && !item.counterpart
          ? { ...item, counterpartAbsentAuthoritative: true } : item));
      filteredOut += Math.max(0, (result?.tracks?.length || 0) - kept.length);
      tracks.push(...kept);
      exhausted = result?.diagnostics?.exhausted === true;
      first = false;
      if (exhausted || !(result?.tracks?.length)) break;
    }
    // A connected web session whose account queue failed or came
    // empty must be labelled in Diagnóstico e Logs, never silently
    // replaced by anonymous/local recommendations.
    const accountFallback = Boolean(accountState)
      && !isAccountQueueSource(source);
    logEvent('PREFETCH',
      accountFallback
        ? 'Fila da conta indisponível; usando reserva rotulada'
        : 'Fila: rádio de próximas músicas', {
      level: accountFallback ? 'warn' : 'info',
      detail: {
        source,
        state,
        accountState,
        localQueue: localQueueEnabled ? 'enabled' : 'disabled',
        seedIdHash: queueIdsHash([seedTrack]),
        seedVideoType: /_ATV$/.test(String(
          seedTrack?.musicVideoType || seedTrack?.videoType || ''))
          ? 'ATV'
          : /_OMV$/.test(String(
              seedTrack?.musicVideoType || seedTrack?.videoType || ''))
            ? 'OMV' : 'unknown',
        attempts,
        received,
        kept: tracks.length,
        filteredOut,
        idsHash: queueIdsHash(tracks),
        exhausted,
      },
    });
    return {
      tracks,
      exhausted,
      source,
      accountState,
      seedCounterpart,
      seedCounterpartVideoId: seedCounterpart
        || seedCounterpartAbsentAuthoritative ? seedVideoId : '',
      seedCounterpartAbsentAuthoritative,
    };
  } catch (_) {
    return {tracks: [], exhausted: false, source: 'none'};
  }
}

/**
 * Collect a broad candidate pool, then rank it once. Sources: seed artist,
 * history/most-played, local playlists, favourite profile artists and a
 * genre discovery search. Small requests (prefetch window) keep the old
 * single-search cost; full queue pages get the diversified pool.
 */
async function collectRankedQueue(seedTrack, { userId, maxResults, usedVariants, seen, existingTracks = [] }) {
  const artistName = pickArtistQueryName(seedTrack) || cleanArtistName(seedTrack?.artist) || null;
  let profile = await getRecommendationProfile().catch(() => null);
  const pool = [];
  const poolLimit = Math.max(maxResults * 3, 18);

  // Artist top songs and the user's own library are collected in
  // parallel; neither may starve the other out of the pool.
  // The artist search dedupes against its OWN seen registry: if it shared
  // the main one, a song that is both a famous artist song and in the
  // user's playlist would be marked seen as artist-top and the playlist
  // copy (the higher-priority source) would be dropped before ranking.
  const artistSeen = createSeen(existingTracks);
  markSeen(artistSeen, seedTrack);
  const [variantSearch, local] = await Promise.all([
    runArtistSearchVariants(
      artistName, artistSeen, maxResults <= 3 ? maxResults : Math.min(poolLimit, Math.max(maxResults * 2, 12)), usedVariants,
      { referenceTrack: seedTrack, requireRelated: true }
    ),
    candidatesFromUser(userId),
  ]);

  const localAll = [...local.playlist, ...local.history];
  if (localAll.length && !Object.keys(profile?.artists || {}).length) {
    // First run after this feature lands: learn from the library/history
    // the user already has instead of starting from an empty profile.
    profile = await recordRecommendationSignals(
      localAll.slice(0, 100).map(track => ({ type: 'play', track }))
    ).catch(() => profile);
  }
  // Playlist songs get reserved pool room even when the artist search
  // already filled its share; ranking decides the final order.
  if (local.playlist.length) {
    pool.push(...dedupeAndSlice(await personalizeQueue(local.playlist), seen, Math.max(maxResults, 12)));
  }
  // Artist top songs next, deduped against the main registry so playlist
  // copies already in the pool keep their priority tag.
  pool.push(...dedupeAndSlice(annotateSource(variantSearch.tracks, 'artist-top'), seen, poolLimit));
  if (local.history.length && pool.length < poolLimit) {
    pool.push(...dedupeAndSlice(await personalizeQueue(local.history), seen, poolLimit - pool.length));
  }

  if (maxResults > 3 && pool.length < poolLimit) {
    const seedArtist = recommendationArtistKey(seedTrack);
    const favouriteArtists = topProfileEntries(profile?.artists, 6)
      .filter(entry => entry.key !== seedArtist)
      .slice(0, 2);
    for (const entry of favouriteArtists) {
      if (pool.length >= poolLimit) break;
      pool.push(...annotateSource(await searchArtistTracks(`${cleanArtistName(entry.label) || entry.key} top hits`, seen, 12, { requireRelated: false }), 'favourite-top'));
    }
    const genre = recommendationGenres(seedTrack)[0] || topProfileEntries(profile?.genres, 1)[0]?.key;
    if (genre && pool.length < poolLimit) {
      pool.push(...await searchArtistTracks(`${genre} music`, seen, 12, { requireRelated: false }));
    }
  }

  if (pool.length < maxResults) {
    pool.push(...await runFallbackSearches(seedTrack, artistName, seen, maxResults - pool.length));
  }

  const tracks = rankRecommendationCandidates(mergeCandidatePool(pool), {
    profile, seedTrack, existingTracks, limit: maxResults,
  });
  logEvent('PREFETCH', 'Músicas relacionadas selecionadas', {
    detail: { source: 'local', count: tracks.length, idsHash: queueIdsHash(tracks), pool: pool.length, artistName, profileArtists: Object.keys(profile?.artists || {}).length },
  });
  return { tracks, artistName, usedVariants: variantSearch.used };
}

// Explicit grid identity for Diagnóstico e Logs: the Player grid
// IS the queue, so its source is account / fallback / local /
// anonymous -- never silently local while a web account is connected.
function gridSourceOf(radio, localMixed = false) {
  if (radio?.source === 'web-youtube') return 'account-youtube';
  if (radio?.source === 'web-account') return 'account';
  // Session sent but account recognition unproven: labelled as
  // such, never as the account and never as plain anonymous.
  if (radio?.source === 'web-unproven') return 'unproven';
  if (radio?.accountState) return 'fallback';
  return localMixed ? 'local' : 'anonymous';
}

export async function buildAutomaticQueue(seedTrack, options = {}) {
  const { userId = null, maxResults = 3, usedVariants = [], blockedKeys = [] } = options;
  const localQueueEnabled = options.localQueueEnabled ?? LOCAL_QUEUE_ENABLED;
  const seen = createSeen([seedTrack], blockedKeys);
  // Radio first: account queue with a web session, anonymous radio
  // seeded by the current track without one. Local algorithm only
  // fills what radio could not provide (and only when enabled).
  const radio = await radioQueueTracks(seedTrack, {
    maxResults, seen, blockedKeys, reset: true, localQueueEnabled,
    recommendationSource: options.recommendationSource || null,
  });
  if (!localQueueEnabled) {
    // Local queue disabled: only the account queue may appear. A
    // short account page stays short (continuation fills it inside
    // radioQueueTracks); failure/exhaustion/no session is an empty,
    // honestly labelled queue -- never local, never generic radio.
    const accountTracks = isAccountQueueSource(radio.source) ? radio.tracks : [];
    if (!accountTracks.length) {
      logEvent('PREFETCH',
        'Fila local desativada; sem fila da conta, próximas vazias', {
          level: 'warn',
          detail: {
            localQueue: 'disabled', source: radio.source,
            accountState: radio.accountState || '',
            discarded: radio.tracks.length,
          },
        });
    }
    return {tracks: accountTracks, artistName: null,
      usedVariants: usedVariants || [],
      radioSource: radio.source, radioExhausted: radio.exhausted,
      radioAccountState: radio.accountState || '',
      seedCounterpart: radio.seedCounterpart || null,
      seedCounterpartVideoId: radio.seedCounterpartVideoId || '',
      seedCounterpartAbsentAuthoritative:
        radio.seedCounterpartAbsentAuthoritative === true,
      localQueue: 'disabled',
      gridSource: gridSourceOf(radio)};
  }
  if (!shouldFillLocalQueue(radio, maxResults)) {
    return {tracks: radio.tracks, artistName: null,
      usedVariants: usedVariants || [],
      radioSource: radio.source, radioExhausted: radio.exhausted,
      radioAccountState: radio.accountState || '',
      seedCounterpart: radio.seedCounterpart || null,
      seedCounterpartVideoId: radio.seedCounterpartVideoId || '',
      seedCounterpartAbsentAuthoritative:
        radio.seedCounterpartAbsentAuthoritative === true,
      gridSource: gridSourceOf(radio)};
  }
  const result = await collectRankedQueue(seedTrack, {
    userId, maxResults: maxResults - radio.tracks.length,
    usedVariants, seen, existingTracks: [seedTrack, ...radio.tracks],
  });
  return {
    tracks: [...radio.tracks, ...result.tracks],
    artistName: result.artistName,
    usedVariants: Array.from(new Set([...(usedVariants || []), ...result.usedVariants])),
    radioSource: radio.source,
    radioExhausted: radio.exhausted,
    radioAccountState: radio.accountState || '',
    seedCounterpart: radio.seedCounterpart || null,
    seedCounterpartVideoId: radio.seedCounterpartVideoId || '',
      seedCounterpartAbsentAuthoritative:
        radio.seedCounterpartAbsentAuthoritative === true,
    gridSource: gridSourceOf(radio, true),
  };
}

/**
 * Extend the queue near the end, fetching new songs without repeating ones
 * already in the current queue. Never returns an already-used song (video OR song).
 */
export async function extendAutomaticQueue(seedTrack, options = {}) {
  const {
    userId = null, existingTracks = [], usedVariants = [], maxResults = 3,
    blockedKeys = [], currentTrack = null, queueSource = '',
    allowFallback = true,
  } = options;
  const localQueueEnabled = options.localQueueEnabled ?? LOCAL_QUEUE_ENABLED;
  const seen = createSeen(existingTracks, blockedKeys);
  markSeen(seen, seedTrack);
  let radio = await radioQueueTracks(seedTrack, {
    maxResults, seen, blockedKeys, reset: false, localQueueEnabled,
    recommendationSource: options.recommendationSource || null,
  });
  // Account queue exhausted (or Python already fell back): first
  // reseed the ACCOUNT radio from the track playing now. Anonymous
  // tracks must not be spliced onto a visible account queue just
  // because the original seed ran out.
  const accountQueue = isAccountQueueSource(queueSource);
  if (((!radio.tracks.length && radio.exhausted) ||
        (accountQueue && !isAccountQueueSource(radio.source))) &&
      currentTrack &&
      validVideoId(currentTrack) !== validVideoId(seedTrack)) {
    // Fresh seen registry: tracks from a discarded fallback page
    // must not block the same songs in the account reseed.
    const reseedSeen = createSeen(existingTracks, blockedKeys);
    markSeen(reseedSeen, seedTrack);
    const reseeded = await radioQueueTracks(currentTrack, {
      maxResults, seen: reseedSeen, blockedKeys, reset: true,
      localQueueEnabled,
      recommendationSource: options.recommendationSource || null,
    });
    if (reseeded.tracks.length || !radio.tracks.length) radio = reseeded;
  }
  if (!localQueueEnabled) {
    // Local queue disabled: extension is account-only too. Anything
    // else is an honestly labelled empty extension; autoplay then
    // only plays tracks already in the queue.
    const accountTracks = isAccountQueueSource(radio.source) ? radio.tracks : [];
    return {tracks: accountTracks, usedVariants: usedVariants || [],
      radioSource: radio.source, radioExhausted: radio.exhausted,
      radioAccountState: radio.accountState || '',
      seedCounterpart: radio.seedCounterpart || null,
      seedCounterpartVideoId: radio.seedCounterpartVideoId || '',
      seedCounterpartAbsentAuthoritative:
        radio.seedCounterpartAbsentAuthoritative === true,
      localQueue: 'disabled',
      gridSource: gridSourceOf(radio)};
  }
  if (accountQueue && !isAccountQueueSource(radio.source) && !allowFallback) {
    return {tracks: [], usedVariants: usedVariants || [],
      radioSource: queueSource, radioExhausted: true,
      radioAccountState: radio.accountState || 'empty',
      gridSource: 'account'};
  }
  if (!shouldFillLocalQueue(radio, maxResults)) {
    return {tracks: radio.tracks, usedVariants: usedVariants || [],
      radioSource: radio.source, radioExhausted: radio.exhausted,
      radioAccountState: radio.accountState || '',
      seedCounterpart: radio.seedCounterpart || null,
      seedCounterpartVideoId: radio.seedCounterpartVideoId || '',
      seedCounterpartAbsentAuthoritative:
        radio.seedCounterpartAbsentAuthoritative === true,
      gridSource: gridSourceOf(radio)};
  }
  const result = await collectRankedQueue(currentTrack || seedTrack, {
    userId, maxResults: maxResults - radio.tracks.length,
    usedVariants, seen,
    existingTracks: [...existingTracks, ...radio.tracks],
  });
  return {
    tracks: [...radio.tracks, ...result.tracks],
    usedVariants: Array.from(new Set([...(usedVariants || []), ...result.usedVariants])),
    radioSource: radio.source,
    radioExhausted: radio.exhausted,
    radioAccountState: radio.accountState || '',
    seedCounterpart: radio.seedCounterpart || null,
    seedCounterpartVideoId: radio.seedCounterpartVideoId || '',
      seedCounterpartAbsentAuthoritative:
        radio.seedCounterpartAbsentAuthoritative === true,
    gridSource: gridSourceOf(radio, true),
  };
}

/** Append candidates to an existing queue avoiding duplicates (video/song). */
export function appendUniqueToQueue(queue, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return queue;
  const seen = createSeen(queue);
  const additions = dedupeAndSlice(candidates, seen, candidates.length);
  return [...queue, ...additions];
}

export function isSameTrack(a, b) {
  return sameTrack(a, b) || (trackIdentityKey(a) && trackIdentityKey(a) === trackIdentityKey(b));
}

export default {
  LOCAL_QUEUE_ENABLED,
  shouldFillLocalQueue,
  trackIdentityKey,
  musicIdentityKey,
  normalizeArtistAlias,
  belongsToArtist,
  pickArtistQueryName,
  buildAutomaticQueue,
  extendAutomaticQueue,
  appendUniqueToQueue,
  isSameTrack,
  rankRecommendationCandidates,
  filterRadioTracks,
  localRecommendationSeed,
  validVideoId,
  queueIdsHash,
};
