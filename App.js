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
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { initializeFirebase } from './src/config/firebase';
import { startupCacheCheck } from './src/services/cacheMaintenanceService';

// Screens
import AuthScreen from './src/screens/AuthScreen';
import HomeScreen from './src/screens/Home';
import SearchScreen from './src/screens/Search';
import PlayerScreen from './src/screens/Player';
import LibraryScreen from './src/screens/Library';
import ProfileScreen from './src/screens/Profile';
import KioskWifiScreen from './src/screens/KioskWifiScreen';
import BoxCompanionScreen from './src/screens/BoxCompanion';
import { runBoxBackground, startBoxCompanion } from './src/services/boxCompanion';

// Remote Control
import RemoteControlProvider from './src/components/RemoteControlProvider';
import TopTabBar from './src/components/TopTabBar';
import useAppLayout from './src/layout/useAppLayout';

// Navigators
if (NativeModules.LomaTunesBox) AppRegistry.registerHeadlessTask('LomaTunesBoxBackground', () => runBoxBackground);
const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

function MainTabs() {
  const layout = useAppLayout();
  return (
    <SafeAreaView style={styles.frame}>
      <View style={[styles.frame, { paddingVertical: layout.verticalInset }]}>
        <Tab.Navigator
          tabBar={(props) => <TopTabBar {...props} layout={layout} />}
          screenOptions={{ headerShown: false }}
          sceneContainerStyle={{ paddingTop: layout.topTabs ? layout.navHeight : 0 }}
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
      </View>
    </SafeAreaView>
  );
}

// Stack Navigator principal com integração do RemoteControlProvider.
// O aplicativo abre direto na Home (modo visitante). A tela de login só é
// exibida quando o usuário escolhe "Fazer Login" no Perfil.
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

      {/* RemoteControlProvider: conecta teclas físicas com navegação e player */}
      <RemoteControlProvider
        navigation={navigationRef}
        routeName={currentRoute}
      />

      <Stack.Navigator screenOptions={{ headerShown: false }}>
        <Stack.Screen name="Main" component={MainTabs} />
        {NativeModules.LomaKioskWifi && (
          <Stack.Screen
            name="KioskWifi"
            options={{ headerShown: true, title: 'Internet' }}
          >
            {props => <SafeAreaView style={styles.frame} edges={['left', 'right', 'bottom']}><KioskWifiScreen {...props} /></SafeAreaView>}
          </Stack.Screen>
        )}
        {NativeModules.LomaTunesBox && (
          <Stack.Screen name="BoxCompanion" options={{ headerShown: true, title: 'LomaTunesBox' }}>
            {props => <SafeAreaView style={styles.frame} edges={['left', 'right', 'bottom']}><BoxCompanionScreen {...props} /></SafeAreaView>}
          </Stack.Screen>
        )}
        <Stack.Screen
          name="Player"
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        >
          {props => <SafeAreaView style={styles.frame}><PlayerScreen {...props} /></SafeAreaView>}
        </Stack.Screen>
        <Stack.Screen
          name="Auth"
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        >
          {props => <SafeAreaView style={styles.frame}><AuthScreen {...props} /></SafeAreaView>}
        </Stack.Screen>
      </Stack.Navigator>
    </NavigationContainer>
  );
}

export default function App() {
  // O Firebase é inicializado de forma síncrona no primeiro render, antes de
  // qualquer tela montar e chamar getCurrentUser(). O app não fica bloqueado
  // atrás de uma tela de login: a Home é a primeira página exibida.
  const [firebaseReady] = useState(() => {
    initializeFirebase();
    return true;
  });

  useEffect(startBoxCompanion, []);

  // Verificação rápida do cache ao abrir o aplicativo: remove em segundo plano
  // arquivos de mídia com mais de 3 dias sem uso. Nunca bloqueia a abertura nem
  // atrasa o início da reprodução.
  useEffect(() => {
    const timer = setTimeout(() => {
      startupCacheCheck().catch(() => {});
    }, 15000);
    return () => clearTimeout(timer);
  }, []);

  // firebaseReady garante que initializeFirebase() rodou antes da renderização
  // das telas, sem adicionar um estado de carregamento desnecessário.
  if (!firebaseReady) {
    return null;
  }

  return (
    <SafeAreaProvider>
      <AppNavigator />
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
  frame: { flex: 1, backgroundColor: '#121212' },
});
