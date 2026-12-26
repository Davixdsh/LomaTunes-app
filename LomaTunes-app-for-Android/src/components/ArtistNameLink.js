import React from 'react';
import { Text, TouchableOpacity } from 'react-native';
import Focusable from './Focusable';

/**
 * Artist name in the Player: tapping/clicking (or D-pad OK on
 * Android) opens the artist page (Davi 2026-12-26). Identity comes
 * from the track's structured artist ref when the server sent one,
 * otherwise the page resolves the official channel by name.
 */
export default function ArtistNameLink({
  track, navigation, style, numberOfLines = 1, fallback = 'Selecione uma música',
  focusId = 'player-artist-name', order = 7,
  scrollProps, onFocus,
}) {
  const name = String(track?.artist || '').trim();
  const browseId = String(track?.artistBrowseId
    || (track?.artists || []).find((entry) => entry?.browseId)?.browseId
    || '');
  const openable = !!name && !/^(desconhecido|unknown)$/i.test(name);
  const open = () => {
    if (!openable) return;
    const navName = String(track?.artists?.[0]?.name || name);
    const params = { artist: { name: navName, browseId } };
    if (typeof navigation?.push === 'function') {
      navigation.push('Artist', params);
    } else {
      navigation?.navigate?.('Artist', params);
    }
  };
  const label = (
    <Text style={style} numberOfLines={numberOfLines}>
      {name || fallback}
    </Text>
  );
  if (!openable) return label;
  return (
    <Focusable id={focusId} group="player" order={order} onPress={open}
      onFocus={onFocus} {...(scrollProps || {})}>
      <TouchableOpacity
        focusable={false}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={`Abrir página de ${name}`}
        onPress={open}>
        {label}
      </TouchableOpacity>
    </Focusable>
  );
}
