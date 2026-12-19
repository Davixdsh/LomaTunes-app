/**
 * Diagnóstico e Logs — opened from Profile, below "Sobre o LomaTunes".
 *
 * The diagnostics section used to live at the very end of Profile,
 * making that page huge; it now has its own screen (same content:
 * performance summary, category filters, copy/clear/refresh and the
 * records), shared by Android and Windows.
 */
import React, { useRef } from 'react';
import { Text, ScrollView, TouchableOpacity, StyleSheet } from 'react-native';

import Focusable from '../components/Focusable';
import ProfileDiagnostics from './profile/ProfileDiagnostics';

export default function LogsScreen({ navigation }) {
  const pageScrollRef = useRef(null);
  const pageOffsetRef = useRef(0);

  return (
    <ScrollView
      ref={pageScrollRef}
      style={styles.container}
      contentContainerStyle={styles.content}
      onScroll={event => { pageOffsetRef.current = event.nativeEvent.contentOffset.y; }}
      scrollEventThrottle={16}
      nestedScrollEnabled
      showsVerticalScrollIndicator
      persistentScrollbar
      keyboardShouldPersistTaps="handled"
    >
      <Focusable id="logs-back" group="profile" order={0}
        scrollRef={pageScrollRef} scrollOffsetRef={pageOffsetRef}
        onPress={() => navigation.goBack()}>
        <TouchableOpacity focusable={false} style={styles.backButton}
          onPress={() => navigation.goBack()}>
          <Text style={styles.backButtonText}>‹ Voltar</Text>
        </TouchableOpacity>
      </Focusable>

      <ProfileDiagnostics pageScrollRef={pageScrollRef} pageOffsetRef={pageOffsetRef} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#121212' },
  content: { padding: 20, paddingBottom: 60, width: '100%', maxWidth: 1200, alignSelf: 'center' },
  backButton: {
    alignSelf: 'flex-start', backgroundColor: '#282828', borderRadius: 25,
    paddingHorizontal: 18, paddingVertical: 10, marginBottom: 16,
  },
  backButtonText: { color: '#fff', fontSize: 15, fontWeight: '600' },
});
