import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet, BackHandler,
  useWindowDimensions,
} from 'react-native';
import Focusable from '../../components/Focusable';
import FocusManager from '../../native/FocusManager';
import LyricsPickerModal from '../../components/LyricsPickerModal';
import {
  getPlayerSettings, setTransitionLeadMs, setAudioTransitionMode,
  setCrossfadeDurationMs, setAutoMixMaxDurationMs,
  TRANSITION_LEAD_DEFAULT_MS, TRANSITION_LEAD_STEP_MS,
  CROSSFADE_DURATION_STEP_MS, AUTOMIX_MAX_DURATION_STEP_MS,
} from '../../services/playerSettingsService';

/**
 * Player settings behind the vertical three-dot menu (like
 * YouTube), moved out of Profile (Davi 2026-12-25): lyrics
 * settings, LomaMix visual lead and audio transition
 * (Crossfade/AutoMix). Same persisted settings, same labels.
 *
 * Focus is Android-only, as everywhere in the app: every item is
 * a Focusable in its own group (visible D-pad ring, Back closes
 * and returns focus to the three-dot button); on Windows the
 * Focusable wrapper is inert and mouse/touch drive the items.
 */
export default function PlayerSettingsMenu({ visible, track, onClose }) {
  const [lyricsVisible, setLyricsVisible] = useState(false);
  const [transitionLeadMs, setLeadState] = useState(TRANSITION_LEAD_DEFAULT_MS);
  const [audioTransitionMode, setAudioTransitionModeState] = useState('off');
  const [crossfadeDurationMs, setCrossfadeDurationState] = useState(4000);
  const [autoMixMaxDurationMs, setAutoMixMaxDurationState] = useState(12000);
  const scrollRef = useRef(null);
  const scrollOffsetRef = useRef(0);
  // Panel height is bounded by the real window, not by the
  // overlay: on Windows the modal wrapper is taller than the
  // screen (overscan), so a percentage maxHeight let the panel
  // grow past the viewport and, centered, cut off the top and
  // bottom options (Davi 2026-12-25). Bounded to the window,
  // the ScrollView scrolls inside a fully visible panel.
  const { height: windowHeight } = useWindowDimensions();
  const panelMaxHeight = Math.max(280, windowHeight - 40);

  const applyPlayerSettings = (settings) => {
    setLeadState(settings.transitionLeadMs);
    setAudioTransitionModeState(settings.audioTransitionMode);
    setCrossfadeDurationState(settings.crossfadeDurationMs);
    setAutoMixMaxDurationState(settings.autoMixMaxDurationMs);
  };

  useEffect(() => {
    if (!visible) return undefined;
    let alive = true;
    getPlayerSettings().then((settings) => {
      if (alive) applyPlayerSettings(settings);
    }).catch(() => {});
    FocusManager.setActiveGroups(['player-settings-menu'], 'player-settings-menu');
    const focusTimer = setTimeout(
      () => FocusManager.focus('player-settings-lyrics'), 0);
    const close = () => { onClose(); return true; };
    const removeBack = FocusManager.pushBackHandler(close);
    const hardwareBack = BackHandler.addEventListener('hardwareBackPress', close);
    return () => {
      alive = false;
      clearTimeout(focusTimer);
      removeBack();
      hardwareBack.remove();
      FocusManager.setActiveGroups(['player'], 'player');
      setTimeout(() => FocusManager.focus('player-settings-menu-button'), 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  if (!visible && !lyricsVisible) return null;

  const changeTransitionLead = async (delta) => {
    applyPlayerSettings(await setTransitionLeadMs(transitionLeadMs + delta));
  };
  const changeAudioTransitionMode = async (mode) => {
    applyPlayerSettings(await setAudioTransitionMode(mode));
  };
  const changeCrossfadeDuration = async (delta) => {
    applyPlayerSettings(
      await setCrossfadeDurationMs(crossfadeDurationMs + delta));
  };
  const changeAutoMixMaxDuration = async (delta) => {
    applyPlayerSettings(
      await setAutoMixMaxDurationMs(autoMixMaxDurationMs + delta));
  };
  const formatSeconds = (ms) => (ms / 1000).toFixed(1).replace('.', ',');

  let order = 0;
  const item = (id, label, action) => (
    <Focusable
      key={id}
      id={`player-settings-${id}`}
      group="player-settings-menu"
      order={order++}
      scrollRef={scrollRef}
      scrollOffsetRef={scrollOffsetRef}
      onPress={action}
    >
      <TouchableOpacity focusable={false} style={styles.item} onPress={action}>
        <Text style={styles.itemText}>{label}</Text>
      </TouchableOpacity>
    </Focusable>
  );

  // Render the overlay as the root view, exactly like the working
  // MusicPreferencesModal: a fragment root with an absolute overlay
  // inside it did not paint on Windows Fabric (Davi 0.3.8Testing:
  // clicking the three dots showed nothing).
  if (lyricsVisible) {
    return (
      <LyricsPickerModal
        visible
        track={track}
        returnGroup="player"
        returnFocusId="player-settings-menu-button"
        onClose={() => setLyricsVisible(false)}
      />
    );
  }
  if (!visible) return null;
  return (
        // Backdrop captures every touch: the Player behind cannot
        // scroll or receive clicks while the menu is open, and a
        // click outside the panel closes it, like Fechar. The
        // panel claims its own touches so inside clicks never
        // reach the backdrop.
        <TouchableOpacity
          activeOpacity={1}
          style={styles.overlay}
          onPress={onClose}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
        >
          <View
            style={styles.panelWrap}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
          >
          <ScrollView
            ref={scrollRef}
            style={[styles.panel, { maxHeight: panelMaxHeight }]}
            contentContainerStyle={styles.content}
            onScroll={(event) => {
              scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
            }}
            scrollEventThrottle={16}
          >
            <Text style={styles.title}>Configurações do player</Text>

            {item('lyrics', 'Configurar letras', () => {
              setLyricsVisible(true);
              onClose();
            })}

            {/* Audio transition between tracks, independent from
                the LomaMix visual lead above. Duration controls
                only appear for the mode they belong to. */}
            <Text style={styles.section}>Transição entre músicas</Text>
            <Text style={styles.info}>{audioTransitionMode === 'crossfade'
              ? `Crossfade: mistura o fim da atual com o começo da próxima por ${formatSeconds(crossfadeDurationMs)} s`
              : audioTransitionMode === 'automix'
                ? `AutoMix: escolhe o melhor ponto de mistura, com duração de até ${formatSeconds(autoMixMaxDurationMs)} s`
                : 'Desligada: a próxima música só começa quando a atual termina'}</Text>
            {item('audio-transition-off',
              audioTransitionMode === 'off'
                ? '✓ Transição de áudio: desligada'
                : 'Transição de áudio: desligada',
              () => changeAudioTransitionMode('off'))}
            {item('audio-transition-crossfade',
              audioTransitionMode === 'crossfade'
                ? '✓ Transição de áudio: Crossfade'
                : 'Transição de áudio: Crossfade',
              () => changeAudioTransitionMode('crossfade'))}
            {audioTransitionMode === 'crossfade' && (
              <>
                <Text style={styles.info}>{`Duração do Crossfade: ${formatSeconds(crossfadeDurationMs)} s`}</Text>
                {item('crossfade-duration-minus', 'Crossfade: −0,5 s',
                  () => changeCrossfadeDuration(-CROSSFADE_DURATION_STEP_MS))}
                {item('crossfade-duration-plus', 'Crossfade: +0,5 s',
                  () => changeCrossfadeDuration(CROSSFADE_DURATION_STEP_MS))}
              </>
            )}
            {item('audio-transition-automix',
              audioTransitionMode === 'automix'
                ? '✓ Transição de áudio: AutoMix'
                : 'Transição de áudio: AutoMix',
              () => changeAudioTransitionMode('automix'))}
            {audioTransitionMode === 'automix' && (
              <>
                <Text style={styles.info}>{`Duração máxima do AutoMix: ${formatSeconds(autoMixMaxDurationMs)} s`}</Text>
                {item('automix-max-duration-minus', 'AutoMix: −0,5 s',
                  () => changeAutoMixMaxDuration(-AUTOMIX_MAX_DURATION_STEP_MS))}
                {item('automix-max-duration-plus', 'AutoMix: +0,5 s',
                  () => changeAutoMixMaxDuration(AUTOMIX_MAX_DURATION_STEP_MS))}
              </>
            )}

            {/* LomaMix visual lead: current cover/backdrop fade
                revealing the next track, starting this long
                before the track ends. 0 = off. */}
            <Text style={styles.section}>Player</Text>
            <Text style={styles.info}>{transitionLeadMs > 0
              ? `Transição LomaMix: começa ${(transitionLeadMs / 1000).toFixed(1).replace('.', ',')} s antes do fim`
              : 'Transição LomaMix: desligada'}</Text>
            {item('transition-lead-minus', 'Transição: −0,5 s',
              () => changeTransitionLead(-TRANSITION_LEAD_STEP_MS))}
            {item('transition-lead-plus', 'Transição: +0,5 s',
              () => changeTransitionLead(TRANSITION_LEAD_STEP_MS))}

            {item('close', 'Fechar', onClose)}
          </ScrollView>
          </View>
        </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    zIndex: 105, elevation: 105, backgroundColor: 'rgba(0,0,0,0.92)',
    alignItems: 'center', justifyContent: 'center', padding: 20,
  },
  panelWrap: { width: '100%', maxWidth: 560, flexShrink: 1 },
  panel: { width: '100%', flexShrink: 1, backgroundColor: '#181818', borderRadius: 16 },
  content: { padding: 18, gap: 8 },
  title: { color: '#fff', fontSize: 22, fontWeight: 'bold', marginBottom: 6 },
  section: { color: '#fff', fontSize: 17, fontWeight: 'bold', marginTop: 14 },
  info: { color: '#ccc', fontSize: 14 },
  item: {
    backgroundColor: '#282828', borderRadius: 12,
    paddingVertical: 11, paddingHorizontal: 16,
  },
  itemText: { color: '#fff', fontSize: 16 },
});
