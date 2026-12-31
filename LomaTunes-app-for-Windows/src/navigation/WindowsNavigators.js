/**
 * Windows JS navigators with the same contracts the Android app uses.
 *
 * Android mounts @react-navigation/bottom-tabs + native-stack. The
 * native-stack half depends on react-native-screens, whose Windows
 * project is old-architecture/UWP and cannot build under RNW 0.85
 * New Architecture/Win32 (see react-native.config.js), so Windows
 * cannot use it. These navigators are built only on the JS core of
 * React Navigation (@react-navigation/native re-exports
 * useNavigationBuilder/createNavigatorFactory and the Tab/Stack
 * routers), which preserves navigate/goBack/setParams, route params,
 * focus/blur events (useFocusEffect in the shared screens) and the
 * tabPress event the original TopTabBar emits — without any native
 * screens dependency and without a second visual identity: the tab
 * bar rendered here is the shared Android TopTabBar, passed in by
 * App.js exactly like Android's tabBar prop.
 */
import React, {useEffect, useRef, useState} from 'react';
import {Animated, StyleSheet, useWindowDimensions, View} from 'react-native';
import {
  createNavigatorFactory,
  StackRouter,
  TabRouter,
  useNavigationBuilder,
} from '@react-navigation/native';

/**
 * Tab navigator mirroring bottom-tabs behavior the shared screens
 * rely on: visited tabs stay mounted (Search results, Library and
 * Profile state survive tab switches, like Android), unvisited tabs
 * mount lazily on first focus, inactive scenes are opacity:0 and
 * accessibility-hidden so they neither paint nor expose elements
 * to UI Automation, and the
 * custom tabBar (TopTabBar) overlays the scene container.
 */
function TabNavigatorView({
  initialRouteName,
  backBehavior,
  children,
  screenOptions,
  tabBar,
  sceneContainerStyle,
  bottomAccessory,
  bottomBarHeight = 0,
}) {
  const {state, descriptors, navigation, NavigationContent} =
    useNavigationBuilder(TabRouter, {
      children,
      screenOptions,
      initialRouteName,
      backBehavior,
    });

  const [visited, setVisited] = useState(
    () => new Set([state.routes[state.index].key]),
  );
  const focusedKey = state.routes[state.index].key;
  useEffect(() => {
    setVisited(previous =>
      previous.has(focusedKey) ? previous : new Set(previous).add(focusedKey),
    );
  }, [focusedKey]);

  // Phone-like (bottomBarHeight > 0): a true in-flow column --
  // scene flex:1, then the optional bottom accessory (the
  // now-playing bar), then the tab bar inside an in-flow
  // wrapper of exactly the shell height. TopTabBar's
  // absoluteFill fills that wrapper, so its shell and tabs stay
  // inside every ancestor's bounds and remain clickable, and
  // the accessory paints in flow instead of as an overlay the
  // opaque main scene covers (Davi 0.4.29: negative-margin slot
  // painted grey, no cover/title/artist). Wide keeps the
  // approved overlay: TopTabBar draws the top bar over the
  // scene's reserved padding.
  const inFlowBottom = bottomBarHeight > 0;
  return (
    <NavigationContent>
      <View style={styles.root}>
        <View style={[styles.scene, sceneContainerStyle]}>
          {state.routes.map((route, index) => {
            if (!visited.has(route.key)) return null;
            const focused = state.index === index;
            return (
              <View
                key={route.key}
                style={[styles.scene, !focused && styles.hiddenScene]}
                pointerEvents={focused ? 'auto' : 'none'}
                accessibilityElementsHidden={!focused}
                importantForAccessibility={focused ? 'auto' : 'no-hide-descendants'}>
                {descriptors[route.key].render()}
              </View>
            );
          })}
        </View>
        {inFlowBottom ? (
          <>
            {bottomAccessory || null}
            <View style={[styles.bottomTabBarWrapper,
              {height: bottomBarHeight}]}>
              {tabBar ? tabBar({state, descriptors, navigation}) : null}
            </View>
          </>
        ) : (
          tabBar ? tabBar({state, descriptors, navigation}) : null
        )}
      </View>
    </NavigationContent>
  );
}

