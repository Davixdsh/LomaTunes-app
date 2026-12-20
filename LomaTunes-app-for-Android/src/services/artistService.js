/**
 * ArtistService - LomaTunes Mobile
 *
 * The displayed title/artist are ALWAYS the original YouTube ones: nothing
 * here renames a track, and there is no external identification (the old
 * MusicBrainz identification/renaming and its persisted cache were removed;
 * a leftover '@loma_artist_identification_v2' entry is simply never read).
 *
 * What remains is internal-only query data for the audio/video flip and
 * lyrics search: resolveQueryIdentity() prefers the structured track.artist
 * and only parses the video title (ARTIST - SONG, ARTIST | SONG,
 * "ARTIST 'Song' Official MV", feat./ft., etc.) when there is no structured
 * artist. That parse result is never written back to the displayed track
 * or the queue.
 */

// Typical marks of channels that are NOT the artist (label/company/etc.).
const CHANNEL_ORGANIZATION_HINTS = /(labels?|records?|entertainment|company|distribut|network|productions?|studios?|corp|inc|tv|vevo|media|official)\b/i;

// Common markers in YouTube titles that are not part of the
// song name.
const TITLE_ARTIFACTS = [
  'videoclipe oficial',
  'clipe oficial',
  'vídeo oficial',
  'video oficial',
  'áudio oficial',
  'audio oficial',
  'official music video',
  'official mv',
  'music video',
  'official video',
  'official audio',
  'lyric video',
  'lyrics video',
  'official lyric video',
  'audio only',
  'official 4k',
  '4k remaster',
  'hd video',
  'official hd',
];

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

/** Extract the video ID (YouTube) from a track object or URL. */
export function getVideoId(trackOrUrl) {
  if (!trackOrUrl) return null;
  if (typeof trackOrUrl === 'string') {
    const match = String(trackOrUrl).match(/[?&]v=([A-Za-z0-9_-]{6,})/);
    return match ? match[1] : null;
  }
  const track = trackOrUrl;
  const rawId = track.id || track.videoId || track.video_id;
  if (rawId && typeof rawId === 'string' && /^[A-Za-z0-9_-]{6,}$/.test(rawId)) {
    // Lavalink IDs (encoded) may contain characters outside the YouTube
    // pattern; in that case the URL is the most reliable source.
    if (/^[A-Za-z0-9_-]{11}$/.test(rawId)) return rawId;
  }
  if (track.uri) {
    const fromUri = getVideoId(track.uri);
    if (fromUri) return fromUri;
  }
  return (rawId && typeof rawId === 'string') ? rawId : null;
}

/** Return a stable key for caching a track's identification. */
export function getTrackKey(track) {
  if (!track) return null;
  const videoId = getVideoId(track);
  if (videoId) return `vid:${videoId}`;
  if (track.uri) return `uri:${track.uri}`;
  return `id:${String(track.id || '')}:${String(track.title || '')}`;
}

export function getChannelName(track) {
  if (!track) return '';
  for (const value of [track.channel, track.channelTitle, track.uploader, track.author, track.artist]) {
    const name = cleanArtistName(value);
    if (name) return name;
  }
  return '';
}

/** Compare names ignoring accents/case/punctuation. */
export function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------------------
// Category-prefix defence (single source of truth)
// ---------------------------------------------------------------------------
//
// YouTube shelf subtitles read "Song \u2022 Artist \u2022 Album \u2022 3:45"
// (localized). Only the music search used to strip the category, so Home,
// the account queue, playlists, history and old caches delivered the
// whole subtitle -- or the category alone -- as the artist. That broke
// the clip query ("M\u00fasica \u2022 X Song") and the artist-mismatch gate
// rejected the real OMV (STREAM_VIDEO_NOT_FOUND). Every surface now
// cleans through cleanArtistName() here; searchService only imports it.
//
// Rules: a category label alone is not an artist (''); with a bullet /
// middot / pipe separator the artist is the first non-category segment
// (the rest of a subtitle is album/year/duration metadata); without a
// separator the name is kept verbatim, so a real artist called
// "Music ..." / "Single ..." / "Album ..." is never erased.
const CATEGORY_LABELS = new Set([
  'song', 'songs', 'music', 'musica', 'musicas', 'cancion', 'canciones',
  'chanson', 'chansons', 'video', 'videos', 'clip', 'clips', 'clipe',
  'clipes', 'single', 'singles', 'album', 'albums', 'ep', 'eps',
  'playlist', 'playlists', 'audio', 'track', 'faixa', 'tema', 'titre',
  'titel', 'lied', 'musik', 'canzone', 'brano', 'nummer', 'videoclipe',
  'official video', 'video oficial', 'official audio', 'audio oficial',
  'music video', 'official music video', 'clipe oficial',
]);
const CATEGORY_SEPARATOR = /[\u2022\u00b7|]/;

