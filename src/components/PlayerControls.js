import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import Focusable from './Focusable';
import useAppLayout from '../layout/useAppLayout';

export default function PlayerControls({
  isPlaying = false, onBack, onPlayPause, onNext, onPrevious, onMediaTypeChange,
  mediaType = 'audio', isLoading = false, disabled = false, group = 'player',
  scrollRef, scrollOffsetRef, onInteraction, compact = false,
}) {
  const { isTV } = useAppLayout();
  const large = isTV && !compact;
  const controls = [
    ['player-back', 'Voltar', 'chevron-left', onBack],
    ['player-previous', 'Música anterior', 'skip-previous', onPrevious],
    ['player-play-pause', isPlaying ? 'Pausar' : 'Reproduzir', isPlaying ? 'pause' : 'play-arrow', onPlayPause],
    ['player-next', 'Próxima música', 'skip-next', onNext],
  ];
  const target = mediaType === 'audio' ? 'video' : 'audio';
  const modeLabel = target === 'video' ? 'Ver videoclipe' : 'Voltar ao áudio';

  function button(id, order, label, action, style, content) {
    const press = () => { if (!disabled) { onInteraction?.(); action?.(); } };
    return (
      <Focusable key={id} id={id} order={order} group={group} focusable={!disabled}
        accessibilityLabel={label} scrollRef={scrollRef} scrollOffsetRef={scrollOffsetRef}
        onFocus={onInteraction} onPress={press}>
        <TouchableOpacity style={[styles.button, style, disabled && styles.disabled]}
          onPress={press} disabled={disabled} focusable={false} activeOpacity={0.7}>
          {content}
        </TouchableOpacity>
      </Focusable>
    );
  }

  return (
    <View style={[styles.container, compact && styles.compact]}>
      <View style={[styles.transport, large && styles.transportTV]}>
        {controls.map(([id, label, icon, action], index) => {
          const play = id === 'player-play-pause';
          const size = play ? (large ? 76 : 60) : (large ? 58 : 48);
          return button(id, index, label, action, [
            { width: size, height: size, borderRadius: size / 2 }, play && styles.play,
          ], play && isLoading ? <ActivityIndicator color="#fff" /> : <MaterialIcons name={icon} size={large ? 34 : 28} color="#fff" />);
        })}
      </View>
      {onMediaTypeChange && button('player-media-toggle', 4, modeLabel, () => onMediaTypeChange(target),
        styles.mode, <Text style={[styles.modeText, large && styles.modeTextTV]}>{modeLabel}</Text>)}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 12, marginBottom: 16 },
  compact: { gap: 6, marginBottom: 6 },
  transport: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', columnGap: 4, maxWidth: '100%' },
  transportTV: { columnGap: 12 },
  button: { alignItems: 'center', justifyContent: 'center' },
  play: { backgroundColor: '#1DB954' },
  mode: { minHeight: 48, borderRadius: 24, paddingHorizontal: 16, backgroundColor: '#303030' },
  modeText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  modeTextTV: { fontSize: 18 },
  disabled: { opacity: 0.4 },
});
