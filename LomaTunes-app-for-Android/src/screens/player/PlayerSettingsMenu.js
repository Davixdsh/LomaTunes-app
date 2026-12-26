import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet, BackHandler,
  useWindowDimensions, PanResponder,
} from 'react-native';
import Focusable from '../../components/Focusable';
import FocusManager from '../../native/FocusManager';
import LyricsPickerModal from '../../components/LyricsPickerModal';
import {
  getPlayerSettings, setTransitionLeadMs, setAudioTransitionMode,
  setCrossfadeDurationMs, setAutoMixMaxDurationMs,
  TRANSITION_LEAD_DEFAULT_MS, TRANSITION_LEAD_STEP_MS, TRANSITION_LEAD_MAX_MS,
  AUDIO_TRANSITION_MODE_DEFAULT,
  CROSSFADE_DURATION_STEP_MS, CROSSFADE_DURATION_MIN_MS, CROSSFADE_DURATION_MAX_MS,
  AUTOMIX_MAX_DURATION_STEP_MS, AUTOMIX_MAX_DURATION_MIN_MS,
  AUTOMIX_MAX_DURATION_MAX_MS,
} from '../../services/playerSettingsService';

/**
 * Player settings behind the vertical three-dot menu, styled
 * like YouTube's own three-dot dropdown (Davi 2026-12-26, from
 * his video): a compact dark panel anchored at the bottom-right
 * near the button, one icon row per function, no report row --
 * only our functions. Durations are a draggable bar like the
 * "Valeu" slider in his video. Same persisted settings, same
 * wiring; visual only.
 *
 * Focus is Android-only, as everywhere in the app: every row is
 * a Focusable in its own group (visible D-pad ring, Back closes
 * and returns focus to the three-dot button); on Windows the
 * Focusable wrapper is inert and mouse/touch drive the rows and
 * the slider. The slider keeps -/+ steppers so D-pad users can
 * adjust without dragging.
 */
function DurationSlider({
  valueMs, minMs, maxMs, stepMs, onPreview, onCommit, onDraggingChange,
}) {
  const widthRef = useRef(0);
  // Value shown while dragging, kept locally so the thumb and
  // fill follow the pointer on every move event even before the
  // parent re-renders with the previewed value.
  const [dragMs, setDragMs] = useState(null);
  const dragRef = useRef(null);
  // The PanResponder is created once; always call the latest
  // callbacks/props through a ref instead of first-render closures.
  const latestRef = useRef({});
  latestRef.current = {
    valueMs, minMs, maxMs, stepMs, onPreview, onCommit, onDraggingChange,
  };
  const snap = (ms) => {
    const { minMs: min, maxMs: max, stepMs: step } = latestRef.current;
    return Math.min(max, Math.max(min, Math.round(ms / step) * step));
  };
  const fromLocationX = (x) => {
    const { valueMs: value, minMs: min, maxMs: max } = latestRef.current;
    if (!widthRef.current || x == null) return value;
    return snap(min + (x / widthRef.current) * (max - min));
  };
  // Drag position from pageX, not locationX: on Windows
  // (RNW/Fabric) locationX on mouse-move events does not follow
  // the pointer -- it only lands correctly on release, so the
  // thumb froze until mouse-up (Davi 2026-12-26). pageX tracks
  // the pointer on every move, and measuring the delta from the
  // grant point also keeps working when the pointer leaves the
  // track's bounds mid-drag. locationX is only the fallback for
  // events without pageX, and still sets the value on grant so a
  // click on the track jumps straight to that position.
  const fromEvent = (event) => {
    const drag = dragRef.current;
    const { pageX, locationX } = event.nativeEvent;
    if (drag && pageX != null && drag.startPageX != null && widthRef.current) {
      const { minMs: min, maxMs: max } = latestRef.current;
      return snap(drag.startValueMs
        + ((pageX - drag.startPageX) / widthRef.current) * (max - min));
    }
    return fromLocationX(locationX);
  };
  const preview = (ms) => {
    if (dragRef.current) dragRef.current.lastMs = ms;
    setDragMs(ms);
    latestRef.current.onPreview(ms);
  };
  const finish = (ms) => {
    dragRef.current = null;
    setDragMs(null);
    latestRef.current.onDraggingChange?.(false);
    latestRef.current.onCommit(ms);
  };
  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onStartShouldSetPanResponderCapture: () => true,
    onMoveShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponderCapture: () => true,
    onPanResponderGrant: (event) => {
      const value = fromLocationX(event.nativeEvent.locationX);
      dragRef.current = {
        startPageX: event.nativeEvent.pageX ?? null,
        startValueMs: value,
        lastMs: value,
      };
      latestRef.current.onDraggingChange?.(true);
      preview(value);
    },
    onPanResponderMove: (event) => preview(fromEvent(event)),
    onPanResponderRelease: (event) => finish(fromEvent(event)),
    onPanResponderTerminationRequest: () => false,
    // If the system still steals the gesture, keep the value the
    // user dragged to instead of snapping back to the start.
    onPanResponderTerminate: () => finish(
      dragRef.current ? dragRef.current.lastMs : latestRef.current.valueMs),
  })).current;
  const shownMs = dragMs != null ? dragMs : valueMs;
  const ratio = maxMs > minMs
    ? Math.min(1, Math.max(0, (shownMs - minMs) / (maxMs - minMs))) : 0;
  return (
    <View
      style={styles.sliderTrack}
      onLayout={(event) => { widthRef.current = event.nativeEvent.layout.width; }}
      {...pan.panHandlers}
    >
      <View pointerEvents="none" style={styles.sliderRail} />
      <View pointerEvents="none" style={[styles.sliderFill, { width: `${ratio * 100}%` }]} />
      <View pointerEvents="none" style={[styles.sliderThumb, { left: `${ratio * 100}%` }]} />
    </View>
  );
}