function artistNameText(value) {
  const name = typeof value === 'string'
    ? value : value?.name || value?.title || value?.text;
  return typeof name === 'string' ? name.trim() : '';
}

/** Is this whole segment just a shelf category label ("M\u00fasica", "EP")? */
export function isCategoryLabel(value) {
  const text = artistNameText(value);
  return !!text && CATEGORY_LABELS.has(normalizeName(text));
}

function isSubtitleMetadataSegment(segment) {
  const text = String(segment || '').trim();
  return isCategoryLabel(text)
    || /^\d{4}$/.test(text)
    || /^\d+(:\d{2})+$/.test(text)
    || /^[\d.,]+\s*(?:mi|mil|k|m|b)?\s*(?:de\s+)?(?:visualiza\w*|views?|reprodu\w*|plays?)$/i.test(text);
}

/**
 * The real artist from a possibly contaminated artist/channel/subtitle
 * value, or '' when the value is only a category label. See the rules
 * above; a name without a separator is returned verbatim.
 */
export function cleanArtistName(value) {
  const text = artistNameText(value);
  if (!text) return '';
  if (!CATEGORY_SEPARATOR.test(text)) {
    return isCategoryLabel(text) ? '' : text;
  }
  const segments = text.split(CATEGORY_SEPARATOR)
    .map((segment) => segment.trim()).filter(Boolean);
  for (const segment of segments) {
    if (!isSubtitleMetadataSegment(segment)) return segment;
  }
  return '';
}

