const TALK_CONTENT_PATTERN = /\b(podcast|interview|entrevista|reaction|reacting|tutorial|gameplay|walkthrough|review|not[ií]cias|documentary|document[aá]rio|making of|behind the scenes)\b/i;

function isLive(track) {
  return track.is_live === true || track.isLive === true || track.live_status === 'is_live';
}

/** Strong evidence for identification/persistence; not a public search gate. */
export function isMusicContent(track) {
  if (!track || isLive(track)) return false;
  const title = String(track.title || '');
  if (TALK_CONTENT_PATTERN.test(title) || /\b(full album|playlist|compila[çc][aã]o)\b/i.test(title)) return false;
  const channel = String(track.channel || track.channelTitle || track.uploader || track.author || '');
  const topic = /^(?!.*\b(fans?|covers?|tribute)\b).+?(?:\s*[-–—−]\s*|\s+)Topic(?:\s*\(\d+\))?$/i.test(channel);
  const categories = Array.isArray(track.categories) ? track.categories : [];
  return topic || track.isMusicTrack === true || track.is_music === true ||
    categories.some(c => String(c).toLowerCase() === 'music' || String(c) === '10') ||
    String(track.categoryId || track.category_id || '') === '10' ||
    Boolean(track.track && (track.artist || track.artists));
}

/** Metadados musicais incompletos ainda permitem recomendar a faixa. */
export function isMusicCandidate(track) {
  return Boolean(track) && !isLive(track) && !TALK_CONTENT_PATTERN.test(String(track.title || ''));
}
