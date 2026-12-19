import React, { useEffect, useState } from 'react';
import {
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
import useMeasuredDimensions from './useMeasuredDimensions';
import { getAdaptiveLayout } from '../utils/adaptiveLayout';
import { getCurrentUser, onAuthChange } from '../services/userService';
import {
  getCurrentTrack,
  onPlaybackStatusChange,
} from '../services/mediaService';
import useCachedCover from './useCachedCover';
import { sizedCoverUrl } from '../services/coverCacheService';
import { buildArtworkCandidates } from '../utils/artworkUrl';

import { onYouTubeAccountChange, getYouTubeAccountStatus } from '../services/youtubeAccountService';
import { getProfilesSnapshot, onProfileChange } from '../services/profileService';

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
 * The now-playing cover outside the Player: an exact circle (size =
 * diameter, radius = half) clipped by an identical circular wrapper,
 * shown still -- Davi discarded the cover-rotation animation outside
 * the Player (2026-12-18). It never disappears: artwork candidates
 * fall back one by one (upgraded YouTube rendition, original, YouTube
 * thumbnails for the video id) and the final fallback is the music
 * note on the green circle, not an empty transparent image.
 */
function NowPlayingCover({ track, uri, size }) {
  const videoId = track?.videoId || track?.id || '';
  const candidates = buildArtworkCandidates(uri, videoId, [], false);
  const candidateKey = candidates.join('|');
  const [candidateIndex, setCandidateIndex] = useState(0);
  useEffect(() => { setCandidateIndex(0); }, [candidateKey]);
  const currentUri = candidates[candidateIndex] || null;
  const circle = { width: size, height: size, borderRadius: size / 2 };
  return (
    <View style={[circle, styles.coverClip]}>
      {currentUri ? (
        <Image
          source={{ uri: currentUri }}
          resizeMode="cover"
          onError={() => setCandidateIndex((index) => index + 1)}
          style={[circle, styles.coverImage]}
        />
      ) : (
        <View style={[circle, styles.coverFallback]}>
          <Text style={styles.logoText}>♪</Text>
        </View>
      )}
    </View>
  );
}

export default function TopTabBar({ state, navigation }) {
  const insets = useSafeAreaInsets();
  const windowDimensions = useWindowDimensions();
  // Measured root, not useWindowDimensions alone: on RNW the latter
  // kept reporting the maximized size while the window narrowed, so
  // the narrow icon-only bar never triggered. Window size is only
  // the first-frame fallback.
  const measured = useMeasuredDimensions();
  const width = measured.width > 0 ? measured.width : windowDimensions.width;
  const height = measured.height > 0 ? measured.height : windowDimensions.height;
  const layout = getAdaptiveLayout(width, height, {
    isTV: Platform.isTV === true,
    platformOS: Platform.OS,
  });
  const isTVLayout = Platform.isTV === true || width >= 800;
  const bottomNav = layout.navPosition === 'bottom';
  // Narrow top bar (Windows window shrunk, small TV surface): the
  // brand block and four flex:1 tabs used to squeeze each label into
  // "Ho.../Pes.../Bib.../Pe...". Below 900 the tabs size to their
  // full label instead of sharing the leftover half. Davi (0.4.5
  // retest): on the narrow top bar the names disappear entirely and
  // only icons remain -- the whole narrow range, not only below 440
  // (the full name stays as the accessibility label). The Android
  // phone bottom bar already spans the full width with no brand
  // competing, so its labels only drop on very small widths.
  const narrowTop = !bottomNav && width < 900;
  const iconOnlyTabs = bottomNav ? width < 300 : narrowTop;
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
  const [profileSnapshot, setProfileSnapshot] = useState(() => getProfilesSnapshot());
  // Now playing: while a song is loaded outside the Player, the brand
  // circle shows its cover still and the name/artist replace
  // "LomaTunes"; clicking returns to the Player (which reattaches to
  // the playback without restarting it).
  const [nowPlayingTrack, setNowPlayingTrack] = useState(() => getCurrentTrack());
  const cachedCoverUrl = useCachedCover(nowPlayingTrack);

  useEffect(() => onPlaybackStatusChange(() => {
    const track = getCurrentTrack();
    setNowPlayingTrack((previous) => (previous === track ? previous : track));
  }), []);

  const coverUri = sizedCoverUrl(cachedCoverUrl) || nowPlayingTrack?.artworkUrl
    || nowPlayingTrack?.thumbnail || null;
  const renderNowPlayingCover = (size) => (
    <NowPlayingCover track={nowPlayingTrack} uri={coverUri} size={size} />
  );

  const openPlayer = () => {
    let navigator = navigation;
    while (navigator) {
      const routeNames = navigator.getState?.()?.routeNames || [];
      if (routeNames.includes('Player')) {
        navigator.navigate('Player', { reattachTrackUri: nowPlayingTrack?.uri || null });
        return;
      }
      navigator = navigator.getParent?.();
    }
    navigation.navigate('Player', { reattachTrackUri: nowPlayingTrack?.uri || null });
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
    setProfileSnapshot(getProfilesSnapshot());
    const refreshYtAccount = () => {
      getYouTubeAccountStatus()
        .then((s) => { if (mounted) setYtAccount(s || null); })
        .catch(() => {});
    };
    refreshYtAccount();

    // The Profile tab avatar/icon must reflect login/logout even without the
    // bar being remounted (the tab navigator stays mounted).
    const unsubscribe = onAuthChange(() => refresh());
    const unsubscribeProfile = onProfileChange((snapshot) => {
      if (mounted) setProfileSnapshot(snapshot);
    });
    const unsubscribeYt = onYouTubeAccountChange((account) => {
      if (!mounted) return;
      if (account && typeof account.signedIn === 'boolean') setYtAccount(account);
      else refreshYtAccount();
    });

    return () => {
      mounted = false;
      unsubscribe();
      unsubscribeProfile();
      unsubscribeYt();
    };
  }, []);

  // Connected YouTube account wins outright on the Profile tab too:
  // with no account photo/name yet, show a neutral initial, never the
  // LomaTunes (Firebase) login's photo or name initial. These must be
  // computed before the returns below: renderTabs runs during them.
  const ytConnected = ytAccount?.signedIn === true;
  const profilePhoto = ytConnected ? (ytAccount?.avatarUrl || '') : (user?.photoURL || '');
  const profileInitial = (ytConnected
    ? (ytAccount?.accountName || 'Conta do YouTube')
    : (user?.displayName || 'Usuário')).charAt(0).toUpperCase();
  // Narrow top bar: the Profile tab shows the person's name instead of
  // "Perfil". A manually edited profile name wins, then the connected
  // YouTube account name (the profile snapshot of it while the account
  // status is still loading), then the local profile name.
  const activeProfile = profileSnapshot?.active || {};
  const manualProfileName = activeProfile.nameEdited
    ? String(activeProfile.localName || activeProfile.name || '').trim() : '';
  const youtubeAccountName = ytConnected
    ? String(ytAccount?.accountName || activeProfile.accountName || activeProfile.webName || '').trim()
    : (!ytAccount ? String(activeProfile.accountName || activeProfile.webName || '').trim() : '');
  const profilePersonName = manualProfileName || youtubeAccountName
    || String(activeProfile.name || activeProfile.localName || '').trim() || 'Perfil';
  // Narrow bar photo is the YouTube account's; with no connection the
  // tab falls back to the music note on the green circle.
  const narrowProfilePhoto = ytConnected
    ? (ytAccount?.avatarUrl || activeProfile.avatarUrl || activeProfile.webAvatar || '') : '';

  if (bottomNav) {
    if (keyboardOpen) return null;
    return (
      <View pointerEvents="box-none" style={StyleSheet.absoluteFill} onLayout={measured.onLayout}>
        <View style={[styles.bottomShell, { paddingBottom: insets.bottom }]}>
          {nowPlayingTrack ? (
            <TouchableOpacity
              focusable={false}
              onPress={openPlayer}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={`Voltar ao player: ${nowPlayingTrack.title || ''}`}
              style={styles.miniNowPlaying}
            >
              <View style={styles.miniLogo}>
                {renderNowPlayingCover(40)}
              </View>
              <View style={styles.nowPlayingInfo}>
                <Text style={styles.miniTitle} numberOfLines={1}>
                  {nowPlayingTrack.title || 'Sem título'}
                </Text>
                <Text style={styles.nowPlayingArtist} numberOfLines={1}>
                  {nowPlayingTrack.artist || nowPlayingTrack.author || ''}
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
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill} onLayout={measured.onLayout}>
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
        {nowPlayingTrack ? (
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
              accessibilityLabel={`Voltar ao player: ${nowPlayingTrack.title || ''}`}
              style={[styles.brand, narrowTop && styles.brandNarrow]}
            >
              <View style={[styles.logo, isTVLayout && styles.logoTV]}>
                {renderNowPlayingCover(isTVLayout ? 52 : 42)}
              </View>
              <View style={styles.nowPlayingInfo}>
                <Text
                  style={[styles.nowPlayingTitle, isTVLayout && styles.nowPlayingTitleTV]}
                  numberOfLines={1}
                >
                  {nowPlayingTrack.title || 'Sem título'}
                </Text>
                <Text style={styles.nowPlayingArtist} numberOfLines={1}>
                  {nowPlayingTrack.artist || nowPlayingTrack.author || ''}
                </Text>
              </View>
            </TouchableOpacity>
          </Focusable>
        ) : (
          <View style={[styles.brand, narrowTop && styles.brandNarrow]}>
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

  function renderTabs(compact) {
    return state.routes.map((route, index) => {
            const isFocused = state.index === index;
            // Only the narrow top bar renames the Profile tab to the
            // person; the wide bar keeps photo + "Perfil" and the
            // Android bottom bar is untouched (narrowTop is false
            // there).
            const narrowProfile = route.name === 'Profile' && narrowTop;
            const showLabel = !iconOnlyTabs || narrowProfile;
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
                style={[styles.tabFocusTarget, compact && styles.bottomTabFocusTarget, narrowTop && styles.tabFocusTargetNarrow]}
                onPress={onPress}
              >
                <TouchableOpacity
                  focusable={false}
                  onPress={onPress}
                  activeOpacity={0.75}
                  accessibilityRole="tab"
                  accessibilityLabel={narrowProfile
                    ? `Perfil: ${profilePersonName}`
                    : (labels[route.name] || route.name)}
                  accessibilityState={{ selected: isFocused }}
                  style={[
                    styles.tab,
                    isTVLayout && styles.tabTV,
                    narrowTop && styles.tabNarrow,
                    compact && styles.bottomTab,
                    isFocused && styles.tabActive,
                  ]}
                >
                  {narrowProfile ? (
                    narrowProfilePhoto ? (
                      <Image source={{ uri: narrowProfilePhoto }} style={styles.profileImage} />
                    ) : (
                      <View style={styles.profileNoteCircle}>
                        <Text style={styles.profileNoteText}>
                          {ytConnected ? profileInitial : '♪'}
                        </Text>
                      </View>
                    )
                  ) : route.name === 'Profile' && profilePhoto ? (
                    <Image source={{ uri: profilePhoto }} style={styles.profileImage} />
                  ) : (
                    <Text style={[styles.tabIcon, isTVLayout && styles.tabIconTV]}>
                      {route.name === 'Profile' ? profileInitial : icons[route.name]}
                    </Text>
                  )}
                  {showLabel && (
                    <Text
                      numberOfLines={1}
                      style={[styles.tabLabel, isTVLayout && styles.tabLabelTV, narrowTop && width < 800 && styles.tabLabelNarrow, narrowProfile && styles.profileNameLabel, isFocused && styles.tabLabelActive]}
                    >
                      {narrowProfile ? profilePersonName : (labels[route.name] || route.name)}
                    </Text>
                  )}
                  {isFocused && <View style={[styles.activeIndicator, iconOnlyTabs && !narrowProfile && styles.activeIndicatorIconOnly]} />}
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
  coverClip: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  coverImage: {
    position: 'absolute',
    left: 0,
    top: 0,
  },
  coverFallback: {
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
  brandNarrow: {
    minWidth: 0,
    marginRight: 8,
  },
  brandFocusTarget: {
    flex: 1,
    flexShrink: 1,
  },
  // Exact circle geometry (size = logo, radius = half): a 100% box
  // with borderRadius 999 let the cover's corners paint outside the
  // green circle on RNW Composition.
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
  tabFocusTargetNarrow: {
    flex: 0,
    flexShrink: 0,
    minWidth: 0,
    maxWidth: undefined,
  },
  tabNarrow: {
    minWidth: 0,
    paddingHorizontal: 7,
  },
  tabLabelNarrow: {
    fontSize: 12,
    marginTop: 3,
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
  // Narrow bar, no YouTube connection: music note on the green circle,
  // same geometry as the account photo it replaces.
  profileNoteCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
  },
  profileNoteText: {
    color: '#fff',
    fontSize: 16,
    lineHeight: 18,
    fontWeight: '700',
  },
  profileNameLabel: {
    maxWidth: 110,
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
  activeIndicatorIconOnly: {
    left: 8,
    right: 8,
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
