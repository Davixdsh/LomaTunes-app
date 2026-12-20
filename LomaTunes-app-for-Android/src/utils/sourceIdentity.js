import { normalizeName, cleanArtistName } from '../services/artistService';

const TOPIC = /^(.*?)\s*(?:[-–—−]\s*|\s+)topic(?:\s*\(\d+\))?\s*$/i;
const PUBLISHERS = new Set(['hybelabels', 'smtown', 'jypentertainment', 'ygentertainment', '1thek', '1thekoriginals', 'sonymusic', 'sonymusicbrasil', 'warnermusic', 'warnermusicbrasil', 'universalmusic', 'universalmusicbrasil', 'gr6explode', 'kqentertainment', 'starship', 'stoneentertainment', 'ponycanyon', 'avex', 'avextrax']);
export function artistNames(raw) {
  const cleaned = cleanArtistName(raw);
  const names = [cleaned, cleaned.replace(/\([^)]*\)/g, ' '), ...cleaned.matchAll(/\(([^)]+)\)/g)].map(value => Array.isArray(value) ? value[1] : value);
  return [...new Set(names.flatMap(value => value.split(/\s+(?:feat\.?|ft\.?|featuring|&)\s+/i)).map(normalizeName).filter(Boolean))];
}
export function sameArtist(a, b) {
  const compact = value => value.replace(/^the\s+/, '').replace(/\s+/g, '');
  return artistNames(a).some(left => artistNames(b).some(right => compact(left) === compact(right)));
}
export function publisherEvidence(candidate, expectedArtist = '') {
  expectedArtist = cleanArtistName(expectedArtist);
  const channel = cleanArtistName(candidate?.channel) || cleanArtistName(candidate?.channelTitle)
    || cleanArtistName(candidate?.uploader) || cleanArtistName(candidate?.author)
    || cleanArtistName(candidate?.artist);
  const rawTopic = channel.match(TOPIC);
  if (rawTopic) return { kind: sameArtist(rawTopic[1], expectedArtist) ? 'topic' : 'topic-other', channel, artistMatches: sameArtist(rawTopic[1], expectedArtist), channelArtist: rawTopic[1] };
  const normalized = normalizeName(channel);
  const stripped = normalized.replace(/\s*(?:vevo|official(?:\s*(?:channel|artist|music))?|oficial|music|records?|entertainment|label)\s*$/i, '').trim();
  const matches = !!expectedArtist && sameArtist(stripped || normalized, expectedArtist);
  if (matches) return { kind: /vevo$/i.test(normalized) ? 'vevo' : /official|oficial/i.test(normalized) ? 'official' : 'artist', channel, artistMatches: true, channelArtist: stripped };
  const label = PUBLISHERS.has(normalized.replace(/\s+/g, '')) || /\b(labels?|records?|entertainment|music\s*group|studios?|company|tv|network|media|distribui\w*)\b/i.test(normalized);
  return { kind: label ? 'label' : 'unknown', channel, artistMatches: false, channelArtist: stripped };
}
