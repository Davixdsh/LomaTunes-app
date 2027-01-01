/**
 * App.js - LomaTunes Windows
 *
 * Same structure as LomaTunes-app-for-Android/App.js (the official
 * interface reference): dark theme, MainTabs with the
 * original TopTabBar over Home/Search/Library/Profile, and Player/Auth
 * presented as modals over Main. Every screen/component/hook/style is
 * imported directly from the Android src through Metro watchFolders —
 * a single source of truth, no physical copy and no second visual
 * identity. Windows-only pieces are the JS navigators (native-stack
 * needs react-native-screens, incompatible with RNW 0.85 New
 * Architecture/Win32), the keyboard/mouse shell that feeds the shared
 * FocusManager, and the adapters behind Metro contracts (expo-av,
 * YtDlpBridge, streamMetadata, player views/controls).
 *
 * BoxCompanion/KioskWifi are Android-native integrations: their
 * native modules do not exist on Windows, so — exactly like the
 * Android conditionals — those routes are not registered and the
 * Profile buttons for them stay hidden (ProfileActions checks
 * NativeModules). Their absence never blocks the other screens.
 */
import React, {createContext, useCallback, useContext, useEffect, useRef, useState} from 'react';
import {Animated} from 'react-native';
import {
  Dimensions,
  PixelRatio,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  DarkTheme,
  NavigationContainer,
  useFocusEffect,
  useNavigationContainerRef,
} from '@react-navigation/native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';

import {startupCacheCheck} from '../../LomaTunes-app-for-Android/src/services/cacheMaintenanceService';
import {refreshImportedPlaylists} from '../../LomaTunes-app-for-Android/src/services/playlistImport';
import {loadProfiles, onProfileChange} from '../../LomaTunes-app-for-Android/src/services/profileService';
import {notifyYouTubeAccountChanged} from '../../LomaTunes-app-for-Android/src/services/youtubeAccountService';
import {getNowPlayingTrack, onPlaybackStatusChange, stopAudio} from '../../LomaTunes-app-for-Android/src/services/mediaService';
import {logEvent, setDiagnosticsAppInfo} from '../../LomaTunes-app-for-Android/src/services/diagnosticsService';
import {hideMiniPlayer, clearPlayerSession} from '../../LomaTunes-app-for-Android/src/services/miniPlayerService';
import ProfilePickerScreen from '../../LomaTunes-app-for-Android/src/screens/ProfilePicker';
import {clearCacheAfterInstall, installerBaseVersion} from './services/updateCacheClear.cjs';
import {ackHotUpdateBoot, restartForHotUpdate} from './adapters/hotUpdate.windows';
import appIdentity from './appIdentity.json';
import {version as appVersion} from '../package.json';

setDiagnosticsAppInfo({
  version: appIdentity?.testing && appIdentity?.versionDisplay
    ? appIdentity.versionDisplay : appVersion,
  variant: appIdentity?.testing ? 'Testing' : 'principal',
  platform: 'Windows',
});

// Screens (shared Android implementation, imported directly)
import AuthScreen from '../../LomaTunes-app-for-Android/src/screens/AuthScreen';
import HomeScreen from '../../LomaTunes-app-for-Android/src/screens/Home';
import SearchScreen from '../../LomaTunes-app-for-Android/src/screens/Search';
import PlayerScreen from '../../LomaTunes-app-for-Android/src/screens/Player';
import LibraryScreen from '../../LomaTunes-app-for-Android/src/screens/Library';
import PlaylistDetailScreen from '../../LomaTunes-app-for-Android/src/screens/PlaylistDetail';
import ArtistScreen from '../../LomaTunes-app-for-Android/src/screens/Artist';
import ArtistSectionScreen from '../../LomaTunes-app-for-Android/src/screens/ArtistSection';
import ProfileScreen from '../../LomaTunes-app-for-Android/src/screens/Profile';
import DataManagementScreen from '../../LomaTunes-app-for-Android/src/screens/DataManagement';
import LogsScreen from '../../LomaTunes-app-for-Android/src/screens/Logs';

// Remote control / focus (shared) and the original top tab bar
import TopTabBar, {
  MAIN_NAV_HEIGHT,
} from '../../LomaTunes-app-for-Android/src/components/TopTabBar';
import NowPlayingBar, {
  NOW_PLAYING_BAR_HEIGHT,
} from '../../LomaTunes-app-for-Android/src/components/NowPlayingBar';
import FocusManager from '../../LomaTunes-app-for-Android/src/native/FocusManager';
import {getAdaptiveLayout} from '../../LomaTunes-app-for-Android/src/utils/adaptiveLayout';
import useMeasuredDimensions from '../../LomaTunes-app-for-Android/src/components/useMeasuredDimensions';

