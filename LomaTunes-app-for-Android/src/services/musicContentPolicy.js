import { parseArtistFromTrack, cleanArtistName } from './artistService';
import { publisherEvidence } from '../utils/sourceIdentity';

const TALK_CONTENT_PATTERN = /\b(podcast|interview|entrevista|reaction|reacting|tutorial|gameplay|walkthrough|review|not[ií]cias|documentary|document[aá]rio|making of|behind the scenes)\b/i;

/** Strong evidence for identification/persistence; not a public search gate. */
export function isMusicContent(track) {
  if (!track || track.is_live === true || track.isLive === true || track.live_status === 'is_live') return false;
  const title = String(track.title || '');
  if (TALK_CONTENT_PATTERN.test(title) || /\b(full album|playlist|compila[çc][aã]o)\b/i.test(title)) return false;
  const channel = cleanArtistName(track.channel) || cleanArtistName(track.channelTitle)
    || cleanArtistName(track.uploader) || cleanArtistName(track.author);
  const topic = /^(?!.*\b(fans?|covers?|tribute)\b).+?(?:\s*[-–—−]\s*|\s+)Topic(?:\s*\(\d+\))?$/i.test(channel);
  const categories = Array.isArray(track.categories) ? track.categories : [];
  return topic || track.isMusicTrack === true || track.is_music === true ||
    categories.some(c => String(c).toLowerCase() === 'music' || String(c) === '10') ||
    String(track.categoryId || track.category_id || '') === '10' ||
    Boolean(track.track && (track.artist || track.artists));
}

/** Probable matches remain usable even when a provider omits music metadata. */
export function musicRelevance(track) {
  if (!track) return -100;
  const title = String(track.title || '');
  const channel = cleanArtistName(track.channel) || cleanArtistName(track.channelTitle)
    || cleanArtistName(track.uploader) || cleanArtistName(track.author);
  if (TALK_CONTENT_PATTERN.test(title)) return -100;
  if (isMusicContent(track)) return 100;
  let score = 0;
  if (/official\s*(?:audio|music\s*video|video|mv)|audio\s*oficial|videoclipe|lyrics?|\bletra\b|\bremix\b|\bcover\b/i.test(title)) score += 30;
  if (/vevo\s*$/i.test(channel)) score += 20;
  return score;
}

function publisherPriority(track) {
  const artist = cleanArtistName(parseArtistFromTrack(track)?.artist) || cleanArtistName(track.artist);
  const evidence = publisherEvidence(track, artist);
  return { topic: 30, artist: 30, official: 35, vevo: 35, label: 32 }[evidence.kind] || 0;
}

export function isMusicCandidate(track) {
  return Boolean(track) && musicRelevance(track) >= 0;
}

/** Stable ordering: evidence first, probable music next, unknowns before talk/video. */
export function rankMusicResults(tracks, limit = tracks.length) {
  return tracks.map((track, index) => { const relevance = musicRelevance(track); return { track, index, score: relevance < 0 ? relevance : relevance + publisherPriority(track) * 3 }; })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(item => item.track);
}
