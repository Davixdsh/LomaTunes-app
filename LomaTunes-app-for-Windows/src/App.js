/**
 * App.js - LomaTunes Windows
 *
 * Same structure as LomaTunes-app-for-Android/App.js (the official
 * interface reference): Firebase init, dark theme, MainTabs with the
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
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  DarkTheme,
  NavigationContainer,
  useNavigationContainerRef,
} from '@react-navigation/native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';

import {initializeFirebase} from '../../LomaTunes-app-for-Android/src/config/firebase';
import {startupCacheCheck} from '../../LomaTunes-app-for-Android/src/services/cacheMaintenanceService';
import {clearCacheAfterInstall} from './services/updateCacheClear.cjs';
import {version as appVersion} from '../package.json';

// Screens (shared Android implementation, imported directly)
import AuthScreen from '../../LomaTunes-app-for-Android/src/screens/AuthScreen';
import HomeScreen from '../../LomaTunes-app-for-Android/src/screens/Home';
import SearchScreen from '../../LomaTunes-app-for-Android/src/screens/Search';
import PlayerScreen from '../../LomaTunes-app-for-Android/src/screens/Player';
import LibraryScreen from '../../LomaTunes-app-for-Android/src/screens/Library';
import ProfileScreen from '../../LomaTunes-app-for-Android/src/screens/Profile';

// Remote control / focus (shared) and the original top tab bar
import RemoteControlProvider from '../../LomaTunes-app-for-Android/src/components/RemoteControlProvider';
import TopTabBar, {
  MAIN_NAV_HEIGHT,
} from '../../LomaTunes-app-for-Android/src/components/TopTabBar';
import FocusManager from '../../LomaTunes-app-for-Android/src/native/FocusManager';

import {
  createWindowsStackNavigator,
  createWindowsTabNavigator,
} from './navigation/WindowsNavigators';
import {getPythonStatus} from './adapters/YtDlpBridge.windows';
import {
  getPlayerSession,
  onMediaButton,
  setPlayerVolume,
  togglePlayerMute,
} from './adapters/expo-av.windows';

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
    // Android activates the exclusive 'player' focus group through
    // RemoteControlProvider by route name; keep the initial focus on
    // play/pause once the shared controls register.
    const timer = setTimeout(() => FocusManager.focus('player-play-pause'), 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <PlayerErrorBoundary track={track} onBack={() => navigation.goBack()}>
      <PlayerScreen navigation={navigation} route={route} />
    </PlayerErrorBoundary>
  );
}

// Main Tab Navigator with a top bar (same structure as Android)
function MainTabs() {
  return (
    <Tab.Navigator
      tabBar={props => <TopTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        // The default bottom-tabs slot becomes a transparent full-screen
        // layer; TopTabBar draws the menu at the top.
        tabBarStyle: styles.tabBarSlot,
      }}
      sceneContainerStyle={styles.mainScene}>
      <Tab.Screen name="Home" component={HomeScreen} />
      <Tab.Screen name="Search" component={SearchScreen} />
      <Tab.Screen name="Library" component={LibraryScreen} />
      <Tab.Screen name="Profile" component={ProfileScreen} />
    </Tab.Navigator>
  );
}

// Focusable ids that wrap a TextInput in the shared screens. While one
// of them holds the shared focus, Space/Left/Right belong to text
// editing (caret/space), not to focus navigation; Up/Down still move
// between fields/results like the Android D-pad flow.
const TEXT_INPUT_FOCUS_IDS = new Set([
  'search-input',
  'auth-name',
  'auth-email',
  'auth-password',
  'auth-confirm-password',
  'library-playlist-input',
  'approvals-query',
  'lyrics-picker-query',
]);

function AppNavigator() {
  const navigationRef = useNavigationContainerRef();
  const rootRef = useRef(null);
  const [currentRoute, setCurrentRoute] = useState(null);
  const routeRef = useRef(null);

  const updateCurrentRoute = useCallback(() => {
    const name = navigationRef.getCurrentRoute()?.name || null;
    if (routeRef.current !== name) {
      console.log(`Navigation route: ${routeRef.current ?? 'none'} -> ${name ?? 'none'}`);
    }
    routeRef.current = name;
    setCurrentRoute(name);
  }, [navigationRef]);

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
  // the Android RemoteControlProvider drives. Mouse works through the
  // shared TouchableOpacity/Focusable components unchanged; moving it
  // over the Player reveals hidden controls like a remote press.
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
    const editingText = TEXT_INPUT_FOCUS_IDS.has(FocusManager.getFocusedId());
    const direction = {
      ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
    }[key];
    if (direction) {
      if (editingText && (direction === 'LEFT' || direction === 'RIGHT')) return;
      if (!revealIfHidden()) FocusManager.moveFocus(direction);
      return;
    }
    if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
      if (editingText) return; // Enter submits the field; Space types.
      if (!revealIfHidden()) FocusManager.selectFocused();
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
    }
  }, [navigationRef]);

  const handlePointerMove = useCallback(() => {
    if (routeRef.current !== 'Player') return;
    const controls = global.__playerControls;
    if (controls?.isControlsVisible && !controls.isControlsVisible()) {
      controls.revealControls?.();
    }
  }, []);

  return (
    <View
      ref={rootRef}
      style={styles.root}
      focusable
      onKeyDown={handleKeyDown}
      keyDownEvents={[
        {code: 'ArrowUp'}, {code: 'ArrowDown'}, {code: 'ArrowLeft'},
        {code: 'ArrowRight'}, {code: 'Enter'}, {code: 'Space'},
        {code: 'Escape'}, {code: 'Backspace'},
        {code: 'MediaPlayPause'}, {code: 'MediaTrackNext'},
        {code: 'MediaTrackPrevious'}, {code: 'BrowserBack'},
        {code: 'KeyK'}, {code: 'KeyN'}, {code: 'KeyP'}, {code: 'KeyM'},
        {code: 'Equal'}, {code: 'Minus'},
      ]}
      onPointerMove={handlePointerMove}>
      <NavigationContainer
        ref={navigationRef}
        theme={darkTheme}
        onReady={updateCurrentRoute}
        onStateChange={updateCurrentRoute}>
        <StatusBar barStyle="light-content" backgroundColor="#121212" />

        {/* RemoteControlProvider: connects physical keys to navigation and the player */}
        <RemoteControlProvider
          navigation={navigationRef}
          routeName={currentRoute}
        />

        <Stack.Navigator screenOptions={{headerShown: false}}>
          <Stack.Screen name="Main" component={MainTabs} />
          <Stack.Screen
            name="Player"
            component={PlayerRoute}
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
      </NavigationContainer>
    </View>
  );
}

export default function App() {
  // Firebase is initialized synchronously on the first render, before
  // any screen mounts and calls getCurrentUser(). The app is not blocked
  // behind a login screen: Home is the first page shown. Without the
  // EXPO_PUBLIC_* configuration in the Windows bundle, initializeFirebase
  // degrades to guest mode and the screens show their real
  // error/empty states — no screen is blocked by an unavailable backend.
  const [firebaseReady] = useState(() => {
    initializeFirebase();
    return true;
  });
  const [updateCacheReady, setUpdateCacheReady] = useState(false);

  // A newly installed version clears disposable cache before any screen
  // can read it. This is an allowlist (lyrics/Home/identification/media
  // registry); playlists, favorites, history, account, settings,
  // downloads and user-approved lyrics in AsyncStorage are preserved.
  // If clearing fails, open normally and retry on the next launch.
  useEffect(() => {
    let cancelled = false;
    clearCacheAfterInstall(AsyncStorage, appVersion)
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
    // RemoteControlProvider drives. The adapter de-duplicates repeats.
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

  if (!firebaseReady || !updateCacheReady) {
    return <View style={styles.root} />;
  }

  return (
    <SafeAreaProvider>
      <AppNavigator />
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