import {
  createWindowsStackNavigator,
  createWindowsTabNavigator,
} from './navigation/WindowsNavigators';
import {shouldShowNowPlayingBar} from './navigation/nowPlayingBarLayout.cjs';
import NativeLomaTunesHomeScroll from './specs/NativeLomaTunesHomeScroll';
import {getPythonStatus, youtubeAuthSetProfile} from './adapters/YtDlpBridge.windows';
import {
  isUpdatePromptOpen, onUpdatePromptOpenChange,
} from '../../LomaTunes-app-for-Android/src/services/updatePromptPolicy';
import {
  getPlayerSession,
  onMediaButton,
  setPlayerVolume,
  togglePlayerMute,
} from './adapters/expo-av.windows';
import PlayerVideoView from './adapters/PlayerVideoView.windows';

const RootLayoutContext = createContext(null);
const Tab = createWindowsTabNavigator();
const Stack = createWindowsStackNavigator();

// A render error inside the shared Player must never strand the user on
// a blank/gray screen: log it (startup.log via NativeLogger) and show the
// track + error with a way back. The player itself stays the Android one.
class PlayerErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = {error: null}; }
  static getDerivedStateFromError(error) { return {error}; }
  componentDidCatch(error, info) {
    console.log(`PlayerScreen render error: ${error?.message ?? error} ${info?.componentStack ?? ''}`);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <View style={styles.playerError}>
        <Text style={styles.playerErrorTitle}>{this.props.track?.title || 'LomaTunes'}</Text>
        <Text style={styles.playerErrorArtist}>{this.props.track?.artist || ''}</Text>
        <Text style={styles.playerErrorMessage}>{String(this.state.error?.message ?? this.state.error)}</Text>
        <Pressable onPress={this.props.onBack} accessibilityRole="button"
          accessibilityLabel="Voltar" style={styles.playerErrorButton}>
          <Text style={styles.playerErrorButtonText}>Voltar</Text>
        </Pressable>
      </View>
    );
  }
}

