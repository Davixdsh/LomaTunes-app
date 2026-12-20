/**
 * Title/artist similarity and match confidence for lyrics candidates.
 * Split from lyricsService; scoring thresholds are unchanged.
 */

import { normalizeName } from './artistService';

// ---------------------------------------------------------------------------
// Text similarity
// ---------------------------------------------------------------------------

export function textSimilarity(aRaw, bRaw) {
  // 3. Remove punctuation first for perfect short-word matching ("Don't" == "Dont")
  const stripPunct = (s) => (s || '').replace(/[.,/#!$%^&*;:{}=\-_`~()'"?]/g, '');
  const a = stripPunct(normalizeName(aRaw));
  const b = stripPunct(normalizeName(bRaw));
  if (!a || !b) return 0;
  if (a === b) return 1;

  const cjkRegex = /[\uAC00-\uD7AF\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
  const hasCJK = cjkRegex.test(a) || cjkRegex.test(b);

  let tokensA, tokensB;
  if (hasCJK) {
    tokensA = extractCharTokens(a);
    tokensB = extractCharTokens(b);
  } else {
    tokensA = new Set(a.split(' ').filter(Boolean));
    tokensB = new Set(b.split(' ').filter(Boolean));
  }

  if (!tokensA.size || !tokensB.size) return a === b ? 1 : 0;

  let intersection = 0;
  tokensA.forEach((token) => {
    if (tokensB.has(token)) intersection += 1;
  });

  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = intersection / Math.max(1, union);
  const containment = Math.max(
    intersection / Math.max(1, tokensA.size),
    intersection / Math.max(1, tokensB.size)
  );
  return Math.min(1, Math.max(jaccard, containment * 0.92));
}

function extractCharTokens(str) {
  const tokens = new Set();
  const chars = str.replace(/\s+/g, '');
  for (let i = 0; i < chars.length; i++) {
    tokens.add(chars[i]);
    if (i + 1 < chars.length) {
      tokens.add(chars[i] + chars[i + 1]);
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Validation & Scoring
// ---------------------------------------------------------------------------

export function recordConfidence(record, query) {
  if (!record) return 0;

  const recordArtist = record.artistName || '';
  const recordTitle = record.trackName || record.name || '';

  const queryArtistNorm = normalizeName(query.artist || '');
  const queryTitleNorm = normalizeName(query.title || '');
  const recordArtistNorm = normalizeName(recordArtist);
  const recordTitleNorm = normalizeName(recordTitle);

  if (recordTitleNorm && recordTitleNorm === queryTitleNorm) {
    if (!queryArtistNorm || recordArtistNorm === queryArtistNorm) {
      return 98;
    }
  }

  const titleSim = textSimilarity(recordTitle, query.title);
  const artistSim = query.artist ? textSimilarity(recordArtist, query.artist) : 0.8;

  let confidence = 0;
  if (query.artist) {
    const combined = artistSim * 0.40 + titleSim * 0.60;
    confidence = Math.round(combined * 100);
    if (recordArtistNorm === queryArtistNorm) confidence = Math.max(confidence, 70 + Math.round(titleSim * 28));
    if (recordTitleNorm === queryTitleNorm) confidence = Math.max(confidence, 65 + Math.round(artistSim * 33));
  } else {
    confidence = Math.round(titleSim * 90);
  }

  const recordDuration = Number(record?.duration) || 0;
  const mediaDuration = Number(query.durationSeconds) || 0;
  if (confidence >= 45 && recordDuration > 0 && mediaDuration > 0) {
    const diff = Math.abs(recordDuration - mediaDuration);
    if (diff > 90) confidence -= 15;
    else if (diff > 45) confidence -= 8;
    else if (diff > 20) confidence -= 4;
  }

  return Math.min(100, Math.max(0, confidence));
}

export function confidenceAccepted(confidence) {
  return confidence >= 48;
}

export function candidateMatches(candidate, query) {
  if (!candidate) return false;
  const title = candidate.title || '';
  const artist = candidate.artist || '';
  if (!title && !artist) return true; // provider answered the exact query
  const direct = textSimilarity(title, query.title) * 0.6 + textSimilarity(artist, query.artist) * 0.4;
  const swapped = textSimilarity(title, query.artist) * 0.6 + textSimilarity(artist, query.title) * 0.4;
  if (Math.max(direct, swapped) < 0.45) return false;
  let duration = Number(candidate.duration) || 0;
  if (duration > 10000) duration /= 1000; // some providers report ms
  if (duration > 0 && query.durationSeconds > 0 && Math.abs(duration - query.durationSeconds) > 45) return false;
  return true;
}