export default function PlayerSettingsMenu({ visible, anchor, track, onClose }) {
  const [lyricsVisible, setLyricsVisible] = useState(false);
  const [transitionLeadMs, setLeadState] = useState(TRANSITION_LEAD_DEFAULT_MS);
  const [audioTransitionMode, setAudioTransitionModeState] = useState(AUDIO_TRANSITION_MODE_DEFAULT);
  const [crossfadeDurationMs, setCrossfadeDurationState] = useState(4000);
  const [autoMixMaxDurationMs, setAutoMixMaxDurationState] = useState(12000);
  const scrollRef = useRef(null);
  const scrollOffsetRef = useRef(0);
  // While a duration slider is being dragged the panel must not
  // scroll: on Windows the ScrollView's native manipulation can
  // otherwise capture the pointer mid-drag and starve the slider
  // of move events.
  const [sliderDragging, setSliderDragging] = useState(false);
  // Panel height is bounded by the real window, not by the
  // overlay: on Windows the modal wrapper is taller than the
  // screen (overscan), so a percentage maxHeight let the panel
  // grow past the viewport (Davi 2026-12-25).
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  // Anchored to the three-dot button, flipping side to stay on
  // screen (Davi 2026-12-26): panel opens toward the screen
  // center horizontally and into whichever vertical space is
  // larger; without a measured anchor it falls back to the
  // bottom-right corner. Height never exceeds the space on the
  // side it opens to, so no row clips off-screen.
  const panelWidth = Math.min(320, Math.max(160, windowWidth - 16));
  let panelStyle;
  let panelMaxHeight;
  if (anchor && anchor.width > 0) {
    const centerX = anchor.x + anchor.width / 2;
    const left = Math.min(
      Math.max(8, centerX > windowWidth / 2
        ? anchor.x + anchor.width - panelWidth : anchor.x),
      Math.max(8, windowWidth - panelWidth - 8));
    const spaceBelow = windowHeight - (anchor.y + anchor.height) - 16;
    const spaceAbove = anchor.y - 16;
    if (spaceBelow >= spaceAbove) {
      panelStyle = { left, top: anchor.y + anchor.height + 8 };
      panelMaxHeight = Math.max(120, spaceBelow);
    } else {
      panelStyle = { left, bottom: windowHeight - anchor.y + 8 };
      panelMaxHeight = Math.max(120, spaceAbove);
    }
  } else {
    panelStyle = { right: 16, bottom: 96 };
    panelMaxHeight = Math.max(120, windowHeight - 112);
  }

  const applyPlayerSettings = (settings) => {
    setLeadState(settings.transitionLeadMs);
    setAudioTransitionModeState(settings.audioTransitionMode);
    setCrossfadeDurationState(settings.crossfadeDurationMs);
    setAutoMixMaxDurationState(settings.autoMixMaxDurationMs);
  };

  useEffect(() => {
    if (!visible) return undefined;
    setSliderDragging(false);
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

  const commitLead = async (ms) => {
    applyPlayerSettings(await setTransitionLeadMs(ms));
  };
  const changeAudioTransitionMode = async (mode) => {
    applyPlayerSettings(await setAudioTransitionMode(mode));
  };
  const commitCrossfade = async (ms) => {
    applyPlayerSettings(await setCrossfadeDurationMs(ms));
  };
  const commitAutoMix = async (ms) => {
    applyPlayerSettings(await setAutoMixMaxDurationMs(ms));
  };
  const formatSeconds = (ms) => (ms / 1000).toFixed(1).replace('.', ',');

  let order = 0;
  const row = (id, icon, label, action, right) => (
    <Focusable
      key={id}
      id={`player-settings-${id}`}
      group="player-settings-menu"
      order={order++}
      scrollRef={scrollRef}
      scrollOffsetRef={scrollOffsetRef}
      onPress={action}
    >
      <TouchableOpacity focusable={false} style={styles.row} onPress={action}>
        <Text style={styles.rowIcon}>{icon}</Text>
        <Text style={styles.rowText} numberOfLines={1}>{label}</Text>
        {!!right && <Text style={styles.rowRight}>{right}</Text>}
      </TouchableOpacity>
    </Focusable>
  );

  const stepper = (id, glyph, action) => (
    <Focusable
      key={id}
      id={`player-settings-${id}`}
      group="player-settings-menu"
      order={order++}
      scrollRef={scrollRef}
      scrollOffsetRef={scrollOffsetRef}
      onPress={action}
    >
      <TouchableOpacity focusable={false} style={styles.stepper} onPress={action}>
        <Text style={styles.stepperText}>{glyph}</Text>
      </TouchableOpacity>
    </Focusable>
  );

  const sliderRow = (id, label, valueMs, minMs, maxMs, stepMs,
    onPreview, onCommit) => (
    <View key={id} style={styles.sliderBlock}>
      <View style={styles.sliderHead}>
        <Text style={styles.sliderLabel}>{label}</Text>
        <Text style={styles.sliderValue}>{`${formatSeconds(valueMs)} s`}</Text>
      </View>
      <View style={styles.sliderLine}>
        {stepper(`${id}-minus`, '−', () => onCommit(valueMs - stepMs))}
        <DurationSlider
          valueMs={valueMs}
          minMs={minMs}
          maxMs={maxMs}
          stepMs={stepMs}
          onPreview={onPreview}
          onCommit={onCommit}
          onDraggingChange={setSliderDragging}
        />
        {stepper(`${id}-plus`, '+', () => onCommit(valueMs + stepMs))}
      </View>
    </View>
  );

  // Render the overlay as the root view, exactly like the working
  // MusicPreferencesModal: a fragment root with an absolute overlay
  // inside it did not paint on Windows Fabric (Davi 0.3.8Testing).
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
        // click outside the panel closes it. The panel claims
        // touches that start inside it so inside clicks never
        // reach the backdrop. Neither ancestor claims move
        // responder: once a slider drag leaves the track's bounds
        // an ancestor move claim would fight the slider for the
        // pointer and freeze the thumb until release.
        <TouchableOpacity
          activeOpacity={1}
          style={styles.overlay}
          onPress={onClose}
        >
          <View
            style={[styles.panelWrap, panelStyle, { width: panelWidth }]}
            onStartShouldSetResponder={() => true}
          >
          <ScrollView
            ref={scrollRef}
            scrollEnabled={!sliderDragging}
            style={[styles.panel, { maxHeight: panelMaxHeight }]}
            contentContainerStyle={styles.content}
            onScroll={(event) => {
              scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
            }}
            scrollEventThrottle={16}
          >
            {row('lyrics', '♪', 'Configurar letras', () => {
              setLyricsVisible(true);
              onClose();
            })}

            <View style={styles.divider} />
            <Text style={styles.section}>Transição entre músicas</Text>
            {row('audio-transition-off', '○', 'Desligada',
              () => changeAudioTransitionMode('off'),
              audioTransitionMode === 'off' ? '✓' : '')}
            {row('audio-transition-crossfade', '⇄', 'Crossfade',
              () => changeAudioTransitionMode('crossfade'),
              audioTransitionMode === 'crossfade' ? '✓' : '')}
            {audioTransitionMode === 'crossfade' && sliderRow(
              'crossfade-duration', 'Duração do Crossfade',
              crossfadeDurationMs, CROSSFADE_DURATION_MIN_MS,
              CROSSFADE_DURATION_MAX_MS, CROSSFADE_DURATION_STEP_MS,
              setCrossfadeDurationState, commitCrossfade)}
            {row('audio-transition-automix', '★', 'AutoMix',
              () => changeAudioTransitionMode('automix'),
              audioTransitionMode === 'automix' ? '✓' : '')}
            {audioTransitionMode === 'automix' && sliderRow(
              'automix-max-duration', 'Duração máxima do AutoMix',
              autoMixMaxDurationMs, AUTOMIX_MAX_DURATION_MIN_MS,
              AUTOMIX_MAX_DURATION_MAX_MS, AUTOMIX_MAX_DURATION_STEP_MS,
              setAutoMixMaxDurationState, commitAutoMix)}

            <View style={styles.divider} />
            <Text style={styles.section}>Player</Text>
            {sliderRow(
              'transition-lead',
              transitionLeadMs > 0 ? 'Transição LomaMix' : 'Transição LomaMix: desligada',
              transitionLeadMs, 0, TRANSITION_LEAD_MAX_MS,
              TRANSITION_LEAD_STEP_MS, setLeadState, commitLead)}
          </ScrollView>
          </View>
        </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  // YouTube dropdown: transparent backdrop, compact panel anchored
  // bottom-right above the controls, near the three-dot button.
  overlay: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    zIndex: 105, elevation: 105, backgroundColor: 'transparent',

  },
  panelWrap: { position: 'absolute', flexShrink: 1 },
  panel: {
    width: '100%', flexShrink: 1, backgroundColor: '#212121',
    borderRadius: 12, paddingVertical: 8,
    shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 }, elevation: 8,
  },
  content: { paddingVertical: 4 },
  section: {
    color: '#aaa', fontSize: 12, fontWeight: 'bold',
    paddingHorizontal: 16, paddingTop: 8, paddingBottom: 2,
  },
  divider: { height: 1, backgroundColor: '#3a3a3a', marginVertical: 6 },
  row: {
    flexDirection: 'row', alignItems: 'center', minHeight: 40,
    paddingHorizontal: 16, gap: 14,
  },
  rowIcon: { color: '#fff', fontSize: 17, width: 22, textAlign: 'center' },
  rowText: { color: '#fff', fontSize: 14, flex: 1 },
  rowRight: { color: '#fff', fontSize: 15 },
  sliderBlock: { paddingHorizontal: 16, paddingVertical: 6 },
  sliderHead: {
    flexDirection: 'row', justifyContent: 'space-between',
    alignItems: 'center',
  },
  sliderLabel: { color: '#ddd', fontSize: 13 },
  sliderValue: { color: '#fff', fontSize: 13, fontWeight: 'bold' },
  stepper: {
    width: 32, height: 32, borderRadius: 16, backgroundColor: '#333',
    alignItems: 'center', justifyContent: 'center',
  },
  stepperText: { color: '#fff', fontSize: 16 },
  sliderLine: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  sliderTrack: {
    flex: 1, height: 32, justifyContent: 'center', position: 'relative',
  },
  sliderRail: {
    position: 'absolute', left: 0, right: 0, height: 4,
    borderRadius: 2, backgroundColor: '#4d4d4d',
  },
  sliderFill: {
    position: 'absolute', left: 0, height: 4,
    borderRadius: 2, backgroundColor: '#fff',
  },
  sliderThumb: {
    position: 'absolute', width: 16, height: 16, borderRadius: 8,
    backgroundColor: '#fff', marginLeft: -8,
  },
});
