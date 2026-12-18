/**
 * Controlled diagnostic root (white-screen isolation): no shared
 * imports, no Player/Firebase/search. Built only when the workflow is
 * dispatched with ui_variant=minimal; the shipped app uses index.js.
 */
import React from 'react';
import {AppRegistry, StyleSheet, Text, View} from 'react-native';
import {name as appName} from './app.json';

function MinimalRoot() {
  React.useEffect(() => {
    // Goes to the native logger -> startup.log: proves the root mounted,
    // not just that the bundle loaded.
    console.log('LOMATUNES_JS_ROOT_OK mounted');
  }, []);
  return (
    <View style={styles.root} accessible accessibilityLabel="LOMATUNES_JS_ROOT_OK">
      <Text
        style={styles.title}
        accessibilityRole="header"
        accessibilityLabel="LOMATUNES_JS_ROOT_OK">
        LOMATUNES_JS_ROOT_OK
      </Text>
      <Text style={styles.sub}>React Native Windows inicializado</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#0f0f0f', alignItems: 'center', justifyContent: 'center'},
  title: {color: '#fff', fontSize: 40, fontWeight: '700'},
  sub: {color: '#aaa', fontSize: 18, marginTop: 12},
});

AppRegistry.registerComponent(appName, () => MinimalRoot);
