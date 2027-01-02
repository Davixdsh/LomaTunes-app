import React from 'react';
import { Text, TouchableOpacity } from 'react-native';
import Focusable from './Focusable';
import { normalizeName } from '../services/artistService';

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
  // Only a ref whose name IS this artist: the first linked entry
  // can be a featured artist, and opening that channel showed the
  // wrong/incomplete page. No match -> resolve official by name.
  const matchedRef = (track?.artists || []).find((entry) =>
    entry?.browseId
    && normalizeName(entry.name) === normalizeName(name));
  const browseId = String(matchedRef?.browseId
    || track?.artistBrowseId || '');
  const openable = !!name && !/^(desconhecido|unknown)$/i.test(name);
  const open = () => {
    if (!openable) return;
    const navName = name;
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