// Player route: shared Android PlayerScreen, with the Windows error
// boundary and opening evidence in startup.log. Rendering the cover,
// info and controls never depends on MediaPlayer having opened media.
function PlayerRoute({navigation, route}) {
  const track = route?.params?.track || route?.params?.queue?.[route?.params?.initialIndex || 0];
  useEffect(() => {
    console.log(`PlayerScreen opening track=${track?.title ?? ''} artist=${track?.artist ?? ''}`);
    // No remote-control focus on Windows (mouse + shortcuts only).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <PlayerErrorBoundary track={track} onBack={() => navigation.goBack()}>
      <PlayerScreen navigation={navigation} route={route} />
    </PlayerErrorBoundary>
  );
}

// Main Tab Navigator with a top bar (same structure as Android)
function MainTabs({navigation}) {
  const windowDimensions = useWindowDimensions();
  const measured = useMeasuredDimensions();
  const width = measured.width > 0 ? measured.width : windowDimensions.width;
  const height = measured.height > 0 ? measured.height : windowDimensions.height;
  const rootLayout = useContext(RootLayoutContext);
  const layout = rootLayout || getAdaptiveLayout(width, height, {platformOS: 'windows'});
  const bottomNav = layout.navPosition === 'bottom';
  const [hasTrack, setHasTrack] = useState(() => !!getNowPlayingTrack());
  const hasTrackRef = useRef(hasTrack);
  const syncHasTrack = useCallback(() => {
    const next = !!getNowPlayingTrack();
    if (next !== hasTrackRef.current) {
      hasTrackRef.current = next;
      setHasTrack(next);
    }
  }, []);
  useEffect(() => onPlaybackStatusChange(syncHasTrack), [syncHasTrack]);
  // Update pop-up is modal over Home; the tab bar is a scene
  // sibling, so it disables itself while the pop-up is open.
  const [promptOpen, setPromptOpen] = useState(isUpdatePromptOpen());
  useEffect(() => onUpdatePromptOpenChange(setPromptOpen), []);
  useFocusEffect(useCallback(() => {
    syncHasTrack();
  }, [syncHasTrack]));
  return (
    <View style={styles.root} onLayout={measured.onLayout}>
    <Tab.Navigator
      tabBar={props => (
        <View pointerEvents={promptOpen ? 'none' : 'box-none'}
          style={styles.tabBarGate}>
          <TopTabBar {...props} bottomNavOverride={bottomNav} />
        </View>
      )}
      // Phone-like: true in-flow column inside the tab navigator
      // (scene, now-playing accessory, tab strip wrapper). The
      // 0.4.29 negative-margin overlay slot painted grey with no
      // cover/title/artist over the opaque main scene; in flow
      // the bar cannot be covered and the tabs stay clickable
      // inside their ancestors. Wide: no accessory, no wrapper,
      // the global slot below navigation keeps the bar.
      bottomAccessory={bottomNav && hasTrack ? (
        <View style={styles.nowPlayingBarAccessory}
          pointerEvents={promptOpen ? 'none' : 'auto'}>
          <NowPlayingBar navigation={navigation} routeName="Main" />
        </View>
      ) : null}
      bottomBarHeight={bottomNav ? layout.navHeight : 0}
      screenOptions={{
        headerShown: false,
        // The default bottom-tabs slot becomes a transparent full-screen
        // layer; TopTabBar draws the menu at the top.
        tabBarStyle: styles.tabBarSlot,
      }}
      sceneContainerStyle={[
        styles.mainScene,
        // Phone-like has no top bar to reserve padding for; the
        // in-flow column below the scene reserves bar + tabs, so
        // the scene itself reserves nothing at the bottom.
        bottomNav ? {paddingTop: 0} : null,
      ]}>
      <Tab.Screen name="Home" component={HomeScreen} />
      <Tab.Screen name="Search" component={SearchScreen} />
      <Tab.Screen name="Library" component={LibraryScreen} />
      <Tab.Screen name="Profile" component={ProfileScreen} />
    </Tab.Navigator>
    </View>
  );
}

// Secondary stack scenes share the same in-flow now-playing bar
// below the navigation area; no scene reserves padding for an
// overlay that could cover list ends.
function BarredScene({component: Component, ...props}) {
  return (
    <View style={styles.root}>
      <Component {...props} />
    </View>
  );
}

// CI synthetic-clip harness (Testing only, F8): a local
// generated clip (moving colour video leg + tone audio leg
// under the app data dir ci-synthetic\) through the REAL
// modal scene + PlayerVideoView + native clip route, so CI
// can prove pixels, motion, click-wakes-HUD and measured
// A/V drift without YouTube antibot. No visible button.
function CiVideoHarness({navigation}) {
  const videoRef = useRef(null);
  const pendingRef = useRef(null);
  const generationRef = useRef(1);
  const [controlsVisible, setControlsVisible] = useState(true);
  const controlsVisibleRef = useRef(true);
  const hudOpacity = useRef(new Animated.Value(1)).current;
  const hideTimer = useRef(null);
  const statusHandlerRef = useRef(() => {});
  const ciStartedRef = useRef(false);
  statusHandlerRef.current = status => {
    if (!ciStartedRef.current && status?.isLoaded &&
        status?.firstFrameReady && status?.surfaceVisible) {
      ciStartedRef.current = true;
      videoRef.current?.playAsync?.().catch(() => {});
    }
    console.log(
      `ci-clip status route=${status?.clipRoute || ''} ` +
      `firstFrame=${status?.firstFrameReady === true} ` +
      `surface=${status?.surfaceVisible === true} ` +
      `frames=${status?.presentedFrames} ` +
      `driftMs=${status?.driftMs} pos=${status?.positionMillis} ` +
      `playing=${status?.isPlaying === true} ` +
      `audioUnavailable=${status?.audioUnavailable === true}`);
  };
  const armHide = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      controlsVisibleRef.current = false;
      setControlsVisible(false);
      console.log('ci-clip hud hidden');
    }, 3500);
  }, []);
  const showControls = useCallback(() => {
    controlsVisibleRef.current = true;
    setControlsVisible(true);
    console.log('ci-clip hud shown');
    armHide();
  }, [armHide]);
  useEffect(() => { armHide(); }, [armHide]);
  const {height} = useWindowDimensions();
  const source = {
    uri: 'loma-ci:clip-video.mp4',
    dashManifest: 'ci-synthetic',
    // Image leg goes through the REAL remote route (probe +
    // HttpRangeStream + CreateFromStream) against the CI
    // range server serving a fragmented MP4 shaped like a
    // DASH 137 leg. The local-file route masked the
    // E_NOINTERFACE open failure on Davi's machine.
    dashVideoUrl: 'http://127.0.0.1:18765/clip-frag.mp4',
    dashAudioUrl: 'loma-ci:clip-audio.m4a',
    dashVideoHeaders: {'User-Agent': 'LomaTunes-CI'},
    dashAudioHeaders: {},
    mediaType: 'video',
    ext: 'mp4',
    loadGeneration: 1,
    initialPositionMillis: 0,
    trackId: 'ci-synthetic',
    title: 'CI synthetic clip',
  };
  return (
    <View style={styles.root}>
      <PlayerVideoView
        videoSource={source}
        videoRef={videoRef}
        pendingVideoLoadRef={pendingRef}
        loadGenerationRef={generationRef}
        statusHandlerRef={statusHandlerRef}
        controlsVisible={controlsVisible}
        controlsVisibleRef={controlsVisibleRef}
        showControls={showControls}
        hudOpacity={hudOpacity}
        videoHudMaxHeight={Math.max(0, height - 52)}
        screenHeight={height}
        currentTrack={{title: 'CI HUD synthetic clip',
          artist: 'LomaTunes CI', artworkUrl: null}}
        playbackErrorPanel={null}
        upcomingQueue={[]}
        videoQueueList={null}
        readiness={null}
        progressBar={<View />}
        isPlaying
        togglePlayPause={() => console.log('ci-clip hud button')}
        next={() => console.log('ci-clip hud button')}
        previous={() => {}}
        handleMediaTypeChange={() => {}}
        showMediaToggle={false}
        mediaType="video"
        isLoading={false}
        touchVisibleControls={showControls}
        addToPlaylistControl={null}
        musicPreferencesControl={null}
        preferencesModal={null}
        playerSettingsMenu={null}
        showAddToPlaylist={false}
        closeAddToPlaylist={() => {}}
        autoLyrics={null}
        navigation={navigation}
      />
    </View>
  );
}

