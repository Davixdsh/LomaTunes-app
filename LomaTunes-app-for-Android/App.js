/**
 * App.js - LomaTunes Mobile
 *
 * Entry point of the React Native/Expo app.
 *
 * Features:
 * - Firebase initialization
 * - Navigation setup (tabs + stack)
 * - Global dark theme
 * - Global state management
 * - Bluetooth remote control integration (D-pad, media keys)
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  AppRegistry,
  NativeModules,
  StatusBar,
  StyleSheet,
  View,
} from 'react-native';

import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { initializeFirebase } from './src/config/firebase';
import { startupCacheCheck } from './src/services/cacheMaintenanceService';
import { refreshImportedPlaylists } from './src/services/playlistImport';

// Screens
import AuthScreen from './src/screens/AuthScreen';
import HomeScreen from './src/screens/Home';
import SearchScreen from './src/screens/Search';
import PlayerScreen from './src/screens/Player';
import LibraryScreen from './src/screens/Library';
import PlaylistDetailScreen from './src/screens/PlaylistDetail';
import ProfileScreen from './src/screens/Profile';
import DataManagementScreen from './src/screens/DataManagement';
import KioskWifiScreen from './src/screens/KioskWifiScreen';
import BoxCompanionScreen from './src/screens/BoxCompanion';
import { runBoxBackground, startBoxCompanion } from './src/services/boxCompanion';

// Remote Control
import RemoteControlProvider from './src/components/RemoteControlProvider';
import TopTabBar, {
  MAIN_NAV_HEIGHT,
} from './src/components/TopTabBar';

// Navigators
if (NativeModules.LomaTunesBox) AppRegistry.registerHeadlessTask('LomaTunesBoxBackground', () => runBoxBackground);
const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

// Main Tab Navigator with a top bar
function MainTabs() {
  return (
    <Tab.Navigator
      tabBar={(props) => <TopTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        // The default bottom-tabs slot becomes a transparent full-screen
        // layer; TopTabBar draws the menu at the top.
        tabBarStyle: styles.tabBarSlot,
      }}
      sceneContainerStyle={styles.mainScene}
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
  const [currentRoute, setCurrentRoute] = useState(null);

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
        <Stack.Screen
          name="DataManagement"
          component={DataManagementScreen}
        />
        <Stack.Screen
          name="PlaylistDetail"
          component={PlaylistDetailScreen}
        />
        <Stack.Screen
          name="Player"
          component={PlayerScreen}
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
  );
}

export default function App() {
  // Firebase is initialized synchronously on the first render, before
  // any screen mounts and calls getCurrentUser(). The app is not blocked
  // behind a login screen: Home is the first page shown.
  const [firebaseReady] = useState(() => {
    initializeFirebase();
    return true;
  });

  useEffect(startBoxCompanion, []);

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
    const timer = setTimeout(() => {
      refreshImportedPlaylists().catch(() => {});
    }, 3000);
    return () => clearTimeout(timer);
  }, []);

  // firebaseReady ensures initializeFirebase() ran before the screens
  // render, without adding an unnecessary loading state.
  if (!firebaseReady) {
    return null;
  }

  return (
    <SafeAreaProvider>
      <AppNavigator />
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
    paddingTop: MAIN_NAV_HEIGHT + 8,
    backgroundColor: '#121212',
  },
});
