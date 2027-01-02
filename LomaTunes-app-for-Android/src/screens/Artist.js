/**
 * Artist page - LomaTunes
 *
 * YouTube Music-style artist page (Davi 2026-12-26): hero photo
 * with gradient into the background, name, monthly listeners (or
 * subscribers when that is what the server sends), description
 * with MAIS, Aleatório / Mix / Inscrito actions, Principais faixas
 * (plays, album, Mostrar tudo), Álbuns and Singles e EPs rows with
 * Mais arrows. Data comes from youtubeArtist (InnerTube artist
 * browse); the search fallback keeps the page working on builds
 * without the native method. Nothing is invented: fields the
 * server does not send stay hidden.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity,
  ActivityIndicator, Alert, useWindowDimensions,
} from 'react-native';
import Focusable from '../components/Focusable';
import FocusManager from '../native/FocusManager';
import TrackArtwork from '../components/TrackArtwork';
import BackdropFade from '../components/BackdropFade';
import { search, youtubeArtist, youtubeArtistSubscribe, youtubeRadio } from '../native/YtDlpBridge';
import { normalizeName } from '../services/artistService';
import { buildArtistMix } from '../services/artistMix';
import { dedupeAudioVideoPairs } from '../utils/queuePairs';
import { artistHeroHeight } from '../services/artistBanner';
import { prefetchLyricsForTrack } from '../services/lyricsService';
import { getHistory } from '../services/musicService';
import { getUserId } from '../services/userService';
import { getYouTubeAccountStatus } from '../services/youtubeAccountService';

const TOP_TRACKS_PREVIEW = 5;

function formatDuration(seconds) {
  const total = Number(seconds) || 0;
  if (!total) return '';
  const minutes = Math.floor(total / 60);
  return `${minutes}:${String(total % 60).padStart(2, '0')}`;
}

export default function ArtistScreen({ navigation, route }) {
  const artistParam = route?.params?.artist || {};
  const name = String(artistParam.name || artistParam.title || '').trim();
  const [page, setPage] = useState(null);
  const [tracks, setTracks] = useState([]);
  const [albums, setAlbums] = useState([]);
  const [videos, setVideos] = useState([]);
  const [live, setLive] = useState([]);
  const [libraryTracks, setLibraryTracks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [showAllTracks, setShowAllTracks] = useState(false);
  const [showFullDescription, setShowFullDescription] = useState(false);
  const [subscribed, setSubscribed] = useState(null);
  const [heroWidth, setHeroWidth] = useState(0);
  const { width: windowWidth } = useWindowDimensions();
  const scrollRef = useRef(null);
  const offsetRef = useRef(0);
  const albumsScrollRef = useRef(null);
  const singlesScrollRef = useRef(null);
  const videosScrollRef = useRef(null);
  const liveScrollRef = useRef(null);
  const libraryScrollRef = useRef(null);
  const rowOffsetsRef = useRef({});
  const rowOffsetObjectsRef = useRef({});
  const rowOffsetRefFor = (title) => {
    if (!rowOffsetObjectsRef.current[title]) {
      rowOffsetObjectsRef.current[title] = { current: 0 };
    }
    return rowOffsetObjectsRef.current[title];
  };
  const scrollRowBy = (title, rowRef, delta) => {
    const next = Math.max(0, (rowOffsetsRef.current[title] || 0) + delta);
    rowOffsetsRef.current[title] = next;
    rowRef.current?.scrollTo({ x: next, animated: true });
  };
  const openSection = (title, items, kind) => {
    navigation.navigate('ArtistSection', {
      title, items, kind, artistName: displayName,
    });
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!name && !artistParam.browseId) { setLoading(false); return; }
      try {
        const result = await youtubeArtist(name, artistParam.browseId || '')
          .catch(() => null);
        if (cancelled) return;
        if (result?.success && result.artist) {
          setPage(result.artist);
          setSubscribed(result.artist.subscribed);
          setAlbums(result.albums || []);
          setVideos(result.videos || []);
          setLive(result.live || []);
          if ((result.tracks || []).length) {
            setTracks(result.tracks);
            return;
          }
        }
        // Fallback: regular YouTube Music search for the artist.
        const found = await search(name, 30, 'music');
        if (cancelled) return;
        const all = found?.tracks || [];
        const wanted = normalizeName(name);
        const credited = all.filter((track) =>
          normalizeName(track.artist).includes(wanted)
          || (track.artists || []).some((entry) =>
            normalizeName(entry?.name || entry).includes(wanted)));
        setTracks(credited.length >= 3 ? credited : all);
      } catch (_) {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [name, artistParam.browseId]);

  // "Da sua biblioteca": what this profile already played of the
  // artist, from the permanent local history.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const uid = await getUserId();
        const result = await getHistory(uid);
        if (cancelled) return;
        const wanted = normalizeName(name);
        const seen = new Set();
        // Audio row: an ATV/OMV pair from history is one song
        // (studio audio, clip via flip), never both versions.
        setLibraryTracks(dedupeAudioVideoPairs(
          (result.history || []).filter((track) => {
            const id = track.videoId || track.id;
            if (!id || seen.has(id)) return false;
            if (!normalizeName(track.artist).includes(wanted)) return false;
            seen.add(id);
            return true;
          })).queue);
      } catch (_) { /* row simply stays hidden */ }
    })();
    return () => { cancelled = true; };
  }, [name]);

  const playFrom = useCallback((list, index, mediaType = 'audio') => {
    if (!list[index]) return;
    // Audio queues carry each song once (ATV; OMV via flip).
    // Explicit video rows keep every chosen clip untouched.
    const prepared = mediaType === 'video'
      ? { queue: list, index }
      : dedupeAudioVideoPairs(list, index);
    const track = prepared.queue[prepared.index];
    if (!track) return;
    prefetchLyricsForTrack(track).catch(() => {});
    navigation.navigate('Player', {
      track, queue: prepared.queue, initialIndex: prepared.index,
      playlistName: page?.name || name, queueSource: 'artist',
      initialMediaType: mediaType === 'video' ? 'video' : 'audio',
      reattachTrackUri: null,
    });
  }, [navigation, page, name]);

  const playShuffled = useCallback(() => {
    if (!tracks.length) return;
    const shuffled = [...tracks];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    playFrom(shuffled, 0);
  }, [tracks, playFrom]);

  // Mix: ONLY this artist's songs (Davi 2026-12-26). Logged in
  // (real account status): artist-based recommendations
  // mixed with what this person listens to of the artist.
  // Logged out: most famous / trending first (Principais faixas).
  const playMix = useCallback(async () => {
    const seed = tracks[0];
    if (!seed) return;
    const seedId = seed.videoId || seed.id;
    let radioTracks = [];
    try {
      const radio = await youtubeRadio(seedId, 50);
      radioTracks = radio?.tracks || [];
    } catch (_) { /* top/library still make the Mix */ }
    const queue = buildArtistMix({
      artistName: page?.name || name,
      browseId: page?.browseId || artistParam.browseId || '',
      topTracks: tracks,
      radioTracks,
      libraryTracks,
      loggedIn: (await getYouTubeAccountStatus().catch(() => null))?.signedIn === true,
    });
    if (queue.length) playFrom(queue, 0);
  }, [tracks, libraryTracks, page, name,
    artistParam.browseId, playFrom]);

  const toggleSubscribe = useCallback(async () => {
    const browseId = page?.browseId || artistParam.browseId;
    if (!browseId) return;
    const next = !subscribed;
    const result = await youtubeArtistSubscribe(browseId, next)
      .catch(() => null);
    if (result?.success) setSubscribed(next);
    else {
      Alert.alert('Inscrição',
        'Entre com sua conta do YouTube para se inscrever no artista.');
    }
  }, [page, artistParam.browseId, subscribed]);

  const openAlbum = useCallback((album) => {
    navigation.navigate('PlaylistDetail', {
      playlist: {
        id: album.id, youtubePlaylistId: album.id,
        name: album.title,
        artworkUrl: album.thumbnail || null,
      },
    });
  }, [navigation]);

  // Artist photo only, never a song cover (Davi 2026-12-26).
  const heroCandidates = [...new Set([
    page?.thumbnail, page?.avatar,
    artistParam.artworkIsArtist ? artistParam.artworkUrl : null,
  ].filter(Boolean))];
  const heroArtwork = heroCandidates[0] || null;
  const heroHeight = artistHeroHeight(
    heroWidth || windowWidth, page?.thumbnailAspect);
  const displayName = page?.name || name || 'Artista';
  const listenersText = page?.monthlyListeners
    || (page?.subscriberText || '').replace(/^Artista\s*•\s*/i, '');
  const description = page?.description || '';
  const visibleTracks = showAllTracks
    ? tracks : tracks.slice(0, TOP_TRACKS_PREVIEW);
  const albumRow = useMemo(
    () => albums.filter((album) => album.shelf !== 'Singles e EPs'),
    [albums]);
  const singlesRow = useMemo(
    () => albums.filter((album) => album.shelf === 'Singles e EPs'),
    [albums]);

  const renderAlbumRow = (title, row, rowRef, orderBase) => {
    if (!row.length) return null;
    return (
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>{title}</Text>
          <View style={styles.moreArrows}>
            <Focusable id={`artist-${title}-more`} group="artist"
              order={orderBase}
              scrollRef={scrollRef} scrollOffsetRef={offsetRef}
              onPress={() => openSection(title, row, 'album')}>
              <TouchableOpacity focusable={false} style={styles.moreButton}
                onPress={() => openSection(title, row, 'album')}>
                <Text style={styles.moreButtonText}>Mais</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id={`artist-${title}-prev`} group="artist"
              order={orderBase + 1}
              scrollRef={scrollRef} scrollOffsetRef={offsetRef}
              onPress={() => scrollRowBy(title, rowRef, -560)}>
              <TouchableOpacity focusable={false} style={styles.arrowButton}
                onPress={() => scrollRowBy(title, rowRef, -560)}>
                <Text style={styles.arrowText}>‹</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id={`artist-${title}-next`} group="artist"
              order={orderBase + 2}
              scrollRef={scrollRef} scrollOffsetRef={offsetRef}
              onPress={() => scrollRowBy(title, rowRef, 560)}>
              <TouchableOpacity focusable={false} style={styles.arrowButton}
                onPress={() => scrollRowBy(title, rowRef, 560)}>
                <Text style={styles.arrowText}>›</Text>
              </TouchableOpacity>
            </Focusable>
          </View>
        </View>
        <ScrollView ref={rowRef} horizontal
          showsHorizontalScrollIndicator={false}
          onScroll={(e) => {
            rowOffsetsRef.current[title] = e.nativeEvent.contentOffset.x;
            FocusManager.trackScroll(rowRef, rowOffsetRefFor(title), e, 'horizontal');
          }}
          scrollEventThrottle={16}
          contentContainerStyle={styles.albumRowContent}>
          {row.map((album, index) => (
            <Focusable key={album.id} id={`artist-album-${title}-${index}`}
              group="artist" order={orderBase + 3 + index}
              scrollRef={rowRef}
              scrollOffsetRef={rowOffsetRefFor(title)}
              scrollDirection="horizontal"
              scrollRefs={[{ ref: scrollRef, offsetRef, direction: 'vertical' }]}
              onPress={() => openAlbum(album)}>
              <TouchableOpacity focusable={false} style={styles.albumCard}
                onPress={() => openAlbum(album)} activeOpacity={0.7}>
                <View style={styles.albumArtwork}>
                  <TrackArtwork uri={album.thumbnail}
                    style={styles.fillImage} placeholderText="♫" />
                </View>
                <Text style={styles.albumTitle} numberOfLines={2}>
                  {album.title}
                </Text>
                {!!album.subtitle && (
                  <Text style={styles.albumSubtitle} numberOfLines={1}>
                    {album.subtitle}
                  </Text>
                )}
              </TouchableOpacity>
            </Focusable>
          ))}
        </ScrollView>
      </View>
    );
  };

  const renderVideoRow = (title, row, rowRef, orderBase, onOpen) => {
    if (!row.length) return null;
    return (
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>{title}</Text>
          <View style={styles.moreArrows}>
            <Focusable id={`artist-${title}-more`} group="artist"
              order={orderBase}
              scrollRef={scrollRef} scrollOffsetRef={offsetRef}
              onPress={() => openSection(title, row, title === 'Da sua biblioteca' ? 'audio' : 'video')}>
              <TouchableOpacity focusable={false} style={styles.moreButton}
                onPress={() => openSection(title, row, title === 'Da sua biblioteca' ? 'audio' : 'video')}>
                <Text style={styles.moreButtonText}>Mais</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id={`artist-${title}-prev`} group="artist"
              order={orderBase + 1}
              scrollRef={scrollRef} scrollOffsetRef={offsetRef}
              onPress={() => scrollRowBy(title, rowRef, -560)}>
              <TouchableOpacity focusable={false} style={styles.arrowButton}
                onPress={() => scrollRowBy(title, rowRef, -560)}>
                <Text style={styles.arrowText}>‹</Text>
              </TouchableOpacity>
            </Focusable>
            <Focusable id={`artist-${title}-next`} group="artist"
              order={orderBase + 2}
              scrollRef={scrollRef} scrollOffsetRef={offsetRef}
              onPress={() => scrollRowBy(title, rowRef, 560)}>
              <TouchableOpacity focusable={false} style={styles.arrowButton}
                onPress={() => scrollRowBy(title, rowRef, 560)}>
                <Text style={styles.arrowText}>›</Text>
              </TouchableOpacity>
            </Focusable>
          </View>
        </View>
        <ScrollView ref={rowRef} horizontal
          showsHorizontalScrollIndicator={false}
          onScroll={(e) => {
            rowOffsetsRef.current[title] = e.nativeEvent.contentOffset.x;
            FocusManager.trackScroll(rowRef, rowOffsetRefFor(title), e, 'horizontal');
          }}
          scrollEventThrottle={16}
          contentContainerStyle={styles.albumRowContent}>
          {row.map((item, index) => (
            <Focusable key={item.videoId || item.id || `${title}-${index}`}
              id={`artist-video-${title}-${index}`}
              group="artist" order={orderBase + 3 + index}
              scrollRef={rowRef}
              scrollOffsetRef={rowOffsetRefFor(title)}
              scrollDirection="horizontal"
              scrollRefs={[{ ref: scrollRef, offsetRef, direction: 'vertical' }]}
              onPress={() => onOpen(item, index)}>
              <TouchableOpacity focusable={false} style={styles.videoCard}
                onPress={() => onOpen(item, index)} activeOpacity={0.7}>
                <View style={styles.videoArtwork}>
                  <TrackArtwork uri={item.thumbnail || item.artworkUrl}
                    style={styles.fillImage} placeholderText="▶" />
                </View>
                <Text style={styles.albumTitle} numberOfLines={2}>
                  {item.title}
                </Text>
                {!!(item.subtitle || item.artist) && (
                  <Text style={styles.albumSubtitle} numberOfLines={1}>
                    {item.subtitle || item.artist}
                  </Text>
                )}
              </TouchableOpacity>
            </Focusable>
          ))}
        </ScrollView>
      </View>
    );
  };

  const playVideoItem = (list, mediaType = 'video') => (item, index) => {
    playFrom(list.map((entry) => ({
      ...entry,
      id: entry.videoId || entry.id,
      artist: entry.artist || displayName,
      artworkUrl: entry.artworkUrl || entry.thumbnail || null,
      uri: entry.uri
        || `https://www.youtube.com/watch?v=${entry.videoId || entry.id}`,
    })), index, mediaType);
  };

  return (
    <ScrollView ref={scrollRef} style={styles.container}
      contentContainerStyle={styles.content}
      onScroll={(e) => FocusManager.trackScroll(scrollRef, offsetRef, e)}
      scrollEventThrottle={16} showsVerticalScrollIndicator>
      {/* Hero photo with gradient into the page background.
          Composition mirrors the approved playlist backdrop
          (Davi 0.4.29: banner complete, gradient missing): an
          in-flow spacer reserves heroHeight, one absolute
          pointerEvents-none backdrop container holds photo,
          intermediate layer and a single full-height
          BackdropFade in that order, and the back button /
          name / listeners live outside the backdrop as the
          following overlay sibling. The old hero-only shape
          (photo and two fades as direct siblings of the text,
          reverse top fade included) is what did not paint the
          gradient. key={heroArtwork} mounts photo and fade
          together when the artwork resolves/changes. */}
      <View style={[styles.hero, { height: heroHeight }]}
        onLayout={(event) => {
          const width = event.nativeEvent.layout.width;
          if (width && Math.abs(width - heroWidth) > 1) {
            setHeroWidth(width);
          }
        }}>
        <View key={heroArtwork} style={styles.heroBackdrop}
          pointerEvents="none">
          {!!heroArtwork && (
            <TrackArtwork uri={heroArtwork}
              extraUris={heroCandidates.slice(1)}
              style={styles.heroImage} resizeMode="cover"
              highResolution transparentPlaceholder placeholderText="" />
          )}
          <View style={styles.heroTint} />
          <BackdropFade style={styles.heroFade} />
        </View>
        <View style={styles.heroOverlay}>
          {/* zIndex on the Focusable wrapper, not only the inner
              button: the wrapper is the overlay's child, so it is
              the layer that must paint/hit-test above the
              backdrop. */}
          <Focusable id="artist-back" group="artist" order={0}
            style={styles.backWrap}
            scrollRef={scrollRef} scrollOffsetRef={offsetRef}
            onPress={() => navigation.goBack()}>
            <TouchableOpacity focusable={false} style={styles.back}
              onPress={() => navigation.goBack()}>
              <Text style={styles.backText}>‹ Voltar</Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      </View>

      {/* Name/listeners in flow above the description, not in
          the hero overlay: inside the absolute overlay over the
          Fabric backdrop the name did not paint on Windows
          (Davi 2026-12-28, name missing above description). */}
      <View style={styles.heroText}>
        <Text style={styles.name}>{displayName}</Text>
        {!!listenersText && (
          <Text style={styles.listeners}>{listenersText}</Text>
        )}
      </View>

      {!!description && (
        <View style={styles.descriptionBox}>
          <Text style={styles.description}
            numberOfLines={showFullDescription ? undefined : 2}>
            {description}
          </Text>
          <Focusable id="artist-description-more" group="artist" order={1}
            scrollRef={scrollRef} scrollOffsetRef={offsetRef}
            onPress={() => setShowFullDescription(!showFullDescription)}>
            <TouchableOpacity focusable={false}
              onPress={() => setShowFullDescription(!showFullDescription)}>
              <Text style={styles.moreText}>
                {showFullDescription ? 'MENOS' : 'MAIS'}
              </Text>
            </TouchableOpacity>
          </Focusable>
        </View>
      )}

      <View style={styles.actionsRow}>
        <Focusable id="artist-shuffle" group="artist" order={2}
          scrollRef={scrollRef} scrollOffsetRef={offsetRef}
          focusStyle={{ borderColor: '#1DB954', borderWidth: 3 }}
          onPress={playShuffled}>
          <TouchableOpacity focusable={false}
            style={[styles.actionButton, styles.actionPrimary]}
            onPress={playShuffled}>
            <Text style={styles.actionPrimaryText}>⇄ Aleatório</Text>
          </TouchableOpacity>
        </Focusable>
        <Focusable id="artist-mix" group="artist" order={3}
          scrollRef={scrollRef} scrollOffsetRef={offsetRef}
          onPress={playMix}>
          <TouchableOpacity focusable={false} style={styles.actionButton}
            onPress={playMix}>
            <Text style={styles.actionText}>▶ Mix</Text>
          </TouchableOpacity>
        </Focusable>
        {subscribed !== null && subscribed !== undefined && (
          <Focusable id="artist-subscribe" group="artist" order={4}
            scrollRef={scrollRef} scrollOffsetRef={offsetRef}
            onPress={toggleSubscribe}>
            <TouchableOpacity focusable={false} style={styles.actionButton}
              onPress={toggleSubscribe}>
              <Text style={styles.actionText}>
                {subscribed ? '✓ Inscrito' : 'Inscrever-se'}
              </Text>
            </TouchableOpacity>
          </Focusable>
        )}
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Principais faixas</Text>
        {loading ? (
          <ActivityIndicator size="large" color="#1DB954" />
        ) : failed || tracks.length === 0 ? (
          <Text style={styles.emptyText}>
            Não foi possível carregar as músicas deste artista agora.
          </Text>
        ) : (
          <>
            {visibleTracks.map((track, index) => (
              <Focusable key={track.videoId || track.id || `artist-track-${index}`}
                id={`artist-track-${index}`} group="artist" order={10 + index}
                scrollRef={scrollRef} scrollOffsetRef={offsetRef}
                onPress={() => playFrom(tracks, index)}>
                <TouchableOpacity focusable={false} style={styles.row}
                  onPress={() => playFrom(tracks, index)}>
                  <View style={styles.rowArtwork}>
                    <TrackArtwork uri={track.artworkUrl || track.thumbnail}
                      style={styles.fillImage} placeholderText="♫" />
                  </View>
                  <View style={styles.rowInfo}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {track.title}
                    </Text>
                    <Text style={styles.rowMeta} numberOfLines={1}>
                      {[track.plays || track.playCount || '',
                        track.album?.name || track.album || '']
                        .filter(Boolean).join(' • ')}
                    </Text>
                  </View>
                  {!!formatDuration(track.duration) && (
                    <Text style={styles.rowDuration}>
                      {formatDuration(track.duration)}
                    </Text>
                  )}
                </TouchableOpacity>
              </Focusable>
            ))}
            {tracks.length > TOP_TRACKS_PREVIEW && (
              <Focusable id="artist-show-all" group="artist" order={60}
                scrollRef={scrollRef} scrollOffsetRef={offsetRef}
                onPress={() => setShowAllTracks(!showAllTracks)}>
                <TouchableOpacity focusable={false} style={styles.showAll}
                  onPress={() => setShowAllTracks(!showAllTracks)}>
                  <Text style={styles.showAllText}>
                    {showAllTracks ? 'Mostrar menos' : 'Mostrar tudo'}
                  </Text>
                </TouchableOpacity>
              </Focusable>
            )}
          </>
        )}
      </View>

      {renderAlbumRow('Álbuns', albumRow, albumsScrollRef, 70)}
      {renderAlbumRow('Singles e EPs', singlesRow, singlesScrollRef, 110)}
      {renderVideoRow('Vídeos', videos, videosScrollRef, 150,
        playVideoItem(videos))}
      {renderVideoRow('Apresentações ao vivo', live, liveScrollRef, 190,
        playVideoItem(live))}
      {renderVideoRow('Da sua biblioteca', libraryTracks,
        libraryScrollRef, 230, playVideoItem(libraryTracks, 'audio'))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  // No width cap here: the banner bleeds edge to edge (Davi
  // 2026-12-27, it stopped short of both sides inside the old
  // 1500px column). The text sections below keep the cap.
  content: { paddingBottom: 46, width: '100%' },
  // In-flow spacer: reserves the banner height in the scroll
  // column; the backdrop and overlay fill it absolutely.
  hero: {
    width: '100%', overflow: 'hidden',
    backgroundColor: '#282828',
  },
  // Playlist-recipe backdrop container: absolute, clipped, and
  // never hit-tested; photo, intermediate layer and the single
  // fade paint inside it in sibling order.
  heroBackdrop: {
    ...StyleSheet.absoluteFillObject, overflow: 'hidden',
    backgroundColor: '#282828',
  },
  heroImage: { ...StyleSheet.absoluteFillObject, width: '100%', height: '100%' },
  // Intermediate layer between photo and fade, transparent so
  // the banner keeps its approved brightness (the playlist's
  // tint darkens a blurred cover; this photo is the banner).
  heroTint: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'transparent',
  },
  // Full-height gradient: transparent at the top, fully the
  // #121212 page background at the bottom edge, so the photo
  // dissolves into the page with no hard line (BackdropFade's
  // single stretched PNG, no band edges).
  heroFade: { height: '100%' },
  // Back button top, name/listeners bottom, outside the
  // backdrop as its following sibling.
  heroOverlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'space-between',
  },
  backWrap: { zIndex: 2, alignSelf: 'flex-start' },
  back: {
    marginTop: 14, marginLeft: 16, paddingVertical: 6,
    paddingRight: 16, zIndex: 2,
  },
  // No reverse top fade anymore; the shadow keeps Voltar
  // legible over a bright banner top.
  backText: {
    color: '#fff', fontSize: 16, fontWeight: '600',
    textShadowColor: 'rgba(0,0,0,0.65)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
  },
  // Name/listeners stay aligned with the capped text column
  // below while the photo itself bleeds full width.
  heroText: {
    paddingHorizontal: 24, paddingTop: 16, paddingBottom: 2,
    width: '100%', maxWidth: 1500, alignSelf: 'center',
  },
  name: { color: '#fff', fontSize: 40, fontWeight: 'bold' },
  listeners: { color: '#e0e0e0', fontSize: 15, marginTop: 6 },
  descriptionBox: {
    paddingHorizontal: 24, paddingTop: 14, width: '100%',
    maxWidth: 1500, alignSelf: 'center',
  },
  description: { color: '#b3b3b3', fontSize: 14, lineHeight: 20 },
  moreText: {
    color: '#fff', fontSize: 13, fontWeight: '700', marginTop: 6,
    letterSpacing: 0.5,
  },
  actionsRow: {
    flexDirection: 'row', flexWrap: 'wrap', gap: 12,
    paddingHorizontal: 24, paddingTop: 18, width: '100%',
    maxWidth: 1500, alignSelf: 'center',
  },
  actionButton: {
    backgroundColor: '#2a2a2a', borderRadius: 999,
    paddingHorizontal: 22, paddingVertical: 11,
  },
  actionPrimary: { backgroundColor: '#fff' },
  actionText: { color: '#fff', fontSize: 15, fontWeight: '600' },
  actionPrimaryText: { color: '#000', fontSize: 15, fontWeight: '700' },
  section: {
    paddingHorizontal: 24, paddingTop: 28, width: '100%',
    maxWidth: 1500, alignSelf: 'center',
  },
  sectionHeader: {
    flexDirection: 'row', justifyContent: 'space-between',
    alignItems: 'center', marginBottom: 14,
  },
  sectionTitle: {
    color: '#fff', fontSize: 22, fontWeight: 'bold', marginBottom: 14,
  },
  moreArrows: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  arrowButton: {
    width: 38, height: 38, borderRadius: 19, backgroundColor: '#2a2a2a',
    alignItems: 'center', justifyContent: 'center',
  },
  arrowText: { color: '#fff', fontSize: 22, lineHeight: 24 },
  moreButton: {
    borderWidth: 1, borderColor: '#535353', borderRadius: 999,
    paddingHorizontal: 16, paddingVertical: 8, justifyContent: 'center',
  },
  moreButtonText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  emptyText: { color: '#727272', fontSize: 14, fontStyle: 'italic' },
  row: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: '#282828',
  },
  rowArtwork: {
    width: 52, height: 52, borderRadius: 6, overflow: 'hidden',
    marginRight: 12, backgroundColor: '#282828',
  },
  fillImage: { width: '100%', height: '100%' },
  rowInfo: { flex: 1 },
  rowTitle: { color: '#fff', fontSize: 16, marginBottom: 2 },
  rowMeta: { color: '#727272', fontSize: 14 },
  rowDuration: { color: '#727272', fontSize: 14, marginLeft: 12 },
  showAll: {
    alignSelf: 'flex-start', borderWidth: 1, borderColor: '#535353',
    borderRadius: 999, paddingHorizontal: 18, paddingVertical: 8,
    marginTop: 14,
  },
  showAllText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  albumRowContent: { flexDirection: 'row', gap: 16, paddingRight: 8 },
  albumCard: { width: 168 },
  albumArtwork: {
    width: 168, height: 168, borderRadius: 8, overflow: 'hidden',
    backgroundColor: '#282828', marginBottom: 10,
  },
  albumTitle: { color: '#fff', fontSize: 15, fontWeight: '600', marginBottom: 2 },
  albumSubtitle: { color: '#b3b3b3', fontSize: 13 },
  videoCard: { width: 264 },
  videoArtwork: {
    width: 264, height: 148, borderRadius: 8, overflow: 'hidden',
    backgroundColor: '#282828', marginBottom: 10,
  },
});
