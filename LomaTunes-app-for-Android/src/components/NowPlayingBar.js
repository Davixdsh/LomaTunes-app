import React, { useEffect, useRef, useState } from 'react';
import {
  Image,
  Keyboard,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Focusable from './Focusable';
import useCachedCover from './useCachedCover';
import useMeasuredDimensions from './useMeasuredDimensions';
import { sizedCoverUrl } from '../services/coverCacheService';
import {
  getNowPlayingTrack,
  getPlaybackStatus,
  onPlaybackStatusChange,
} from '../services/mediaService';
import { requestPlaybackAction } from '../services/miniPlayerService';
import { buildArtworkCandidates } from '../utils/artworkUrl';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';

export const NOW_PLAYING_BAR_HEIGHT = 76;

const HIDDEN_ROUTES = new Set(['Player', 'Auth', 'ProfilePicker', 'KioskWifi', 'BoxCompanion']);

function formatTime(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function sameTrack(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.uri === b.uri
    && a.title === b.title
    && (a.artist || a.author || '') === (b.artist || b.author || '')
    && (a.artworkUrl || a.thumbnail || '') === (b.artworkUrl || b.thumbnail || '');
}

/**
 * Bottom now-playing bar (YouTube Music / SimpMusic behaviour, written
 * from scratch for LomaTunes): cover, title/artist, previous,
 * play/pause, next and a seekable progress line. It is the single
 * outside-Player surface -- the top brand no longer duplicates the
 * song, and the Windows floating miniplayer stays a separate window.
 * Transport actions go through the registered Player session, so the
 * queue that is playing is the queue that advances; nothing here owns
 * a second queue or a second player.
 */
export default function NowPlayingBar({ navigation, routeName, bottomOffset = 0 }) {
  const insets = useSafeAreaInsets();
  const windowDimensions = useWindowDimensions();
  const measured = useMeasuredDimensions();
  const width = measured.width > 0 ? measured.width : windowDimensions.width;
  const height = measured.height > 0 ? measured.height : windowDimensions.height;
  const layout = getAdaptiveLayout(width, height, {
    isTV: Platform.isTV === true,
    platformOS: Platform.OS,
  });
  const bottomNav = layout.navPosition === 'bottom';
  const wide = width >= 700;

  const [trackState, setTrack] = useState(() => getNowPlayingTrack());
  const [status, setStatus] = useState(() => getPlaybackStatus());
  const statusRef = useRef(status);
  const [keyboardOpen, setKeyboardOpen] = useState(
    () => Platform.OS === 'android' && Keyboard.isVisible(),
  );
  const [progressWidth, setProgressWidth] = useState(0);

  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardOpen(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardOpen(false));
    return () => { show.remove(); hide.remove(); };
  }, []);

  const routeNameRef = useRef(routeName);
  routeNameRef.current = routeName;
  // Becoming visible again (leaving the Player): resync once from the
  // live status, because updates are skipped while hidden and a
  // paused track emits nothing to catch up with.
  useEffect(() => {
    if (HIDDEN_ROUTES.has(routeName)) return;
    const live = getPlaybackStatus();
    statusRef.current = live;
    setStatus(live);
    setTrack(getNowPlayingTrack());
  }, [routeName]);

  useEffect(() => onPlaybackStatusChange((nextStatus) => {
    // Hidden (Player/login/...): do not re-render 4x/s for a bar
    // nobody sees; the route effect above resyncs on return.
    if (HIDDEN_ROUTES.has(routeNameRef.current)) return;
    const nextTrack = getNowPlayingTrack();
    setTrack((previous) => (sameTrack(previous, nextTrack) ? previous : nextTrack));
    // Native samples arrive every 50ms for karaoke; the bar only
    // needs a few frames per second, so re-render at most every
    // 250ms of position (immediately on play/pause/track/duration).
    const previous = statusRef.current;
    const important = previous.isPlaying !== nextStatus.isPlaying
      || previous.duration !== nextStatus.duration
      || previous.isLoaded !== nextStatus.isLoaded
      || Math.abs((nextStatus.position || 0) - (previous.position || 0)) >= 250;
    if (important) {
      statusRef.current = nextStatus;
      setStatus(nextStatus);
    }
  }), []);

  // Read the identity live on every render too: leaving the Player
  // re-renders this bar with the new route, but no playback status
  // may have fired since the track was remembered (video mode), and
  // a stale null state kept the bar off screen in the installed app.
  const track = getNowPlayingTrack() || trackState;
  const cachedCoverUrl = useCachedCover(track);
  const coverUri = sizedCoverUrl(cachedCoverUrl, 512) || track?.artworkUrl
    || track?.thumbnail || null;
  const videoId = track?.videoId || track?.id || '';
  const candidates = buildArtworkCandidates(coverUri, videoId, [track?.artworkFallbackUrl], false);
  const candidateKey = candidates.join('|');
  const [candidateIndex, setCandidateIndex] = useState(0);
  useEffect(() => { setCandidateIndex(0); }, [candidateKey]);
  const currentCoverUri = candidates[candidateIndex] || null;

  if (!track || HIDDEN_ROUTES.has(routeName) || (bottomNav && keyboardOpen)) {
    return null;
  }

  const duration = Math.max(0, status.duration || track.durationMs || 0);
  const position = Math.min(duration || status.position || 0, Math.max(0, status.position || 0));
  const progress = duration > 0 ? position / duration : 0;
  // Android overlays the bar above the phone tab bar. Windows
  // positions the bar itself, always in flow (global slot below
  // navigation wide/secondary, tab-navigator bottom accessory
  // between scene and tabs phone-like), so no internal offset
  // there.
  const bottom = bottomNav && Platform.OS === 'android'
    ? layout.navHeight + insets.bottom : insets.bottom + bottomOffset;

  const openPlayer = () => {
    // navigate() MERGES params into the existing Player route:
    // without explicitly clearing them, the stale seed track/queue
    // from the selection that started the session survived, and
    // the Player's route-params effect reloaded that old track
    // instead of reattaching to the one now playing (which the
    // queue may have advanced far past). A reattach carries no
    // selection at all.
    navigation?.navigate?.('Player', { reattachTrackUri: track?.uri || null, track: null, queue: null });
  };
  const seekToFraction = (fraction) => {
    if (duration <= 0) return;
    const target = Math.round(Math.max(0, Math.min(1, fraction)) * duration);
    requestPlaybackAction('seek', target);
  };
  const seekBy = (deltaMs) => {
    if (duration <= 0) return;
    requestPlaybackAction('seek', Math.max(0, Math.min(duration, position + deltaMs)));
  };

  const control = (id, order, label, action, content, primary = false) => (
    <Focusable id={id} group="default" order={order} onPress={action}>
      <TouchableOpacity
        focusable={false}
        onPress={action}
        activeOpacity={0.75}
        accessibilityRole="button"
        accessibilityLabel={label}
        style={[styles.control, primary && styles.controlPrimary]}
      >
        {content}
      </TouchableOpacity>
    </Focusable>
  );

  return (
    <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, styles.overlay]} onLayout={measured.onLayout}>
      <View style={[styles.bar, { bottom }]}>
        <Focusable
          id="now-playing-seek"
          group="default"
          order={40}
          onPress={openPlayer}
          onDirection={(direction) => {
            if (direction === 'left') { seekBy(-10000); return true; }
            if (direction === 'right') { seekBy(10000); return true; }
            return false;
          }}
        >
          <TouchableOpacity
            focusable={false}
            activeOpacity={1}
            accessibilityRole="adjustable"
            accessibilityLabel="Progresso da música"
            accessibilityValue={{ min: 0, max: Math.round(duration / 1000), now: Math.round(position / 1000) }}
            style={styles.progressTouch}
            onLayout={(event) => setProgressWidth(event.nativeEvent.layout.width)}
            onPress={(event) => {
              const x = event?.nativeEvent?.locationX;
              if (progressWidth > 0 && Number.isFinite(x)) seekToFraction(x / progressWidth);
            }}
          >
            <View style={styles.progressTrack}>
              <View style={[styles.progressFill, { width: `${progress * 100}%` }]} />
            </View>
          </TouchableOpacity>
        </Focusable>

        <View style={styles.row}>
          <Focusable id="now-playing-open" group="default" order={41} style={styles.identityFocus} onPress={openPlayer}>
            <TouchableOpacity
              focusable={false}
              onPress={openPlayer}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={`Voltar ao player: ${track.title || ''}`}
              style={styles.identity}
            >
              {currentCoverUri ? (
                <Image
                  source={{ uri: currentCoverUri }}
                  resizeMode="cover"
                  onError={() => setCandidateIndex((index) => index + 1)}
                  style={styles.cover}
                />
              ) : (
                <View style={[styles.cover, styles.coverFallback]}>
                  <Text style={styles.coverFallbackText}>♪</Text>
                </View>
              )}
              <View style={styles.info}>
                <Text style={styles.title} numberOfLines={1}>
                  {track.title || 'Sem título'}
                </Text>
                <Text style={styles.artist} numberOfLines={1}>
                  {track.artist || track.author || ''}
                </Text>
              </View>
            </TouchableOpacity>
          </Focusable>

          {wide ? (
            <Text style={styles.time}>
              {`${formatTime(position)} / ${formatTime(duration)}`}
            </Text>
          ) : null}

          <View style={styles.controls}>
            {control(
              'now-playing-previous', 42, 'Música anterior',
              () => requestPlaybackAction('previous'),
              (
                <View style={styles.skipIcon}>
                  <View style={styles.skipBar} />
                  <Text style={styles.skipGlyph}>{'◀︎'}</Text>
                </View>
              ),
            )}
            {control(
              'now-playing-toggle', 43, status.isPlaying ? 'Pausar' : 'Tocar',
              () => requestPlaybackAction('toggle'),
              status.isPlaying ? (
                <View style={styles.pauseBars}>
                  <View style={styles.pauseBar} />
                  <View style={styles.pauseBar} />
                </View>
              ) : (
                <Text style={styles.playGlyph}>{'▶︎'}</Text>
              ),
              true,
            )}
            {control(
              'now-playing-next', 44, 'Próxima música',
              () => requestPlaybackAction('next'),
              (
                <View style={styles.skipIcon}>
                  <Text style={styles.skipGlyph}>{'▶︎'}</Text>
                  <View style={styles.skipBar} />
                </View>
              ),
            )}
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Above the navigator scenes (the Player modal scene carries
  // zIndex 2 on Windows); the inner bar's zIndex alone is not a
  // sibling of those scenes, so the wrapper must carry it.
  overlay: {
    zIndex: 20,
    elevation: 20,
  },
  bar: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: NOW_PLAYING_BAR_HEIGHT,
    zIndex: 20,
    backgroundColor: '#1f1f1f',
    borderTopWidth: 1,
    borderTopColor: '#303030',
  },
  progressTouch: {
    height: 12,
    justifyContent: 'center',
  },
  progressTrack: {
    height: 4,
    backgroundColor: '#3d3d3d',
  },
  progressFill: {
    height: 4,
    backgroundColor: '#1DB954',
  },
  row: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingBottom: 4,
  },
  identityFocus: {
    flex: 1,
    minWidth: 0,
  },
  identity: {
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 0,
  },
  cover: {
    width: 48,
    height: 48,
    borderRadius: 6,
    marginRight: 12,
    backgroundColor: '#282828',
  },
  coverFallback: {
    backgroundColor: '#1DB954',
    alignItems: 'center',
    justifyContent: 'center',
  },
  coverFallbackText: {
    color: '#fff',
    fontSize: 24,
  },
  info: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '800',
  },
  artist: {
    color: '#b3b3b3',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 1,
  },
  time: {
    color: '#b3b3b3',
    fontSize: 12,
    fontWeight: '600',
    marginHorizontal: 12,
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  control: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  controlPrimary: {
    backgroundColor: '#1DB954',
  },
  playGlyph: {
    color: '#fff',
    fontSize: 18,
    lineHeight: 22,
    marginLeft: 3,
    includeFontPadding: false,
  },
  pauseBars: {
    flexDirection: 'row',
    gap: 5,
  },
  pauseBar: {
    width: 5,
    height: 18,
    backgroundColor: '#fff',
  },
  skipIcon: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  skipBar: {
    width: 4,
    height: 18,
    backgroundColor: '#fff',
  },
  skipGlyph: {
    color: '#fff',
    fontSize: 16,
    lineHeight: 20,
    includeFontPadding: false,
  },
});
