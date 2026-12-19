import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Image,
  Keyboard,
  Platform,
  Text,
  TouchableOpacity,
  View,
  StyleSheet,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Focusable from './Focusable';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import { getCurrentUser, onAuthChange } from '../services/userService';
import {
  getCurrentTrack,
  getPlaybackStatus,
  onPlaybackStatusChange,
} from '../services/mediaService';
import useCachedCover from './useCachedCover';
import { sizedCoverUrl } from '../services/coverCacheService';
import { buildArtworkCandidates } from '../utils/artworkUrl';
import { youtubeAuthStatus } from '../native/YtDlpBridge';
import { onYouTubeAccountChange } from '../services/youtubeAccountService';

export const MAIN_NAV_HEIGHT = 82;

const labels = {
  Home: 'Home',
  Search: 'Pesquisar',
  Library: 'Biblioteca',
  Profile: 'Perfil',
};

const icons = {
  Home: '⌂',
  Search: '⌕',
  Library: '▤',
  Profile: '●',
};

/**
 * Navigation shell used by the BottomTabNavigator, rendered at the top
 * because of the navigator's custom slot. The slot takes the whole screen, but
 * pointerEvents="box-none" keeps the content below normally interactive.
 */

/**
 * The now-playing cover as a record: an exact circle (size = diameter,
 * radius = half) clipped by an identical circular wrapper, rotating
 * around its own center. It never disappears: artwork candidates fall
 * back one by one (upgraded YouTube rendition, original, YouTube
 * thumbnails for the video id) and the final fallback is the music
 * note on the green circle, not an empty transparent image.
 */
function SpinningCover({ track, uri, size, spinValue }) {
  const videoId = track?.videoId || track?.id || '';
  const candidates = buildArtworkCandidates(uri, videoId, [], false);
  const candidateKey = candidates.join('|');
  const [candidateIndex, setCandidateIndex] = useState(0);
  useEffect(() => { setCandidateIndex(0); }, [candidateKey]);
  const currentUri = candidates[candidateIndex] || null;
  const circle = { width: size, height: size, borderRadius: size / 2 };
  return (
    <View style={[circle, styles.spinClip]}>
      <Animated.View
        style={[
          circle,
          styles.spinCenter,
          {
            transform: [{
              rotate: spinValue.interpolate({
                inputRange: [0, 1],
                outputRange: ['0deg', '360deg'],
              }),
            }],
          },
        ]}
      >
        {currentUri ? (
          <Image
            source={{ uri: currentUri }}
            resizeMode="cover"
            onError={() => setCandidateIndex((index) => index + 1)}
            style={[circle, styles.spinImage]}
          />
        ) : (
          <View style={[circle, styles.spinFallback]}>
            <Text style={styles.logoText}>♪</Text>
          </View>
        )}
      </Animated.View>
    </View>
  );
}

