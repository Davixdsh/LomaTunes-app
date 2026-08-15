/**
 * App.js - LomaTunes Mobile
 *
 * Ponto de entrada do aplicativo React Native/Expo.
 *
 * Funcionalidades:
 * - Inicialização do Firebase
 * - Configuração de navegação (tabs + stack)
 * - Tema escuro global
 * - Gerenciamento de estado global
 * - Integração com controle remoto Bluetooth (D-pad, media keys)
 */

import React, { useEffect, useState } from 'react';
import {
  StatusBar,
  StyleSheet,
  View,
  ActivityIndicator,
} from 'react-native';

import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { initializeFirebase } from './src/config/firebase';
import { onAuthChange } from './src/services/userService';

// Screens
import AuthScreen from './src/screens/AuthScreen';
import HomeScreen from './src/screens/Home';
import SearchScreen from './src/screens/Search';
import PlayerScreen from './src/screens/Player';
import LibraryScreen from './src/screens/Library';
import ProfileScreen from './src/screens/Profile';

// Remote Control
import RemoteControlProvider from './src/components/RemoteControlProvider';
import TopTabBar, {
  MAIN_NAV_HEIGHT,
  PAGE_INDICATOR_HEIGHT,
} from './src/components/TopTabBar';

// Navigators
const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

// Tab Navigator principal com barra superior
function MainTabs() {
  return (
    <Tab.Navigator
      tabBar={(props) => <TopTabBar {...props} />}
      screenOptions={{
        headerShown: false,
        // O slot padrão do bottom-tabs vira uma camada transparente de tela
        // inteira; TopTabBar desenha o menu no topo e o indicador no rodapé.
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

// Stack Navigator principal com integração do RemoteControlProvider
function AppNavigator({ isLoggedIn, onGuest }) {
  const navigationRef = useNavigationContainerRef();
  const [currentRoute, setCurrentRoute] = useState(null);

  const updateCurrentRoute = React.useCallback(() => {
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

      {/* RemoteControlProvider: conecta teclas físicas com navegação e player */}
      <RemoteControlProvider
        navigation={navigationRef}
        routeName={isLoggedIn ? currentRoute : 'Auth'}
      />

      <Stack.Navigator screenOptions={{ headerShown: false }}>
        {!isLoggedIn ? (
          <Stack.Screen name="Auth">
            {(props) => <AuthScreen {...props} onGuest={onGuest} />}
          </Stack.Screen>
        ) : (
          <>
            <Stack.Screen name="Main" component={MainTabs} />
            <Stack.Screen
              name="Player"
              component={PlayerScreen}
              options={{
                presentation: 'modal',
                animation: 'slide_from_bottom',
              }}
            />
          </>
        )}
      </Stack.Navigator>
    </NavigationContainer>
  );
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState(null);
  const [guest, setGuest] = useState(false);

  useEffect(() => {
    // Inicializar Firebase
    initializeFirebase();

    // Escutar mudanças de autenticação
    const unsubscribe = onAuthChange((userData) => {
      if (userData?.isAnonymous) {
        setUser(null);
      } else if (userData) {
        setUser(userData);
        setGuest(false);
      } else {
        setUser(null);
        setGuest(false);
      }
      setLoading(false);
    });

    // Cleanup
    return () => unsubscribe();
  }, []);

  // Tela de carregamento
  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
      </View>
    );
  }

  return (
    <SafeAreaProvider>
      <AppNavigator
        isLoggedIn={!!user || guest}
        onGuest={() => setGuest(true)}
      />
    </SafeAreaProvider>
  );
}

// Tema escuro para o React Navigation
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
    paddingBottom: PAGE_INDICATOR_HEIGHT + 8,
    backgroundColor: '#121212',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#121212',
  },
});
