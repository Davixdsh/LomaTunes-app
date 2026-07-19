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
  Text,
  View,
  ActivityIndicator,
} from 'react-native';

import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';

import { initializeFirebase } from './src/config/firebase';
import { onAuthChange, getUserId } from './src/services/userService';

// Screens
import AuthScreen from './src/screens/AuthScreen';
import HomeScreen from './src/screens/Home';
import SearchScreen from './src/screens/Search';
import PlayerScreen from './src/screens/Player';
import LibraryScreen from './src/screens/Library';
import ProfileScreen from './src/screens/Profile';

// Remote Control
import RemoteControlProvider from './src/components/RemoteControlProvider';

// Navigators
const Tab = createBottomTabNavigator();
const Stack = createNativeStackNavigator();

// Tab Navigator principal
function MainTabs() {
  return (
    <Tab.Navigator
      screenOptions={{
        headerShown: false,
        tabBarStyle: styles.tabBar,
        tabBarActiveTintColor: '#1DB954',
        tabBarInactiveTintColor: '#727272',
        tabBarLabelStyle: styles.tabBarLabel,
      }}
    >
      <Tab.Screen
        name="Home"
        component={HomeScreen}
        options={{
          tabBarLabel: 'Início',
          tabBarIcon: ({ color, size }) => (
            <TabIcon name="home" color={color} size={size} />
          ),
        }}
      />
      <Tab.Screen
        name="Search"
        component={SearchScreen}
        options={{
          tabBarLabel: 'Buscar',
          tabBarIcon: ({ color, size }) => (
            <TabIcon name="search" color={color} size={size} />
          ),
        }}
      />
      <Tab.Screen
        name="Library"
        component={LibraryScreen}
        options={{
          tabBarLabel: 'Biblioteca',
          tabBarIcon: ({ color, size }) => (
            <TabIcon name="library" color={color} size={size} />
          ),
        }}
      />
      <Tab.Screen
        name="Profile"
        component={ProfileScreen}
        options={{
          tabBarLabel: 'Perfil',
          tabBarIcon: ({ color, size }) => (
            <TabIcon name="profile" color={color} size={size} />
          ),
        }}
      />
    </Tab.Navigator>
  );
}

// Tab Icon simples (emoji)
function TabIcon({ name, color, size }) {
  const icons = {
    home: '🏠',
    search: '🔍',
    library: '📚',
    profile: '👤',
    player: '🎵',
  };

  return (
    <View style={{ width: size, height: size, justifyContent: 'center', alignItems: 'center' }}>
      <Text style={{ fontSize: size * 0.6, color }}>{icons[name] || '●'}</Text>
    </View>
  );
}

// Stack Navigator principal com integração do RemoteControlProvider
function AppNavigator({ isLoggedIn }) {
  const navigationRef = useNavigationContainerRef();
  const [currentRoute, setCurrentRoute] = useState(null);

  // Detectar tela atual para o RemoteControlProvider
  React.useEffect(() => {
    if (!isLoggedIn) return;

    const unsubscribe = navigationRef.addListener('state', () => {
      const route = navigationRef.getCurrentRoute();
      setCurrentRoute(route?.name || null);
    });

    return unsubscribe;
  }, [navigationRef, isLoggedIn]);

  return (
    <NavigationContainer ref={navigationRef} theme={darkTheme}>
      <StatusBar barStyle="light-content" backgroundColor="#121212" />

      {/* RemoteControlProvider: conecta teclas físicas com navegação e player */}
      {isLoggedIn && (
        <RemoteControlProvider
          navigation={navigationRef}
          isPlayerScreen={currentRoute === 'Player'}
        />
      )}

      <Stack.Navigator screenOptions={{ headerShown: false }}>
        {!isLoggedIn ? (
          <Stack.Screen name="Auth" component={AuthScreen} />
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

  useEffect(() => {
    // Inicializar Firebase
    initializeFirebase();

    // Escutar mudanças de autenticação
    const unsubscribe = onAuthChange((userData) => {
      setUser(userData);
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

  return <AppNavigator isLoggedIn={!!user} />;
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
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#121212',
  },
  tabBar: {
    backgroundColor: '#282828',
    borderTopColor: '#3d3d3d',
    height: 80,
    paddingBottom: 20,
  },
  tabBarLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
});