export default function TopTabBar({ state, navigation }) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const layout = getAdaptiveLayout(width, height, {
    isTV: Platform.isTV === true,
    platformOS: Platform.OS,
  });
  const isTVLayout = Platform.isTV === true || width >= 800;
  const bottomNav = layout.navPosition === 'bottom';
  const [keyboardOpen, setKeyboardOpen] = useState(
    () => Platform.OS === 'android' && Keyboard.isVisible(),
  );
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardOpen(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardOpen(false));
    return () => { show.remove(); hide.remove(); };
  }, []);
  const [user, setUser] = useState(null);
  const [ytAccount, setYtAccount] = useState(null);
  // Now playing: while a song plays outside the Player, the brand circle
  // shows its cover spinning and the name/artist replace "LomaTunes";
  // clicking returns to the Player (which reattaches to the playback).
  const [nowPlaying, setNowPlaying] = useState(() => ({
    track: getCurrentTrack(),
    isPlaying: getPlaybackStatus()?.isPlaying === true,
  }));
  const cachedCoverUrl = useCachedCover(nowPlaying.track);
  const spinValue = useRef(new Animated.Value(0)).current;

  useEffect(() => onPlaybackStatusChange((status) => {
    const track = getCurrentTrack();
    setNowPlaying((previous) => {
      const next = { track, isPlaying: status?.isPlaying === true };
      return previous.track === next.track && previous.isPlaying === next.isPlaying
        ? previous
        : next;
    });
  }), []);

  // The Player is a modal over this bar: while it is open the spinning
  // cover is invisible, but its JS-driver loop kept updating every frame
  // and competing with the karaoke fill (low-FPS lyrics in Davi's video).
  const playerOpen = state?.routes?.[state.index]?.name === 'Player';
  const spinFractionRef = useRef(0);
  useEffect(() => {
    if (playerOpen || !nowPlaying.isPlaying || !nowPlaying.track) return undefined;
    // Resume from the exact angle where the cover stopped (pause, track
    // change, Player opening over the bar): restarting the loop from 0
    // snapped the cover back and read as it leaving its own axis.
    spinValue.setValue(spinFractionRef.current);
    const animation = Animated.loop(
      Animated.timing(spinValue, {
        toValue: 1,
        duration: Math.max(1, 12000 * (1 - spinFractionRef.current)),
        easing: Easing.linear,
        // JS driver: native-driver animations can leave Fabric content
        // invisible on Windows (same reason as the modal slide).
        useNativeDriver: false,
      }),
    );
    animation.start(({ finished }) => {
      if (finished) spinFractionRef.current = 0;
    });
    return () => {
      animation.stop();
      spinValue.stopAnimation((value) => {
        spinFractionRef.current = ((value % 1) + 1) % 1;
      });
    };
  }, [playerOpen, nowPlaying.isPlaying, nowPlaying.track, spinValue]);

  const coverUri = sizedCoverUrl(cachedCoverUrl) || nowPlaying.track?.artworkUrl
    || nowPlaying.track?.thumbnail || null;
  const renderSpinningCover = (size) => (
    <SpinningCover
      track={nowPlaying.track}
      uri={coverUri}
      size={size}
      spinValue={spinValue}
    />
  );

  const openPlayer = () => {
    let navigator = navigation;
    while (navigator) {
      const routeNames = navigator.getState?.()?.routeNames || [];
      if (routeNames.includes('Player')) {
        navigator.navigate('Player', { reattachTrackUri: nowPlaying.track?.uri || null });
        return;
      }
      navigator = navigator.getParent?.();
    }
    navigation.navigate('Player', { reattachTrackUri: nowPlaying.track?.uri || null });
  };
  const headerHeight = isTVLayout ? 92 : MAIN_NAV_HEIGHT;

  useEffect(() => {
    let mounted = true;

    const refresh = () => {
      getCurrentUser()
        .then((currentUser) => {
          if (mounted) setUser(currentUser);
        })
        .catch(() => {});
    };

    refresh();
    const refreshYtAccount = () => {
      youtubeAuthStatus()
        .then((s) => { if (mounted) setYtAccount(s || null); })
        .catch(() => {});
    };
    refreshYtAccount();

    // The Profile tab avatar/icon must reflect login/logout even without the
    // bar being remounted (the tab navigator stays mounted).
    const unsubscribe = onAuthChange(() => refresh());
    const unsubscribeYt = onYouTubeAccountChange((account) => {
      if (!mounted) return;
      if (account && typeof account.signedIn === 'boolean') setYtAccount(account);
      else refreshYtAccount();
    });

    return () => {
      mounted = false;
      unsubscribe();
      unsubscribeYt();
    };
  }, []);

  if (bottomNav) {
    if (keyboardOpen) return null;
    return (
      <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
        <View style={[styles.bottomShell, { paddingBottom: insets.bottom }]}>
          {nowPlaying.track ? (
            <TouchableOpacity
              focusable={false}
              onPress={openPlayer}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={`Voltar ao player: ${nowPlaying.track.title || ''}`}
              style={styles.miniNowPlaying}
            >
              <View style={styles.miniLogo}>
                {renderSpinningCover(40)}
              </View>
              <View style={styles.nowPlayingInfo}>
                <Text style={styles.miniTitle} numberOfLines={1}>
                  {nowPlaying.track.title || 'Sem título'}
                </Text>
                <Text style={styles.nowPlayingArtist} numberOfLines={1}>
                  {nowPlaying.track.artist || nowPlaying.track.author || ''}
                </Text>
              </View>
            </TouchableOpacity>
          ) : null}
          <View style={styles.bottomTabs}>{renderTabs(true)}</View>
        </View>
      </View>
    );
  }

  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <View
        style={[
          styles.header,
          {
            height: headerHeight + insets.top,
            paddingTop: insets.top,
            paddingHorizontal: isTVLayout ? 34 : 12,
          },
        ]}
      >
        {nowPlaying.track ? (
          <Focusable
            id="tab-now-playing"
            group="default"
            order={-1}
            style={styles.brandFocusTarget}
            onPress={openPlayer}
          >
            <TouchableOpacity
              focusable={false}
              onPress={openPlayer}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel={`Voltar ao player: ${nowPlaying.track.title || ''}`}
              style={styles.brand}
            >
              <View style={[styles.logo, isTVLayout && styles.logoTV]}>
                {renderSpinningCover(isTVLayout ? 52 : 42)}
              </View>
              <View style={styles.nowPlayingInfo}>
                <Text
                  style={[styles.nowPlayingTitle, isTVLayout && styles.nowPlayingTitleTV]}
                  numberOfLines={1}
                >
                  {nowPlaying.track.title || 'Sem título'}
                </Text>
                <Text style={styles.nowPlayingArtist} numberOfLines={1}>
                  {nowPlaying.track.artist || nowPlaying.track.author || ''}
                </Text>
              </View>
            </TouchableOpacity>
          </Focusable>
        ) : (
          <View style={styles.brand}>
            <View style={[styles.logo, isTVLayout && styles.logoTV]}>
              <Text style={[styles.logoText, isTVLayout && styles.logoTextTV]}>♪</Text>
            </View>
            <Text style={[styles.brandName, isTVLayout && styles.brandNameTV]}>LomaTunes</Text>
          </View>
        )}

        <View style={styles.tabs}>{renderTabs(false)}</View>
      </View>
    </View>
  );

  // Connected YouTube account wins outright on the Profile tab too:
  // with no account photo/name yet, show a neutral initial, never the
  // LomaTunes (Firebase) login's photo or name initial.
  const ytConnected = ytAccount?.signedIn === true;
  const profilePhoto = ytConnected ? (ytAccount?.avatarUrl || '') : (user?.photoURL || '');
  const profileInitial = (ytConnected
    ? (ytAccount?.accountName || 'Conta do YouTube')
    : (user?.displayName || 'Usuário')).charAt(0).toUpperCase();

  function renderTabs(compact) {
    return state.routes.map((route, index) => {
            const isFocused = state.index === index;
            const onPress = () => {
              const event = navigation.emit({
                type: 'tabPress',
                target: route.key,
                canPreventDefault: true,
              });
              if (!isFocused && !event.defaultPrevented) navigation.navigate(route.name);
            };

            return (
              <Focusable
                key={route.key}
                id={`tab-${route.name}`}
                group="default"
                order={index}
                style={[styles.tabFocusTarget, compact && styles.bottomTabFocusTarget]}
                onPress={onPress}
              >
                <TouchableOpacity
                  focusable={false}
                  onPress={onPress}
                  activeOpacity={0.75}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: isFocused }}
                  style={[
                    styles.tab,
                    isTVLayout && styles.tabTV,
                    compact && styles.bottomTab,
                    isFocused && styles.tabActive,
                  ]}
                >
                  {route.name === 'Profile' && profilePhoto ? (
                    <Image source={{ uri: profilePhoto }} style={styles.profileImage} />
                  ) : (
                    <Text style={[styles.tabIcon, isTVLayout && styles.tabIconTV]}>
                      {route.name === 'Profile' ? profileInitial : icons[route.name]}
                    </Text>
                  )}
                  <Text style={[styles.tabLabel, isTVLayout && styles.tabLabelTV, isFocused && styles.tabLabelActive]}>
                    {labels[route.name] || route.name}
                  </Text>
                  {isFocused && <View style={styles.activeIndicator} />}
                </TouchableOpacity>
              </Focusable>
            );
    });
  }
}