function AppNavigator() {
  const navigationRef = useNavigationContainerRef();
  const rootRef = useRef(null);
  const rootLayoutLogRef = useRef('');
  // Fullscreen geometry chain: native logs monitor/window/client
  // (px + DIP + DPI); this logs the RN root DIP size it actually
  // laid out at, deduped, so grey side bands can be attributed to
  // the window, the RN canvas, or the backdrop instead of guessed.
  const onRootLayout = useCallback(event => {
    const {width, height} = event?.nativeEvent?.layout || {};
    if (!width || !height) return;
    setRootSize(previous => (previous.width === width && previous.height === height ? previous : {width, height}));
    const line =
      `root layout dip=${Math.round(width)}x${Math.round(height)} ` +
      `scale=${PixelRatio.get()}`;
    if (line !== rootLayoutLogRef.current) {
      rootLayoutLogRef.current = line;
      console.log(line);
      // Same evidence in Diagnostico e Logs (startup.log alone
      // was not in the log Davi sends), with Dimensions window/
      // screen beside the measured root: root < window means the
      // RN canvas lagged the presenter (grey bands), window <
      // screen means the window itself is short of the monitor.
      const windowSize = Dimensions.get('window');
      const screenSize = Dimensions.get('screen');
      logEvent('UI', line, {
        detail: {
          rootWidth: Math.round(width),
          rootHeight: Math.round(height),
          windowWidth: Math.round(windowSize.width),
          windowHeight: Math.round(windowSize.height),
          screenWidth: Math.round(screenSize.width),
          screenHeight: Math.round(screenSize.height),
          scale: PixelRatio.get(),
        },
      });
    }
  }, []);
  const [currentRoute, setCurrentRoute] = useState(null);
  const [rootSize, setRootSize] = useState({width: 0, height: 0});
  const [hasTrack, setHasTrack] = useState(() => !!getNowPlayingTrack());
  const routeRef = useRef(null);

  // Boolean identity only: status samples can arrive every 50ms for
  // karaoke, but this state changes only when a track appears or is
  // explicitly stopped, so the shell does not re-render while playing.
  const hasTrackRef = useRef(hasTrack);
  const syncHasTrack = useCallback(() => {
    const next = !!getNowPlayingTrack();
    if (next !== hasTrackRef.current) {
      hasTrackRef.current = next;
      setHasTrack(next);
    }
  }, []);
  useEffect(
    () => onPlaybackStatusChange(syncHasTrack),
    [syncHasTrack],
  );

  const updateCurrentRoute = useCallback(() => {
    const name = navigationRef.getCurrentRoute()?.name || null;
    if (routeRef.current !== name) {
      console.log(`Navigation route: ${routeRef.current ?? 'none'} -> ${name ?? 'none'}`);
    }
    routeRef.current = name;
    setCurrentRoute(name);
    // Leaving the Player may not emit a playback status (paused
    // track, video failure, remembered identity): sync the bar's
    // presence once from the live identity on every route change.
    syncHasTrack();
  }, [navigationRef, syncHasTrack]);

  // Native wheel forwarding is armed only on the Home route;
  // every other screen keeps the default wheel behavior.
  useEffect(() => {
    NativeLomaTunesHomeScroll?.setHomeActive?.(currentRoute === 'Home')
      ?.catch?.(() => {});
  }, [currentRoute]);

  // The keyboard shell lives on the root View, so the root must hold
  // native focus for Escape/Backspace to reach it after a mouse click
  // opens the Player (the click can leave focus on the search field
  // underneath the modal). Focus only on route changes into Player;
  // text fields in Auth/Search keep focus when the user clicks them.
  useEffect(() => {
    if (currentRoute !== 'Player') return;
    const timer = setTimeout(() => rootRef.current?.focus?.(), 50);
    return () => clearTimeout(timer);
  }, [currentRoute]);

  // Windows keyboard shell: there is no Bluetooth remote module, so
  // physical keys feed the same shared FocusManager/player controls
  // the Android remote drives. Mouse works through the
  // shared TouchableOpacity/Focusable components unchanged; clicking
  // over the Player reveals hidden controls, moving the mouse does not.
  const handleKeyDown = useCallback(event => {
    const key = String(event?.nativeEvent?.key || '');
    const routeName = routeRef.current;
    const controls = global.__playerControls;
    const revealIfHidden = () => {
      if (routeName !== 'Player') return false;
      if (controls?.isControlsVisible && !controls.isControlsVisible()) {
        controls.revealControls?.();
        return true;
      }
      controls?.touchControls?.();
      return false;
    };
    const editingText = global.__lomaTextInputFocused === true;
    // CI fade proof (Testing only, no visible button): F9 reveals a
    // synthetic cover through the real LomaMix lead layers so frame
    // captures can prove the blend. Main builds ignore it entirely.
    if (key === 'F9' && appIdentity?.testing === true) {
      global.__lomamixStartProof?.();
      return;
    }
    // CI restart proof (Testing only): F10 exercises the real native
    // relaunch the updater performs by itself after applying.
    if (key === 'F10' && appIdentity?.testing === true) {
      restartForHotUpdate().catch(() => {});
      return;
    }
    // CI synthetic clip harness (Testing only): F8 opens the
    // modal harness screen; pixel/sync proof in check-ui.
    if (key === 'F8' && appIdentity?.testing === true) {
      navigationRef.navigate('CiVideoHarness');
      return;
    }
    // CI tab proof (Testing only): after the clip island
    // unmounts the runner UIA tree empties, so check-ui
    // reaches Library/Profile by key instead of tab click.
    if ((key === 'F6' || key === 'F7')
        && appIdentity?.testing === true) {
      navigationRef.navigate('Main', {
        screen: key === 'F6' ? 'Library' : 'Profile',
      });
      return;
    }
    const direction = {
      ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
    }[key];
    if (direction) {
      // No D-pad focus navigation on Windows; arrows only reveal the
      // player controls (seek/volume stay on the visible controls).
      // On Home, vertical arrows scroll the page instead.
      if (routeName === 'Home' && !editingText &&
          (key === 'ArrowUp' || key === 'ArrowDown')) {
        global.__lomaHomeScrollKey?.(key);
        return;
      }
      revealIfHidden();
      return;
    }
    if (routeName === 'Home' && !editingText &&
        ['PageUp', 'PageDown', 'Home', 'End'].includes(key)) {
      global.__lomaHomeScrollKey?.(key);
      return;
    }
    if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
      if (editingText) return; // Enter submits the field; Space types.
      if (routeName === 'Player' && !revealIfHidden()) controls?.togglePlayPause?.();
    } else if (key === 'Escape' || key === 'Backspace' || key === 'BrowserBack') {
      console.log(`Back key received: key=${key} route=${routeName ?? 'none'} editingText=${editingText}`);
      if (editingText && key === 'Backspace') return;
      if (FocusManager.requestBack?.()) return;
      if (routeName === 'Player' && controls?.requestBack?.()) return;
      if (navigationRef.canGoBack()) navigationRef.goBack();
    } else if (key === 'MediaPlayPause') {
      revealIfHidden();
      if (controls?.togglePlayPause) controls.togglePlayPause();
    } else if (key === 'MediaTrackNext') {
      revealIfHidden();
      controls?.next?.();
    } else if (key === 'MediaTrackPrevious') {
      revealIfHidden();
      controls?.previous?.();
    } else if (routeName === 'Player' && (key === '+' || key === '=' || key === 'AudioVolumeUp')) {
      setPlayerVolume(Math.min(1, getPlayerSession().volume + 0.1)).catch(() => {});
      revealIfHidden();
    } else if (routeName === 'Player' && (key === '-' || key === '_' || key === 'AudioVolumeDown')) {
      setPlayerVolume(Math.max(0, getPlayerSession().volume - 0.1)).catch(() => {});
      revealIfHidden();
    } else if (routeName === 'Player' && (key.toLowerCase() === 'm' || key === 'AudioVolumeMute')) {
      togglePlayerMute().catch(() => {});
      revealIfHidden();
    } else if (routeName === 'Player' && key.toLowerCase() === 'k') {
      revealIfHidden();
      controls?.togglePlayPause?.();
    } else if (routeName === 'Player' && key.toLowerCase() === 'n') {
      revealIfHidden();
      controls?.next?.();
    } else if (routeName === 'Player' && key.toLowerCase() === 'p') {
      revealIfHidden();
      controls?.previous?.();
    } else if (routeName === 'Player' && !editingText
        && key.toLowerCase() === 'v') {
      // Flip audio<->videoclipe at any moment: the exit from
      // clip mode must not depend on the HUD appearing
      // (Davi 0.4.145: clip showed, click never woke the UI,
      // no way out until the track ended). Esc closes the
      // Player, N is next, V flips back to studio audio.
      revealIfHidden();
      controls?.flipMediaType?.();
    }
  }, [navigationRef]);

  // Moving the mouse over the Player must NOT reveal the controls (that
  // hid the lyrics while Davi was only moving the pointer). Only a real
  // click brings the controls back.
  const handlePointerDown = useCallback(() => {
    if (routeRef.current !== 'Player') return;
    const controls = global.__playerControls;
    if (controls?.isControlsVisible && !controls.isControlsVisible()) {
      controls.revealControls?.();
    } else {
      // Clicking buttons / exploring with controls up is interaction:
      // restart the idle timer so lyrics do not return mid-exploration.
      controls?.touchControls?.();
    }
  }, []);

  const rootLayout = getAdaptiveLayout(rootSize.width, rootSize.height, {platformOS: 'windows'});
  const phoneLike = rootLayout.navPosition === 'bottom';
  const showBar = shouldShowNowPlayingBar(currentRoute, hasTrack);
  const isMainRoute = ['Main', 'Home', 'Search', 'Library', 'Profile']
    .includes(currentRoute);

  return (
    <View
      ref={rootRef}
      style={styles.root}
      onLayout={onRootLayout}
      focusable
      onKeyDown={handleKeyDown}
      keyDownEvents={[
        {code: 'ArrowUp'}, {code: 'ArrowDown'}, {code: 'ArrowLeft'},
        {code: 'ArrowRight'}, {code: 'Enter'}, {code: 'Space'},
        {code: 'Escape'}, {code: 'Backspace'},
        {code: 'MediaPlayPause'}, {code: 'MediaTrackNext'},
        {code: 'MediaTrackPrevious'}, {code: 'BrowserBack'},
        {code: 'KeyK'}, {code: 'KeyN'}, {code: 'KeyP'}, {code: 'KeyM'},
        {code: 'KeyV'},
        {code: 'PageUp'}, {code: 'PageDown'}, {code: 'Home'}, {code: 'End'},
        {code: 'Equal'}, {code: 'Minus'}, {code: 'F6'}, {code: 'F7'}, {code: 'F8'}, {code: 'F9'}, {code: 'F10'},
      ]}
      onPointerDown={handlePointerDown}>
      <RootLayoutContext.Provider value={rootSize.width ? rootLayout : null}>
      <NavigationContainer
        ref={navigationRef}
        theme={darkTheme}
        onReady={updateCurrentRoute}
        onStateChange={updateCurrentRoute}>
        <StatusBar barStyle="light-content" backgroundColor="#121212" />

        <View style={styles.navigationArea}>
          <Stack.Navigator screenOptions={{headerShown: false}}>
            <Stack.Screen name="Main" component={MainTabs} />
            <Stack.Screen
              name="ProfilePicker"
              component={ProfilePickerScreen}
            />
            <Stack.Screen name="DataManagement">
              {props => <BarredScene component={DataManagementScreen} {...props} />}
            </Stack.Screen>
            <Stack.Screen name="Logs">
              {props => <BarredScene component={LogsScreen} {...props} />}
            </Stack.Screen>
            <Stack.Screen name="PlaylistDetail">
              {props => <BarredScene component={PlaylistDetailScreen} {...props} />}
            </Stack.Screen>
            <Stack.Screen name="Artist">
              {props => <BarredScene component={ArtistScreen} {...props} />}
            </Stack.Screen>
            <Stack.Screen name="ArtistSection">
              {props => <BarredScene component={ArtistSectionScreen} {...props} />}
            </Stack.Screen>
            <Stack.Screen
              name="Player"
              component={PlayerRoute}
              options={{
                presentation: 'modal',
                animation: 'slide_from_bottom',
              }}
            />
            <Stack.Screen
              name="CiVideoHarness"
              component={CiVideoHarness}
              options={{
                presentation: 'modal',
                animation: 'slide_from_bottom',
              }}
            />
            <Stack.Screen
              name="Auth"
              component={AuthScreen}
              options={{
                presentation: 'modal',
                animation: 'slide_from_bottom',
              }}
            />
          </Stack.Navigator>
        </View>

        {/* Bottom now-playing bar in flow below navigation, not an
            absolute overlay over it. Wide main and every secondary
            route keep this global slot. Phone-like main is the
            exception: its bar is the in-flow accessory inside the
            tab navigator (scene, bar, tabs), so this slot must
            not also render there -- the 0.4.29 negative-margin
            overlap painted grey over the opaque main scene. */}
        {showBar && !(phoneLike && isMainRoute) ? (
          <View style={styles.nowPlayingBarSlot}>
            <NowPlayingBar navigation={navigationRef} routeName={currentRoute} />
          </View>
        ) : null}
        {/* Update pop-up over Home only, last inside the
            NavigationContainer like the Android frame. Mounted
            after/outside it (0.4.106Testing) the overlay took
            every touch but painted under the navigation surface:
            Davi 2026-12-30 got an invisible modal blocking the
            whole screen and random clicks hit Atualizar agora. */}
      </NavigationContainer>
      </RootLayoutContext.Provider>
    </View>
  );
}

