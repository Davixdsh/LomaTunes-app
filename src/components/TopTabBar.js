/**
 * TopTabBar.js - Barra de navegação superior personalizada
 *
 * Substitui a tab bar padrão do React Navigation (inferior) por uma
 * barra superior com suporte a navegação por foco (controle remoto Bluetooth).
 *
 * Funcionalidades:
 * - Tabs navegáveis via setas LEFT/RIGHT do D-pad
 * - Seleção via OK/Enter
 * - Indicador visual de foco (borda verde do Focusable)
 * - Indicador de tab ativo (cor verde + barra inferior)
 * - Home tab (ordem 0) recebe foco automático ao iniciar
 */

import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Focusable from './Focusable';

/**
 * Barra de navegação superior com suporte a foco.
 *
 * @param {object} props - Props padrão do React Navigation tabBar
 * @param {object} props.state - Estado da navegação (rotas, índice)
 * @param {object} props.descriptors - Descritores das telas (opções, navegação)
 * @param {object} props.navigation - Objeto de navegação do tab navigator
 */
export default function TopTabBar({ state, descriptors, navigation }) {
  const insets = useSafeAreaInsets();

  // Ícones para cada tab (emoji)
  const icons = {
    Home: '🏠',
    Search: '🔍',
    Library: '📚',
    Profile: '👤',
  };

  // Labels para cada tab
  const labels = {
    Home: 'Início',
    Search: 'Buscar',
    Library: 'Biblioteca',
    Profile: 'Perfil',
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.tabBar}>
        {state.routes.map((route, index) => {
          const { options } = descriptors[route.key];
          const isFocused = state.index === index;

          const onPress = () => {
            const event = navigation.emit({
              type: 'tabPress',
              target: route.key,
              canPreventDefault: true,
            });

            if (!isFocused && !event.defaultPrevented) {
              navigation.navigate(route.name);
            }
          };

          // Home tab com ordem 0 para receber foco automático no início
          // As demais tabs recebem ordens crescentes: 10, 20, 30
          const tabOrder = index * 10;

          return (
            <Focusable
              key={route.key}
              id={`tab-${route.name}`}
              group="default"
              order={tabOrder}
              onPress={onPress}
            >
              <TouchableOpacity
                onPress={onPress}
                style={styles.tab}
                activeOpacity={0.6}
                accessibilityRole="tab"
                accessibilityState={{ selected: isFocused }}
              >
                {/* Ícone */}
                <Text style={styles.tabIcon}>
                  {icons[route.name] || '●'}
                </Text>

                {/* Label */}
                <Text
                  style={[
                    styles.tabLabel,
                    isFocused && styles.tabLabelActive,
                  ]}
                >
                  {labels[route.name] || route.name}
                </Text>

                {/* Indicador de tab ativo (barra inferior) */}
                {isFocused && <View style={styles.activeIndicator} />}
              </TouchableOpacity>
            </Focusable>
          );
        })}
      </View>

      {/* Linha separadora inferior */}
      <View style={styles.separator} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#1a1a1a',
  },
  tabBar: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'center',
    minHeight: 72,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  tab: {
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    minWidth: 78,
    minHeight: 58,
    position: 'relative',
  },
  tabIcon: {
    fontSize: 20,
    marginBottom: 4,
  },
  tabLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: '#727272',
    textAlign: 'center',
  },
  tabLabelActive: {
    color: '#1DB954',
  },
  activeIndicator: {
    position: 'absolute',
    bottom: -8,
    width: 32,
    height: 3,
    backgroundColor: '#1DB954',
    borderRadius: 2,
  },
  separator: {
    height: 1,
    backgroundColor: '#3d3d3d',
  },
});