const styles = StyleSheet.create({
  bottomShell: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 10,
    backgroundColor: '#171717',
    borderTopWidth: 1,
    borderTopColor: '#303030',
  },
  miniNowPlaying: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 54,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#282828',
    backgroundColor: '#1f1f1f',
  },
  miniLogo: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 10,
    overflow: 'hidden',
  },
  miniCover: {
    width: 40,
    height: 40,
    borderRadius: 20,
  },
  spinClip: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  spinCenter: {
    // Rotation pivot is the exact center of the circle: the cover
    // turns on its own axis and cannot drift out of the green ring.
    transformOrigin: '50% 50%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  spinImage: {
    position: 'absolute',
    left: 0,
    top: 0,
  },
  spinFallback: {
    backgroundColor: '#1DB954',
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniTitle: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '800',
  },
  bottomTabs: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 64,
    paddingHorizontal: 4,
  },
  bottomTabFocusTarget: {
    maxWidth: undefined,
    minWidth: 0,
  },
  bottomTab: {
    minHeight: 56,
    minWidth: 0,
    paddingHorizontal: 4,
  },
  header: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#171717',
    borderBottomWidth: 1,
    borderBottomColor: '#303030',
  },
  // The brand / now-playing group sits centered in the left half of
  // the bar (song name more towards the middle, Davi), tabs keep the
  // right half.
  brand: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    minWidth: 170,
    marginRight: 20,
  },
  brandFocusTarget: {
    flex: 1,
    flexShrink: 1,
  },
  // Exact circle geometry (size = logo, radius = half): a 100% box
  // with borderRadius 999 let the rotating cover's corners paint
  // outside the green circle on RNW Composition. An exact circular
  // image rotating around its center never leaves the circle.
  logoCover: {
    width: 42,
    height: 42,
    borderRadius: 21,
  },
  logoCoverTV: {
    width: 52,
    height: 52,
    borderRadius: 26,
  },
  nowPlayingInfo: {
    flexShrink: 1,
    minWidth: 0,
  },
  nowPlayingTitle: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '800',
  },
  nowPlayingTitleTV: {
    fontSize: 19,
  },
  nowPlayingArtist: {
    color: '#b3b3b3',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 1,
  },
  logo: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 10,
    overflow: 'hidden',
  },
  logoTV: {
    width: 52,
    height: 52,
    borderRadius: 26,
  },
  logoText: {
    color: '#fff',
    fontSize: 24,
  },
  logoTextTV: {
    fontSize: 30,
  },
  brandName: {
    color: '#fff',
    fontSize: 20,
    fontWeight: '800',
  },
  brandNameTV: {
    fontSize: 25,
  },
  tabs: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    height: '100%',
  },
  tabFocusTarget: {
    flex: 1,
    maxWidth: 190,
    minWidth: 74,
  },
  tab: {
    minHeight: 56,
    minWidth: 74,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  tabTV: {
    minHeight: 68,
    paddingHorizontal: 18,
  },
  tabActive: {
    backgroundColor: '#232323',
  },
  tabIcon: {
    color: '#b3b3b3',
    fontSize: 22,
    lineHeight: 24,
    fontWeight: '700',
  },
  tabIconTV: {
    fontSize: 28,
    lineHeight: 30,
  },
  profileImage: {
    width: 28,
    height: 28,
    borderRadius: 14,
  },
  tabLabel: {
    color: '#b3b3b3',
    fontSize: 12,
    fontWeight: '700',
    marginTop: 3,
  },
  tabLabelTV: {
    fontSize: 16,
    marginTop: 5,
  },
  tabLabelActive: {
    color: '#1DB954',
  },
  activeIndicator: {
    position: 'absolute',
    left: 18,
    right: 18,
    bottom: 1,
    height: 3,
    borderRadius: 2,
    backgroundColor: '#1DB954',
  },
});