export default function App() {
  // Hot update boot ack (Testing only): JS mounted successfully, so an
  // applied update is good and must not auto-roll back next launch.
  useEffect(() => { ackHotUpdateBoot(); }, []);
  // The app is not blocked behind a login screen: Home is the first
  // page shown, on local data; Google login is optional in Profile.
  const [updateCacheReady, setUpdateCacheReady] = useState(false);
  // Local profiles: with two or more, "Quem está ouvindo?" comes
  // before the main menu; with one, Home opens directly. Switching
  // remounts the navigator so screens reload that profile's data and
  // the Python side swaps to its own Google session file.
  const [profileGate, setProfileGate] = useState({ready: false, chosen: false, activeId: null});
  useEffect(() => {
    let alive = true;
    let knownActiveId = null;
    loadProfiles().then(async snapshot => {
      knownActiveId = snapshot.activeId;
      await youtubeAuthSetProfile(snapshot.activeId).catch(() => {});
      if (alive) {
        setProfileGate({
          ready: true,
          chosen: snapshot.profiles.length < 2,
          activeId: snapshot.activeId,
        });
      }
    }).catch(() => {
      if (alive) setProfileGate({ready: true, chosen: true, activeId: null});
    });
    const off = onProfileChange(async snapshot => {
      // Profile switch stops/clears previous playback + miniplayer
      // (Davi OK in 0.4.5; with miniplayer persistence this must be
      // explicit on Windows too, not an unmount side effect).
      // Rename/delete-other keep activeId and never interrupt.
      if (knownActiveId && snapshot.activeId !== knownActiveId) {
        clearPlayerSession();
        await stopAudio().catch(() => {});
        await hideMiniPlayer().catch(() => {});
      }
      knownActiveId = snapshot.activeId;
      // Swap the Python Google session BEFORE remounting: remounting
      // first let Home/Profile read the previous profile's account
      // (recommendations, name, photo) under the new profile.
      await youtubeAuthSetProfile(snapshot.activeId).catch(() => {});
      notifyYouTubeAccountChanged({signedIn: false});
      setProfileGate(gate => ({...gate, activeId: snapshot.activeId}));
    });
    return () => { alive = false; off(); };
  }, []);

  // A newly installed version clears disposable cache before any screen
  // can read it. This is an allowlist (lyrics/identification/media
  // registry); playlists, favorites, history, account, settings,
  // downloads and user-approved lyrics in AsyncStorage are preserved.
  // If clearing fails, open normally and retry on the next launch.
  useEffect(() => {
    let cancelled = false;
    clearCacheAfterInstall(AsyncStorage,
      installerBaseVersion(appIdentity, appVersion))
      .then(result => {
        console.log(
          `Update cache clear: version=${result.version} ` +
          `cleared=${result.cleared} removedKeys=${result.removedKeys}`,
        );
      })
      .catch(error => {
        console.log(`Update cache clear failed: ${error?.message ?? error}`);
      })
      .finally(() => {
        if (!cancelled) setUpdateCacheReady(true);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!updateCacheReady) return undefined;
    // Native logger -> startup.log: proves the real interface mounted.
    console.log('LomaTunes interface mounted');
    // Embedded CPython detailed status (module/Python/deps/search are
    // separate states). Evidence in startup.log; the shared Search
    // screen itself uses the local Python with explicit remote
    // fallback inside searchService, never masking a local failure.
    getPythonStatus()
      .then(s => console.log(`Python status: ${JSON.stringify(s)}`))
      .catch(e => console.log(`Python status: {"success":false,"stage":"status-call","error":${JSON.stringify(String(e?.message ?? e))}}`));
    // SMTC next/previous go to the same shared queue controls Android's
    // remote provider drives. The adapter de-duplicates repeats.
    const off = onMediaButton(button => {
      const controls = global.__playerControls;
      if (button === 'next') controls?.next?.();
      else if (button === 'previous') controls?.previous?.();
    });
    return off;
  }, [updateCacheReady]);

  // Quick cache check when opening the app: removes in the background
  // media files unused for more than 3 days. It never blocks opening or
  // delays the start of playback.
  useEffect(() => {
    if (!updateCacheReady) return undefined;
    const timer = setTimeout(() => {
      startupCacheCheck().catch(() => {});
    }, 15000);
    return () => clearTimeout(timer);
  }, [updateCacheReady]);

  // Every app open, imported playlists check their source for news in
  // the background and merge what changed (nothing local is deleted).
  useEffect(() => {
    if (!updateCacheReady || !profileGate.chosen) return undefined;
    const timer = setTimeout(() => {
      refreshImportedPlaylists().catch(() => {});
    }, 3000);
    return () => clearTimeout(timer);
  }, [updateCacheReady, profileGate.chosen, profileGate.activeId]);

  if (!updateCacheReady || !profileGate.ready) {
    return <View style={styles.root} />;
  }

  if (!profileGate.chosen) {
    return (
      <SafeAreaProvider>
        <ProfilePickerScreen
          onChoose={() => setProfileGate(gate => ({...gate, chosen: true}))}
        />
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <AppNavigator key={profileGate.activeId || 'principal'} />
    </SafeAreaProvider>
  );
}

// Dark theme for React Navigation (same colors as Android; the
// DarkTheme base provides the extra fields v7 expects, e.g. fonts).
const darkTheme = {
  ...DarkTheme,
  dark: true,
  colors: {
    ...DarkTheme.colors,
    primary: '#1DB954',
    background: '#121212',
    card: '#282828',
    text: '#ffffff',
    border: '#3d3d3d',
    notification: '#1DB954',
  },
};

const styles = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#121212'},
  // No background: ancestor of the Player modal/island; the
  // root View paints #121212 (grey-clip composition audit).
  navigationArea: {flex: 1},
  nowPlayingBarSlot: {
    height: NOW_PLAYING_BAR_HEIGHT,
    backgroundColor: '#1f1f1f',
  },
  // Phone-like main accessory inside the tab navigator column:
  // exactly the bar height, in flow between scene and tabs.
  // No negative margins anywhere: every layer stays inside its
  // ancestors' bounds, where Fabric paints and hit-tests it.
  nowPlayingBarAccessory: {
    height: NOW_PLAYING_BAR_HEIGHT,
    backgroundColor: '#1f1f1f',
  },
  tabBarGate: {position: 'absolute', top: 0, left: 0, right: 0, bottom: 0},
  tabBarSlot: {
    position: 'absolute',
    height: 0,
    backgroundColor: 'transparent',
    borderTopWidth: 0,
    elevation: 0,
  },
  mainScene: {
    paddingTop: MAIN_NAV_HEIGHT + 8,
    backgroundColor: '#121212',
  },
  playerError: {flex: 1, backgroundColor: '#121212', padding: 28, gap: 12, alignItems: 'flex-start'},
  playerErrorTitle: {color: '#fff', fontSize: 28, fontWeight: '700'},
  playerErrorArtist: {color: '#aaa', fontSize: 16},
  playerErrorMessage: {color: '#ffb4a2', fontSize: 14},
  playerErrorButton: {
    minHeight: 48, justifyContent: 'center', paddingHorizontal: 22,
    borderRadius: 10, backgroundColor: '#fff',
  },
  playerErrorButtonText: {color: '#111', fontWeight: '700'},
});