/** Cleaned artist list (strings), category-only entries dropped. */
export function cleanArtistList(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const name = cleanArtistName(value);
    const key = normalizeName(name);
    if (!name || seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

/** True when the value carries category/subtitle contamination. */
export function isContaminatedArtistName(value) {
  const text = artistNameText(value);
  return !!text && cleanArtistName(text) !== text;
}

/**
 * Copy of a track with every artist-shaped field cleaned (artist,
 * artists, channel, channelTitle, uploader, author). A category-only
 * artist falls back to the cleaned artists list; it is never replaced
 * by a label channel here, so title parsing still gets its chance.
 */
export function cleanTrackArtistFields(track) {
  if (!track || typeof track !== 'object') return track;
  const artists = Array.isArray(track.artists)
    ? track.artists.map((entry) => {
      const name = cleanArtistName(entry);
      if (!name) return null;
      return typeof entry === 'string' ? name : { ...entry, name };
    }).filter(Boolean)
    : track.artists;
  const cleaned = { ...track, artists };
  for (const field of ['channel', 'channelTitle', 'uploader', 'author']) {
    if (typeof track[field] === 'string' || (track[field] && typeof track[field] === 'object')) {
      cleaned[field] = cleanArtistName(track[field]);
    }
  }
  const artistNames = cleanArtistList(Array.isArray(track.artists) ? track.artists : []);
  cleaned.artist = cleanArtistName(track.artist)
    || artistNames.join(' feat. ')
    || '';
  return cleaned;
}

/**
 * Cleaned form of a NORMALIZED artist key segment (lyrics/cover cache
 * keys, preference ids, recommendation profile keys). The separator is
 * already lost there ("musica stray kids"), so this only ever builds an
 * ALIAS key: callers copy/merge into it and keep the original entry, so
 * a real artist literally named "Music X" keeps its own key too.
 */
export function cleanNormalizedArtistKey(value) {
  let tokens = normalizeName(value).split(' ').filter(Boolean);
  while (tokens.length && CATEGORY_LABELS.has(tokens[0])) tokens = tokens.slice(1);
  while (tokens.length > 1 && (CATEGORY_LABELS.has(tokens[tokens.length - 1])
      || /^\d{4}$/.test(tokens[tokens.length - 1]))) {
    tokens = tokens.slice(0, -1);
  }
  return tokens.join(' ');
}

/** Remove common video markers (MV, Official, etc.) from a text. */
export function cleanTitleText(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  // Remove "[...]" and "(...)" attachments that are only markers.
  text = text
    .replace(/\[(official\s*)?(music\s*video|mv|lyric\s*video|audio|video)\]/gi, '')
    .replace(/\((official\s*)?(music\s*video|mv|lyric\s*video|audio|video)\)/gi, '');
  TITLE_ARTIFACTS.forEach((artifact) => {
    text = text.replace(new RegExp(`\\s*${artifact.replace(/\s+/g, '\\s*')}\\s*`, 'gi'), ' ');
  });
  text = text
    .replace(/\b(m\/v|mv|4k|hd)\b/gi, ' ')
    .replace(/[|·•]\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
  return text.replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, '').trim();
}

function looksLikeOrganization(name) {
  const value = normalizeName(name);
  if (!value) return false;
  // An organization usually has too short a name to be a real artist?
  // Here we only use the known label/corporate channel markers.
  if (CHANNEL_ORGANIZATION_HINTS.test(String(name || ''))) return true;
  return /^(vevo|official|topic|label)/i.test(String(name || '').trim());
}

function splitFeaturing(segment) {
  const parts = segment.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i);
  return parts
    .map((part) => part.replace(/^\(|\)$/g, '').trim())
    .filter(Boolean);
}

/**
 * Local synchronous parse of the video title.
 *
 * Recognizes:
 *  - ARTIST - SONG / ARTIST – SONG / ARTIST | SONG
 *  - SONG - ARTIST (when the suffix matches the channel)
 *  - ARTIST feat./ft. ARTIST - SONG
 *  - ARTIST (nickname) 'Song' Official MV
 *
 * Returns a partial result (verified=false) used for immediate display
 * and as a starting point for the external query.
 */
export function parseArtistFromTrack(track) {
  const channel = getChannelName(track);
  const rawTitle = String(track.title || '').replace(/^\s*\[(?:mv|m\/v|official\s*(?:video|mv)|clipe\s*oficial)\]\s*/i, '').trim();
  const noResult = {
    artist: null,
    artists: [],
    title: rawTitle,
    confidence: 20,
    verified: false,
    source: 'title-parse',
  };
  if (!rawTitle) return noResult;

  const quoted = rawTitle.match(/^\s*(.+?)\s*["“]([^"”]+)["”]/)
    || rawTitle.match(/^\s*(.+?)\s*[「『]([^」』]+)[」』]/)
    || rawTitle.match(/^\s*(.+?)\s+'(.+)'/);
  const sepMatch = rawTitle.match(/^\s*(.+?)\s*(?:-\s|–\s|—\s|_\s|\|\s?)\s*(.+?)\s*$/);

  const build = (artistSegment, titleSegment) => {
    const artists = splitFeaturing(cleanArtistName(artistSegment));
    const artist = artists.length ? artists.join(' feat. ') : null;
    const title = cleanTitleText(titleSegment) || cleanTitleText(rawTitle);
    if (!artist) {
      return { ...noResult, title: title || rawTitle };
    }
    // Name with a nickname in parentheses, e.g.: "ILLIT (아일릿)" -> "ILLIT".
    const mainArtist = artist.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    const artistList = artists.map((item) => item.replace(/\s*\([^)]*\)\s*/g, ' ').trim());
    const artistMain = mainArtist || artistList[0];
    const confidence = titleSegment ? 68 : 55;
    return {
      artist: artistMain,
      artists: artistList,
      title: title || rawTitle,
      confidence,
      verified: false,
      source: 'title-parse',
      channelName: channel,
    };
  };

  // Form "ARTIST (alias) 'SONG' Official MV" — no separator.
  if (quoted) {
    const artistPart = quoted[1].trim();
    // The artist cannot be just the channel (e.g.: "HYBE LABELS 'Magnetic'").
    const candidate = build(artistPart, quoted[2]);
    if (candidate.artist && !looksLikeOrganization(candidate.artist)) {
      return candidate;
    }
  }

  if (sepMatch) {
    const left = sepMatch[1].trim();
    const right = sepMatch[2].trim();
    const leftArtists = splitFeaturing(left);
    const leftIsArtist = leftArtists.length > 0 &&
      !looksLikeOrganization(leftArtists[0] || left);

    if (leftIsArtist) {
      return build(left, right);
    }

    // Inverted form "SONG - ARTIST": the suffix usually matches the
    // channel/uploader when the video is by the artist or the title comes first.
    const rightClean = cleanTitleText(right);
    const rightArtists = splitFeaturing(rightClean);
    if (rightArtists.length && looksLikeOrganization(left)) {
      // E.g.: "New Song (Official Video) - ARTIST Official"
      return build(right, left);
    }
    const leftClean = cleanTitleText(left);
    if (rightArtists.length && channel && normalizeName(rightArtists[0]) === normalizeName(channel)) {
      return build(right, leftClean || left);
    }
    // Fallback: keep the usual artist - song order.
    return build(left, right);
  }

  return noResult;
}

// ---------------------------------------------------------------------------
// Internal query identity (flip/lyrics search only, never displayed)
// ---------------------------------------------------------------------------

// Label/publisher channel names that search normalization may copy into
// track.artist as a fallback; they are not a structured artist.
const KNOWN_PUBLISHER_NAMES = new Set([
  'hybelabels', 'smtown', 'jypentertainment', 'ygentertainment', '1thek',
  '1thekoriginals', 'sonymusic', 'sonymusicbrasil', 'warnermusic',
  'warnermusicbrasil', 'universalmusic', 'universalmusicbrasil', 'gr6explode',
  'kqentertainment', 'starship', 'stoneentertainment', 'ponycanyon', 'avex',
  'avextrax',
]);
const ORGANIZATION_SUFFIX = /\b(labels?|records?|entertainment|company|distribut\w*|network|productions?|studios?|media|corp|inc)\b/i;
const TOPIC_SUFFIX = /^(.*?)\s*(?:[-\u2013\u2014\u2212]\s*|\s+)topic(?:\s*\(\d+\))?$/i;

/**
 * The structured artist of a track, or '' when track.artist is missing or is
 * only the publishing channel copied in as a fallback (label/distributor).
 * A "- Topic" suffix is dropped: the Topic channel IS the artist.
 */
function structuredArtist(track) {
  if (!track || typeof track !== 'object') return '';
  const channel = cleanArtistName(track.channel) || cleanArtistName(track.channelTitle) ||
    cleanArtistName(track.uploader) || cleanArtistName(track.author);
  const candidates = [cleanArtistName(track.artist)];
  if (Array.isArray(track.artists) && track.artists.length) {
    candidates.push(cleanArtistList(track.artists).join(' feat. '));
  }
  for (const candidate of candidates) {
    let artist = candidate;
    if (!artist || /^(desconhecido|unknown)$/i.test(artist)) continue;
    const topic = artist.match(TOPIC_SUFFIX);
    if (topic) artist = topic[1].trim();
    if (!artist) continue;
    if (KNOWN_PUBLISHER_NAMES.has(normalizeName(artist).replace(/\s+/g, ''))) continue;
    if (channel && normalizeName(artist) === normalizeName(channel)) {
      // Artist copied from the channel: a label/company channel is not the
      // artist (parse the title instead); "Artist Official"/"ArtistVEVO"
      // is the artist's own channel, so keep the stripped name.
      if (ORGANIZATION_SUFFIX.test(artist)) continue;
      const stripped = artist.replace(/\s*(?:official|oficial|vevo)\s*$/i, '').trim();
      if (stripped) artist = stripped;
    }
    return artist;
  }
  return '';
}

function mainArtistName(artist) {
  return (splitFeaturing(artist)[0] || artist).split(/\s+&\s+/)[0].trim() || artist;
}

/** Does a title segment ("ARTIST" in "ARTIST - SONG") name this artist? */
function artistSegmentMatches(segment, artist) {
  const seg = normalizeName(segment);
  const full = normalizeName(artist);
  const main = normalizeName(mainArtistName(artist));
  if (!seg || !full) return false;
  if (seg === full || seg === main) return true;
  // Featuring credits spelled differently: "A & B" vs "A feat. B".
  const compact = (value) => value.split(' ')
    .filter((token) => !['feat', 'ft', 'featuring'].includes(token)).join(' ');
  if (compact(seg) === compact(full)) return true;
  // Nickname in parentheses: "Stray Kids(스트레이 키즈)" for "Stray Kids".
  const raw = String(segment || '').trim();
  const mainRaw = mainArtistName(artist);
  return raw.toLowerCase().startsWith(mainRaw.toLowerCase()) &&
    raw.slice(mainRaw.length).trimStart().startsWith('(');
}

/**
 * Song title for internal search when the artist is already structured:
 * drop only this artist's own prefix/suffix and video markers from the
 * original title. The displayed title is never changed.
 */
function queryTitleForStructuredArtist(artist, rawTitle) {
  let title = String(rawTitle || '')
    .replace(/^\s*\[(?:mv|m\/v|official\s*(?:video|mv)|clipe\s*oficial)\]\s*/i, '')
    .trim();
  const quoted = title.match(/^\s*(.+?)\s*["\u201C]([^"\u201D]+)["\u201D]/)
    || title.match(/^\s*(.+?)\s*[\u300C\u300E]([^\u300D\u300F]+)[\u300D\u300F]/)
    || title.match(/^\s*(.+?)\s+'(.+)'/);
  const sepMatch = title.match(/^\s*(.+?)\s*(?:-\s|\u2013\s|\u2014\s|_\s|\|\s?)\s*(.+?)\s*$/);
  if (quoted && artistSegmentMatches(quoted[1], artist)) {
    title = quoted[2];
  } else if (sepMatch && artistSegmentMatches(sepMatch[1], artist)) {
    title = sepMatch[2];
  } else if (sepMatch && artistSegmentMatches(sepMatch[2], artist)) {
    title = sepMatch[1];
  }
  return cleanTitleText(title) || cleanTitleText(rawTitle) || String(rawTitle || '');
}

/**
 * Artist + title for INTERNAL search only (audio/video flip, lyrics,
 * recording preferences). Prefers the structured track.artist; the title
 * parse runs only when there is no structured artist. Synchronous, no
 * network, no cache, and the result must never rename the displayed track.
 */
export function resolveQueryIdentity(track) {
  const rawTitle = String(track?.title || '');
  const artist = structuredArtist(track);
  if (artist) {
    const artists = Array.isArray(track.artists) && track.artists.length
      ? cleanArtistList(track.artists)
      : [artist];
    return {
      artist,
      artists: artists.length ? artists : [artist],
      title: queryTitleForStructuredArtist(artist, rawTitle),
      confidence: 90,
      verified: false,
      source: 'structured',
    };
  }
  const parsed = parseArtistFromTrack(track || {});
  return {
    artist: parsed.artist || null,
    artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
    title: parsed.title || rawTitle,
    confidence: parsed.confidence || 20,
    verified: false,
    source: 'title-parse',
  };
}

// ---------------------------------------------------------------------------
// Compatible API (identification removed: no network, no renaming)
// ---------------------------------------------------------------------------

/**
 * Formerly the MusicBrainz identification. Now it only resolves the
 * internal query identity (structured artist or local title parse); it
 * never renames the track and never touches the network or a cache.
 */
export async function identifyTrack(track) {
  return resolveQueryIdentity(track);
}

/**
 * Normalize a track object keeping the ORIGINAL YouTube title/artist.
 * The identification argument is accepted for compatibility and ignored:
 * nothing here may rename the displayed track or a queue item.
 */
export function enrichTrack(track, _identification = null) {
  const raw = track && typeof track === 'object' ? { ...track } : { title: '' };
  const base = cleanTrackArtistFields(raw);
  const channel = base.channel || base.channelTitle || base.uploader || base.author ||
    (typeof base.artist === 'string' ? base.artist : '');
  return {
    ...base,
    originalTitle: base.originalTitle || base.title || '',
    channel,
    title: base.title || '',
    artist: base.artist || base.author || base.uploader || channel || 'Desconhecido',
    artists: Array.isArray(base.artists) ? base.artists : [],
  };
}

/**
 * Formerly started the background identification and reported a renamed
 * track through onUpdate. Now a no-op: the original title/artist stay.
 * Returns the same cancellation function shape as before.
 */
export function startTrackIdentification(_track, _onUpdate = null) {
  return () => {};
}

/** Formerly fired with a renamed track; now never fires. */
export function onIdentified(_callback) {
  return () => {};
}

/** The persisted identification cache is gone and never read. */
export async function getCachedIdentification(_track) {
  return null;
}

/** The in-memory identification cache is gone. */
export function getIdentifiedSnapshot(_track) {
  return null;
}

/** Check whether two objects describe the same video/song. */
export function sameTrack(a, b) {
  if (!a || !b) return false;
  const keyA = getTrackKey(a);
  const keyB = getTrackKey(b);
  if (keyA && keyB && keyA === keyB) return true;
  return false;
}

export default {
  getVideoId,
  getTrackKey,
  getChannelName,
  cleanArtistName,
  cleanArtistList,
  cleanTrackArtistFields,
  cleanNormalizedArtistKey,
  isCategoryLabel,
  isContaminatedArtistName,
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
  resolveQueryIdentity,
  enrichTrack,
  identifyTrack,
  startTrackIdentification,
  getCachedIdentification,
  getIdentifiedSnapshot,
  onIdentified,
  sameTrack,
};