export const createWindowsTabNavigator =
  createNavigatorFactory(TabNavigatorView);

/**
 * Stack navigator mirroring the Android native-stack structure:
 * Main stays mounted underneath and Player/Auth are presented as
 * full-screen modals sliding from the bottom (Android options
 * presentation:'modal', animation:'slide_from_bottom'). Only the
 * top route is interactive; routes below keep their state and are
 * opacity:0/accessibility-hidden while covered. goBack pops
 * back to the exact previous route with its params intact.
 */
function StackNavigatorView({initialRouteName, children, screenOptions}) {
  const {state, descriptors, NavigationContent} = useNavigationBuilder(
    StackRouter,
    {children, screenOptions, initialRouteName},
  );
  const {height} = useWindowDimensions();

  return (
    <NavigationContent>
      <View style={styles.root}>
        {state.routes.map((route, index) => {
          const focused = index === state.routes.length - 1;
          const options = descriptors[route.key].options || {};
          const modal = options.presentation === 'modal';
          return (
            <ModalScene
              key={route.key}
              focused={focused}
              modal={modal}
              height={height}>
              {descriptors[route.key].render()}
            </ModalScene>
          );
        })}
      </View>
    </NavigationContent>
  );
}

function ModalScene({focused, modal, height, children}) {
  const translateY = useRef(new Animated.Value(modal ? height : 0)).current;
  const entered = useRef(false);
  // The entry transform is REMOVED once the slide finishes
  // (Davi 2026-12-30, grey clip): a permanent ancestor transform
  // (even translateY 0) puts the whole modal subtree in its own
  // composition layer, and the dynamically connected video
  // island (ChildSiteLink) inside it can present grey while
  // every ack says visible. After entry there is no transform
  // at all between the window root and the island.
  const [entryDone, setEntryDone] = useState(!modal);

  useEffect(() => {
    if (!modal || entered.current) return;
    entered.current = true;
    // JS driver: the player HUD opacity work showed native-driver
    // animations can leave Fabric content invisible on Windows.
    Animated.timing(translateY, {
      toValue: 0,
      duration: 260,
      useNativeDriver: false,
    }).start(({finished}) => {
      if (finished) setEntryDone(true);
    });
  }, [modal, translateY]);

  return (
    <Animated.View
      style={[
        styles.scene,
        modal && styles.modalScene,
        !focused && styles.hiddenScene,
        modal && !entryDone && {transform: [{translateY}]},
      ]}
      pointerEvents={focused ? 'auto' : 'none'}
      accessibilityElementsHidden={!focused}
      importantForAccessibility={focused ? 'auto' : 'no-hide-descendants'}>
      {children}
    </Animated.View>
  );
}

export const createWindowsStackNavigator =
  createNavigatorFactory(StackNavigatorView);

const styles = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#121212'},
  scene: {flex: 1},
  // In-flow phone-like tab strip: height comes from the caller
  // (65 = 64 tabs + 1 top border); the shell background matches
  // TopTabBar's bottomShell so no other color can show through.
  bottomTabBarWrapper: {backgroundColor: '#171717'},
  // Covered/inactive scenes keep state but must not paint over the
  // active screen (the dark-gray player bug was exactly an opaque
  // layer painting above content) nor leak into UI Automation.
  // Opacity, not display:'none': toggling display on the covered
  // Main scene left the Fabric composition presenting the Player
  // frame after the modal unmounted (UIA/route/clicks already back
  // on Main/Library while every capture stayed the Player frame).
  hiddenScene: {flex: 0, opacity: 0, overflow: 'hidden'},
  // No backgroundColor here (Davi 2026-12-30): an opaque modal
  // scene background is an ancestor layer the dynamically
  // connected video island can paint under on RNW Composition
  // (grey clip, acks green). The window root (styles.root)
  // already paints #121212 behind everything; scenes that need
  // a backdrop paint their own inside.
  modalScene: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 2,
  },
});
