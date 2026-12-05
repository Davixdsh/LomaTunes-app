import React, { useEffect, useState } from 'react';
import { Image, Keyboard, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import Focusable from './Focusable';
import { getCurrentUser, onAuthChange } from '../services/userService';

const labels = { Home: 'Início', Search: 'Pesquisar', Library: 'Biblioteca', Profile: 'Perfil' };
const icons = { Home: 'home', Search: 'search', Library: 'library-music', Profile: 'person' };

export default function TopTabBar({ state, navigation, layout }) {
  const { topTabs, showBrand, navHeight, isTV, gutter, short } = layout;
  const [user, setUser] = useState(null);
  const [keyboardOpen, setKeyboardOpen] = useState(() => Keyboard.isVisible());

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardOpen(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardOpen(false));
    return () => { show.remove(); hide.remove(); };
  }, []);

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      getCurrentUser().then(value => { if (mounted) setUser(value); }).catch(() => {});
    };
    refresh();
    const unsubscribe = onAuthChange(refresh);
    return () => { mounted = false; unsubscribe(); };
  }, []);

  if (!topTabs && keyboardOpen) return null;
  return (
    <View style={[styles.bar, topTabs ? [styles.top, { height: navHeight }] : styles.bottom]}>
      <View style={[styles.row, { paddingHorizontal: topTabs ? gutter : 4 }]}>
        {showBrand && (
          <View style={styles.brand}>
            <MaterialIcons name="music-note" size={28} color="#1ed760" />
            <Text numberOfLines={1} style={[styles.name, isTV && styles.nameTV]}>LomaTunes</Text>
          </View>
        )}
        <View style={styles.tabs}>
          {state.routes.map((route, index) => {
            const selected = state.index === index;
            const label = labels[route.name] || route.name;
            const onPress = () => {
              const event = navigation.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
              if (!selected && !event.defaultPrevented) navigation.navigate(route.name);
            };
            return (
              <Focusable key={route.key} id={`tab-${route.name}`} group="default" order={index}
                style={[styles.target, topTabs && styles.topTarget]} onPress={onPress}
                accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected }}>
                <TouchableOpacity focusable={false} onPress={onPress} activeOpacity={0.75}
                  style={[styles.tab, topTabs && styles.inline, !topTabs && short && styles.shortTab, selected && styles.selected]}>
                  {route.name === 'Profile' && user?.photoURL ? (
                    <Image source={{ uri: user.photoURL }} style={styles.avatar} />
                  ) : (
                    <MaterialIcons name={icons[route.name]} size={isTV ? 26 : 23} color={selected ? '#64e98c' : '#bdbdbd'} />
                  )}
                  <Text numberOfLines={1} maxFontSizeMultiplier={1.5} adjustsFontSizeToFit
                    style={[styles.label, topTabs && styles.inlineLabel, isTV && styles.tvLabel, selected && styles.activeText]}>
                    {label}
                  </Text>
                </TouchableOpacity>
              </Focusable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { backgroundColor: '#171717', justifyContent: 'center', borderColor: '#343434' },
  top: { position: 'absolute', top: 0, left: 0, right: 0, borderBottomWidth: 1 },
  bottom: { paddingVertical: 4, borderTopWidth: 1 },
  row: { width: '100%', maxWidth: 1520, alignSelf: 'center', flexDirection: 'row', alignItems: 'center' },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 9, marginRight: 16 },
  name: { color: '#fff', fontSize: 20, fontWeight: '800' },
  nameTV: { fontSize: 24 },
  tabs: { flex: 1, flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 2 },
  target: { flex: 1, minWidth: 0 },
  topTarget: { maxWidth: 176 },
  tab: { alignItems: 'center', justifyContent: 'center', minHeight: 52, paddingHorizontal: 2, paddingVertical: 3, borderRadius: 10 },
  inline: { flexDirection: 'row', gap: 6, minHeight: 48 },
  shortTab: { minHeight: 48 },
  selected: { backgroundColor: '#203429' },
  label: { color: '#bdbdbd', fontSize: 12, fontWeight: '600', flexShrink: 1 },
  inlineLabel: { fontSize: 15 },
  tvLabel: { fontSize: 18 },
  activeText: { color: '#64e98c' },
  avatar: { width: 24, height: 24, borderRadius: 12 },
});
