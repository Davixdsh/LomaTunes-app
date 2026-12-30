/**
 * App.js - LomaTunes Mobile
 *
 * Entry point of the React Native/Expo app.
 *
 * Features:
 * - Navigation setup (tabs + stack)
 * - Global dark theme
 * - Global state management
 * - Bluetooth remote control integration (D-pad, media keys)
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  AppRegistry,
  NativeModules,
  Platform,
  StatusBar,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';

import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { startupCacheCheck } from './src/services/cacheMaintenanceService';
import { refreshImportedPlaylists } from './src/services/playlistImport';
import { loadProfiles, onProfileChange } from './src/services/profileService';
import { youtubeAuthSetProfile } from './src/native/YtDlpBridge';
import { notifyYouTubeAccountChanged } from './src/services/youtubeAccountService';
import { stopAudio } from './src/services/mediaService';
import { hideMiniPlayer, clearPlayerSession } from './src/services/miniPlayerService';
import { setDiagnosticsAppInfo } from './src/services/diagnosticsService';
import { version as appVersion } from './package.json';

setDiagnosticsAppInfo({
  version: appVersion,
  variant: 'principal',
  platform: 'Android',
});
import ProfilePickerScreen from './src/screens/ProfilePicker';

// Screens
import AuthScreen from './src/screens/AuthScreen';
import HomeScreen from './src/screens/Home';
import SearchScreen from './src/screens/Search';
import PlayerScreen from './src/screens/Player';
import LibraryScreen from './src/screens/Library';
import PlaylistDetailScreen from './src/screens/PlaylistDetail';
import ArtistScreen from './src/screens/Artist';
import ArtistSectionScreen from './src/screens/ArtistSection';
import ProfileScreen from './src/screens/Profile';
import DataManagementScreen from './src/screens/DataManagement';
import LogsScreen from './src/screens/Logs';
import KioskWifiScreen from './src/screens/KioskWifiScreen';
import BoxCompanionScreen from './src/screens/BoxCompanion';
import { runBoxBackground, startBoxCompanion } from './src/services/boxCompanion';

// Remote Control
import RemoteControlProvider from './src/components/RemoteControlProvider';
import TopTabBar, {
  MAIN_NAV_HEIGHT,
} from './src/components/TopTabBar';
import NowPlayingBar, { NOW_PLAYING_BAR_HEIGHT } from './src/components/NowPlayingBar';
import UpdatePrompt from './src/components/UpdatePrompt';
import { getAdaptiveLayout } from './src/utils/adaptiveLayout';
import { getNowPlayingTrack, onPlaybackStatusChange } from './src/services/mediaService';

// Navigators
if (NativeModules.LomaTunesBox) AppRegistry.registerHeadlessTask('LomaTunesBoxBackground', () => runBoxBackground);
const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

// Main Tab Navigator with a top bar
function MainTabs() {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const layout = getAdaptiveLayout(width, height, {
    isTV: Platform.isTV === true,
    platformOS: Platform.OS,
  });
  const bottomNav = layout.navPosition === 'bottom';
  // The bottom now-playing bar overlays every main scene while a
  // track is loaded; reserve its height so list ends are never
  // under it (above the phone tab bar, at the screen bottom else).
  const [hasTrack, setHasTrack] = useState(() => !!getNowPlayingTrack());
  useEffect(() => onPlaybackStatusChange(() => setHasTrack(!!getNowPlayingTrack())), []);
  return (
    <Tab.Navigator
      tabBar={(props) => <TopTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        // The default bottom-tabs slot becomes a transparent full-screen
        // layer; TopTabBar draws the menu at the top (TV/wide/Windows)
        // or as a mobile bottom bar on an Android phone.
        tabBarStyle: styles.tabBarSlot,
      }}
      sceneContainerStyle={[
        styles.mainScene,
        bottomNav
          ? {
            paddingTop: insets.top,
            paddingBottom: layout.navHeight + insets.bottom + (hasTrack ? NOW_PLAYING_BAR_HEIGHT : 0),
          }
          : {
            paddingTop: MAIN_NAV_HEIGHT + 8,
            paddingBottom: hasTrack ? NOW_PLAYING_BAR_HEIGHT + insets.bottom : 0,
          },
      ]}
    >
      <Tab.Screen
        name="Home"
        component={HomeScreen}
      />
      <Tab.Screen
        name="Search"
        component={SearchScreen}
      />
      <Tab.Screen
        name="Library"
        component={LibraryScreen}
      />
      <Tab.Screen
        name="Profile"
        component={ProfileScreen}
      />
    </Tab.Navigator>
  );
}

// Main Stack Navigator with RemoteControlProvider integration.
// The app opens straight on Home (guest mode). The login screen is only
// shown when the user chooses "Fazer Login" in Profile.
function AppNavigator() {
  const navigationRef = useNavigationContainerRef();
  const insets = useSafeAreaInsets();
  const [currentRoute, setCurrentRoute] = useState(null);
  const [hasTrack, setHasTrack] = useState(() => !!getNowPlayingTrack());
  useEffect(() => onPlaybackStatusChange(() => setHasTrack(!!getNowPlayingTrack())), []);
  // Stack scenes under the bottom bar reserve its height too; Main
  // reserves it in MainTabs, Player/Auth hide the bar entirely.
  const stackFrame = [
    styles.frame,
    hasTrack ? { paddingBottom: NOW_PLAYING_BAR_HEIGHT + insets.bottom } : null,
  ];

  const updateCurrentRoute = useCallback(() => {
    setCurrentRoute(navigationRef.getCurrentRoute()?.name || null);
  }, [navigationRef]);

  return (
    <NavigationContainer
      ref={navigationRef}
      theme={darkTheme}
      onReady={updateCurrentRoute}
      onStateChange={updateCurrentRoute}
    >
      <StatusBar barStyle="light-content" backgroundColor="#121212" />

      {/* RemoteControlProvider: connects physical keys to navigation and player */}
      <RemoteControlProvider
        navigation={navigationRef}
        routeName={currentRoute}
      />

      <Stack.Navigator screenOptions={{ headerShown: false }}>
        <Stack.Screen name="Main" component={MainTabs} />
        {NativeModules.LomaKioskWifi && (
          <Stack.Screen
            name="KioskWifi"
            component={KioskWifiScreen}
            options={{ headerShown: true, title: 'Internet' }}
          />
        )}
        {NativeModules.LomaTunesBox && (
          <Stack.Screen name="BoxCompanion" component={BoxCompanionScreen}
            options={{ headerShown: true, title: 'LomaTunesBox' }} />
        )}
        <Stack.Screen name="ProfilePicker">
          {(props) => (
            <SafeAreaView style={styles.frame} edges={['top', 'left', 'right']}>
              <ProfilePickerScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
        <Stack.Screen name="DataManagement">
          {(props) => (
            <SafeAreaView style={stackFrame} edges={['top', 'left', 'right']}>
              <DataManagementScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
        <Stack.Screen name="Logs">
          {(props) => (
            <SafeAreaView style={stackFrame} edges={['top', 'left', 'right']}>
              <LogsScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
        <Stack.Screen name="PlaylistDetail">
          {(props) => (
            <SafeAreaView style={stackFrame} edges={['top', 'left', 'right']}>
              <PlaylistDetailScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
        <Stack.Screen name="Artist">
          {(props) => (
            <SafeAreaView style={stackFrame} edges={['top', 'left', 'right']}>
              <ArtistScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
        <Stack.Screen name="ArtistSection">
          {(props) => (
            <SafeAreaView style={stackFrame} edges={['top', 'left', 'right']}>
              <ArtistSectionScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
        <Stack.Screen
          name="Player"
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        >
          {(props) => (
            <SafeAreaView style={styles.frame}>
              <PlayerScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
        <Stack.Screen
          name="Auth"
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        >
          {(props) => (
            <SafeAreaView style={styles.frame}>
              <AuthScreen {...props} />
            </SafeAreaView>
          )}
        </Stack.Screen>
      </Stack.Navigator>

      {/* Bottom now-playing bar: one surface outside the Player,
          across the main scenes and playlist/data/logs stack. */}
      <NowPlayingBar navigation={navigationRef} routeName={currentRoute} />

      {/* Update pop-up (Davi 2026-12-29): over Home only, never
          over the Player, silent with no update. Mounted at the
          app frame, above the tab bar, so while it is open the
          dimmed overlay really locks scrolling AND navigation
          (inside Home it could not cover the tab bar, and Davi
          navigated to Profile behind it). */}
      {currentRoute === 'Home' && <UpdatePrompt />}
    </NavigationContainer>
  );
}

export default function App() {
  // The app is not blocked behind a login screen: Home is the first
  // page shown, on local data; Google login is optional in Profile.
  useEffect(startBoxCompanion, []);

  // Local profiles: load before the main menu. With two or more
  // profiles the app asks "Quem está ouvindo?" first; with one it
  // opens straight on Home. Switching profile remounts the whole
  // navigator (key below) so every screen reloads that profile's
  // data, and the Python side swaps to its Google session file.
  const [profileGate, setProfileGate] = useState({ ready: false, chosen: false, activeId: null });
  useEffect(() => {
    let alive = true;
    let knownActiveId = null;
    loadProfiles().then(async (snapshot) => {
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
      if (alive) setProfileGate({ ready: true, chosen: true, activeId: null });
    });
    const off = onProfileChange(async (snapshot) => {
      // Playback belongs to the profile that started it. Switching,
      // creating (and entering) or deleting the active profile must
      // stop and clear the previous profile's track -- playing or
      // paused -- before the new profile mounts, so its music, the
      // now-playing bar and the Player never leak across profiles.
      // Renames and deleting another profile keep the same activeId
      // and never interrupt playback.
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
      notifyYouTubeAccountChanged({ signedIn: false });
      setProfileGate(gate => ({ ...gate, activeId: snapshot.activeId }));
    });
    return () => { alive = false; off(); };
  }, []);

  // Quick cache check when opening the app: removes, in the background,
  // media files unused for more than 3 days. It never blocks opening or
  // delays the start of playback.
  useEffect(() => {
    const timer = setTimeout(() => {
      startupCacheCheck().catch(() => {});
    }, 15000);
    return () => clearTimeout(timer);
  }, []);

  // Every app open, imported playlists check their source for news in
  // the background and merge what changed (nothing local is deleted).
  // Short delay so opening/playback are never delayed by it.
  useEffect(() => {
    if (!profileGate.chosen) return undefined;
    const timer = setTimeout(() => {
      refreshImportedPlaylists().catch(() => {});
    }, 3000);
    return () => clearTimeout(timer);
  }, [profileGate.chosen, profileGate.activeId]);

  if (!profileGate.ready) {
    return null;
  }

  if (!profileGate.chosen) {
    return (
      <SafeAreaProvider>
        <ProfilePickerScreen
          onChoose={() => setProfileGate(gate => ({ ...gate, chosen: true }))}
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

// Dark theme for React Navigation
const darkTheme = {
  dark: true,
  colors: {
    primary: '#1DB954',
    background: '#121212',
    card: '#282828',
    text: '#ffffff',
    border: '#3d3d3d',
    notification: '#1DB954',
  },
};

const styles = StyleSheet.create({
  tabBarSlot: {
    position: 'absolute',
    height: 0,
    backgroundColor: 'transparent',
    borderTopWidth: 0,
    elevation: 0,
  },
  mainScene: {
    backgroundColor: '#121212',
  },
  frame: {
    flex: 1,
    backgroundColor: '#121212',
  },
});
