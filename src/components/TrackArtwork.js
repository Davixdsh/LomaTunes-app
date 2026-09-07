/**
 * TrackArtwork - LomaTunes Mobile
 *
 * Exibição de capas de músicas/artistas com preenchimento total do espaço
 * reservado pelo aplicativo. Usa `resizeMode="stretch"` para que QUALQUER
 * formato original (16:9, 4:3, 1:1, vertical, horizontal...) apareça por
 * inteiro dentro do espaço, sem cortes ou overflow — mesmo que seja preciso
 * distorcer a proporção.
 *
 * Também trata URLs que falham: tenta outras capas disponíveis (thumbnail
 * normalizado a partir do videoId etc.) e, se nenhuma carregar, mostra o
 * placeholder em vez de quebrar o layout.
 */

import React, { useState, useEffect } from 'react';
import { View, Text, Image } from 'react-native';

function buildCandidates(uri, videoId, extraUris) {
  const list = [];
  const push = (value) => {
    if (value && typeof value === 'string' && /^https?:\/\//i.test(value) && !list.includes(value)) {
      list.push(value);
    }
  };
  push(uri);
  if (Array.isArray(extraUris)) extraUris.forEach(push);
  else push(extraUris);

  const id = String(videoId || '');
  if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
    push(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`);
    push(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
  }
  return list;
}

export default function TrackArtwork({
  uri,
  videoId,
  extraUris,
  style,
  placeholderText = '♪',
  resizeMode = 'stretch',
  children,
}) {
  // A lista é curta (2-3 candidatas) e barata de recalcular.
  const candidates = buildCandidates(uri, videoId, extraUris);
  const [index, setIndex] = useState(0);

  // Ao trocar a capa (nova música/artista na mesma instância), reiniciar a
  // tentativa a partir da primeira URL disponível.
  useEffect(() => {
    setIndex(0);
  }, [uri, videoId]);

  const current = candidates.length ? candidates[Math.min(index, candidates.length - 1)] : undefined;

  if (!current) {
    return (
      <View style={[styles.fill, style, styles.clip, styles.placeholder]} pointerEvents="none">
        {children != null ? children : <Text style={styles.placeholderText}>{placeholderText}</Text>}
      </View>
    );
  }

  return (
    <View style={[styles.fill, style, styles.clip]}>
      {children}
      <Image
        source={{ uri: current }}
        style={[styles.fill, style]}
        resizeMode={resizeMode}
        onError={() => setIndex((previous) => Math.min(previous + 1, candidates.length))}
      />
    </View>
  );
}

const styles = {
  fill: {
    width: '100%',
    height: '100%',
  },
  clip: {
    overflow: 'hidden',
  },
  placeholder: {
    backgroundColor: '#3d3d3d',
    justifyContent: 'center',
    alignItems: 'center',
  },
  placeholderText: {
    fontSize: 24,
    color: '#727272',
    textAlign: 'center',
  },
};
