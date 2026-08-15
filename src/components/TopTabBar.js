import React, { useEffect, useState } from 'react';
import {
  Image,
  Text,
  TouchableOpacity,
  View,
  StyleSheet,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Focusable from './Focusable';
import { getCurrentUser } from '../services/userService';

export const MAIN_NAV_HEIGHT = 82;
export const PAGE_INDICATOR_HEIGHT = 34;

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
 * Shell de navegação usado pelo BottomTabNavigator, renderizado no topo por
 * causa do slot customizado do navigator. O slot ocupa a tela inteira, mas
 * pointerEvents="box-none" deixa o conteúdo abaixo normalmente interativo.
 */
export default function TopTabBar({ state, navigation }) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const isTVLayout = width >= 800;
  const [user, setUser] = useState(null);
  const headerHeight = isTVLayout ? 92 : MAIN_NAV_HEIGHT;

  useEffect(() => {
    let mounted = true;
    getCurrentUser().then((currentUser) => {
      if (mounted) setUser(currentUser);
    }).catch(() => {});
    return () => { mounted = false; };
  }, []);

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
        <View style={styles.brand}>
          <View style={[styles.logo, isTVLayout && styles.logoTV]}>
            <Text style={[styles.logoText, isTVLayout && styles.logoTextTV]}>♪</Text>
          </View>
          <Text style={[styles.brandName, isTVLayout && styles.brandNameTV]}>LomaTunes</Text>
        </View>

        <View style={styles.tabs}>
          {state.routes.map((route, index) => {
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
                style={styles.tabFocusTarget}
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
                    isFocused && styles.tabActive,
                  ]}
                >
                  {route.name === 'Profile' && user?.photoURL ? (
                    <Image source={{ uri: user.photoURL }} style={styles.profileImage} />
                  ) : (
                    <Text style={[styles.tabIcon, isTVLayout && styles.tabIconTV]}>
                      {route.name === 'Profile' ? (user?.displayName || 'U').charAt(0).toUpperCase() : icons[route.name]}
                    </Text>
                  )}
                  <Text style={[styles.tabLabel, isTVLayout && styles.tabLabelTV, isFocused && styles.tabLabelActive]}>
                    {labels[route.name] || route.name}
                  </Text>
                  {isFocused && <View style={styles.activeIndicator} />}
                </TouchableOpacity>
              </Focusable>
            );
          })}
        </View>
      </View>

      <View
        pointerEvents="none"
        style={[styles.pageIndicator, { bottom: Math.max(insets.bottom, 4) }]}
      >
        <Text style={[styles.pageIndicatorText, isTVLayout && styles.pageIndicatorTextTV]}>
          Página atual: <Text style={styles.pageIndicatorActive}>{labels[state.routes[state.index]?.name] || state.routes[state.index]?.name || 'Home'}</Text>
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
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
  brand: {
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 170,
    marginRight: 20,
  },
  logo: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#1DB954',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 10,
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
  pageIndicator: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: PAGE_INDICATOR_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(18,18,18,0.96)',
    borderTopWidth: 1,
    borderTopColor: '#303030',
  },
  pageIndicatorText: {
    color: '#727272',
    fontSize: 12,
    fontWeight: '600',
  },
  pageIndicatorTextTV: {
    fontSize: 15,
  },
  pageIndicatorActive: {
    color: '#fff',
  },
});
