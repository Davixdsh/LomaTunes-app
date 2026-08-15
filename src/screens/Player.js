/**
 * Player Screen - LomaTunes Mobile
 * 
 * Tela principal de reprodução de música.
 * 
 * Funcionalidades:
 * - Reprodução de áudio via expo-av
 * - Controles: play/pause, próximo, anterior, seek, volume
 * - Exibição de capa, título, artista
 * - Fila de reprodução
 * - Modo áudio/vídeo
 * - Report automático de plays para Firebase
 * - Suporte a controles remotos Bluetooth (play/pause, next, prev)
 * - Navegação por foco (D-pad)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Image,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  useWindowDimensions,
} from 'react-native';
import { Audio, Video } from 'expo-av';

import PlayerControls from '../components/PlayerControls';
import Focusable from '../components/Focusable';
import RemoteControlManager from '../native/RemoteControlManager';
import { getUserId } from '../services/userService';
import { reportPlay } from '../services/musicService';
import { getStreamUrl, setupAudioMode } from '../services/mediaService';
import { searchTracks } from '../services/searchService';
import * as YtDlpBridge from '../native/YtDlpBridge';

export default function PlayerScreen({ route, navigation }) {
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const artworkSize = Math.min(
    520,
    Math.max(160, screenWidth - 80),
    Math.max(160, screenHeight * 0.62)
  );

  // Dados recebidos via navegação
  const initialTrack = route.params?.track || null;
  const searchQuery = route.params?.searchQuery || null;

  // Estado do player
  const [sound, setSound] = useState(null);
  const [videoSource, setVideoSource] = useState(null);
  const videoRef = useRef(null);
  const [currentTrack, setCurrentTrack] = useState(initialTrack);
  const [queue, setQueue] = useState(initialTrack ? [initialTrack] : []);
  const [queueIndex, setQueueIndex] = useState(0);
  
  // Estado de reprodução
  const [isPlaying, setIsPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  
  // Modo de reprodução
  const [mediaType, setMediaType] = useState('audio'); // 'audio' ou 'video'
  const mediaTypeRef = useRef('audio');

  // Referência para o userId
  const userIdRef = useRef(null);
  // Refs para evitar stale closures nos controles do player
  // Permitidos pelos callbacks expostos ao RemoteControlProvider
  const soundRef = useRef(null);
  const isPlayingRef = useRef(false);
  const queueRef = useRef([]);
  const queueIndexRef = useRef(0);
  const positionRef = useRef(0);
  const isLoadingRef = useRef(false);
  const loadGenerationRef = useRef(0);

  // Manter refs sincronizadas com o estado (consolidado em um único effect)
  useEffect(() => {
    soundRef.current = sound;
    isPlayingRef.current = isPlaying;
    queueRef.current = queue;
    queueIndexRef.current = queueIndex;
    positionRef.current = position;
    mediaTypeRef.current = mediaType;
  }, [sound, isPlaying, queue, queueIndex, position, mediaType]);

  // ==================== CONTROLES DO PLAYER ====================
  // Esses callbacks são passados ao RemoteControlProvider via App.js
  // Usamos refs para evitar stale closures quando chamados de fora do ciclo de renderização

  const togglePlayPause = useCallback(async () => {
    const currentSound = soundRef.current;
    const currentVideo = videoRef.current;
    const playing = isPlayingRef.current;
    if (playing) {
      if (currentSound) await currentSound.pauseAsync();
      else if (currentVideo) await currentVideo.pauseAsync();
    } else {
      if (currentSound) await currentSound.playAsync();
      else if (currentVideo) await currentVideo.playAsync();
    }
  }, []);

  const next = useCallback(async () => {
    const idx = queueIndexRef.current;
    const q = queueRef.current;
    if (idx < q.length - 1) {
      const nextIndex = idx + 1;
      setQueueIndex(nextIndex);
      await loadAndPlay(q[nextIndex]);
    }
  }, []);

  const previous = useCallback(async () => {
    const pos = positionRef.current;
    const currentSound = soundRef.current;
    const idx = queueIndexRef.current;
    const q = queueRef.current;
    // Se já passou de 3 segundos, volta para o início
    if (pos > 3000) {
      if (currentSound) {
        await currentSound.setPositionAsync(0);
      } else if (videoRef.current) {
        await videoRef.current.setPositionAsync(0);
      }
    } else if (idx > 0) {
      const prevIndex = idx - 1;
      setQueueIndex(prevIndex);
      await loadAndPlay(q[prevIndex]);
    }
  }, []);

  // Expor controles globalmente para o RemoteControlProvider
  useEffect(() => {
    // Registrar controles do player no RemoteControlManager
    // O RemoteControlProvider irá buscar esses callbacks
    global.__playerControls = {
      togglePlayPause,
      next,
      previous,
    };

    return () => {
      delete global.__playerControls;
    };
  }, [togglePlayPause, next, previous]);

  // ==================== INICIALIZAÇÃO ====================

  useEffect(() => {
    setupAudioMode();
    loadUserId();
    
    if (searchQuery) {
      // Buscar músicas e tocar a primeira
      performSearch(searchQuery);
    } else if (initialTrack) {
      // Tocar faixa recebida via navegação
      loadAndPlay(initialTrack);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Carregar userId
  const loadUserId = async () => {
    userIdRef.current = await getUserId();
  };

  // Buscar músicas
  const performSearch = async (query) => {
    try {
      setIsLoading(true);
      const result = await searchTracks(query);
      
      if (result.tracks && result.tracks.length > 0) {
        setQueue(result.tracks);
        setQueueIndex(0);
        setCurrentTrack(result.tracks[0]);
        loadAndPlay(result.tracks[0]);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setIsLoading(false);
    }
  };

  // Carregar e reproduzir música
  // Nota: loadAndPlay NÃO está em useCallback deliberadamente — os callbacks
  // next/previous usam refs para acessar os valores atuais e chamam loadAndPlay
  // diretamente. Isso funciona porque loadAndPlay é recriado a cada render
  // e captura o estado mais recente.
  const loadAndPlay = async (track, requestedMediaType = mediaTypeRef.current) => {
    // Cancela a extração anterior quando o usuário troca de faixa/tipo.
    if (isLoadingRef.current) {
      await YtDlpBridge.cancelCurrentRequest();
      isLoadingRef.current = false;
    }
    const generation = ++loadGenerationRef.current;
    isLoadingRef.current = true;
    
    try {
      setIsLoading(true);
      setError(null);

      // Descarregar som anterior
      const prevSound = soundRef.current;
      if (prevSound) {
        await prevSound.unloadAsync();
        soundRef.current = null;
      }
      if (videoRef.current) {
        await videoRef.current.unloadAsync();
        videoRef.current = null;
      }

      // Obter URL de stream; vídeo usa uma fonte progressiva com áudio integrado.
      const streamResult = await getStreamUrl(track.uri, requestedMediaType);
      
      if (!streamResult.success) {
        throw new Error(streamResult.error || 'Falha ao obter stream');
      }
      if (generation !== loadGenerationRef.current) return;

      if (requestedMediaType === 'video') {
        setSound(null);
        setVideoSource({ uri: streamResult.url, headers: streamResult.headers });
      } else {
        const { sound: newSound } = await Audio.Sound.createAsync(
          { uri: streamResult.url, headers: streamResult.headers },
          { shouldPlay: true },
          onPlaybackStatusUpdate
        );
        setSound(newSound);
        setVideoSource(null);
      }
      setCurrentTrack(track);
      setIsPlaying(true);

      // Reportar play
      if (userIdRef.current) {
        reportPlay(userIdRef.current, track);
      }
    } catch (err) {
      if (generation === loadGenerationRef.current) {
        console.error('Erro ao reproduzir:', err);
        setError(err.message);
      }
    } finally {
      if (generation === loadGenerationRef.current) {
        setIsLoading(false);
        isLoadingRef.current = false;
      }
    }
  };

  // Callback de atualização de status
  // Wrapping em useCallback com deps vazias para estabilidade de referência.
  // Usa refs para ler valores mutáveis, evitando stale closures.
  const onPlaybackStatusUpdate = useCallback((status) => {
    if (status.isLoaded) {
      setPosition(status.positionMillis || 0);
      setDuration(status.durationMillis || 0);
      setIsPlaying(status.isPlaying);
      
      if (status.didJustFinish) {
        next();
      }
    } else if (status.error) {
      setError(`Erro do player: ${status.error}`);
    }
  }, [next]);

  // Funções utilitárias para uso futuro (seek interativo, volume, etc.)
  // const play = async () => { if (sound) await sound.playAsync(); };
  // const pause = async () => { if (sound) await sound.pauseAsync(); };
  // const seek = async (value) => { if (sound && duration) { await sound.setPositionAsync((value / 100) * duration); } };
  // const setVolume = async (value) => { if (sound) await sound.setVolumeAsync(value); };

  const handleMediaTypeChange = async (nextType) => {
    if (nextType === mediaType) return;
    if (isLoadingRef.current) {
      await YtDlpBridge.cancelCurrentRequest();
      isLoadingRef.current = false;
    }
    setMediaType(nextType);
    if (currentTrack) await loadAndPlay(currentTrack, nextType);
  };

  const toggleMute = async () => {
    if (sound) {
      const status = await sound.getStatusAsync();
      await sound.setIsMutedAsync(!status.isMuted);
    }
  };

  // Formatar tempo
  const formatTime = (ms) => {
    if (!ms || !isFinite(ms)) return '0:00';
    const seconds = Math.floor(ms / 1000);
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  // Progresso em porcentagem
  const progressPercent = duration > 0 ? (position / duration) * 100 : 0;

  if (isLoading && !currentTrack) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#1DB954" />
        <Text style={styles.loadingText}>Carregando...</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        {/* Capa da música */}
        <View style={[styles.artworkContainer, { width: artworkSize, height: artworkSize }]} >
            {mediaType === 'video' && videoSource ? (
              <Video
                ref={videoRef}
                source={videoSource}
                style={styles.artwork}
                shouldPlay
                useNativeControls
                resizeMode="contain"
                onPlaybackStatusUpdate={onPlaybackStatusUpdate}
              />
            ) : currentTrack?.artworkUrl ? (
              <Image
                source={{ uri: currentTrack.artworkUrl }}
                style={styles.artwork}
              />
            ) : (
              <View style={styles.artworkPlaceholder}>
                <Text style={styles.artworkPlaceholderText}>♪</Text>
              </View>
            )}
        </View>

        {/* Info da música */}
        <View style={styles.trackInfo}>
          <Text style={styles.title} numberOfLines={1}>
            {currentTrack?.title || '—'}
          </Text>
          <Text style={styles.artist} numberOfLines={1}>
            {currentTrack?.artist || 'Selecione uma música'}
          </Text>
          <Text style={styles.source}>
            {currentTrack?.sourceName || 'youtube'}
          </Text>
        </View>

        {/* Controles */}
        <PlayerControls
          isPlaying={isPlaying}
          onPlayPause={togglePlayPause}
          onNext={next}
          onPrevious={previous}
          isLoading={isLoading}
          group="player"
        />

        {/* Barra de progresso */}
        <View style={styles.progressContainer}>
          <Text style={styles.time}>{formatTime(position)}</Text>
          <View style={styles.progressBar}>
            <View
              style={[styles.progressFill, { width: `${progressPercent}%` }]}
            />
          </View>
          <Text style={styles.time}>{formatTime(duration)}</Text>
        </View>

        {/* Controles de volume e tipo */}
        <View style={styles.bottomControls}>
          {/* Seletor de tipo */}
          <Focusable id="player-type-audio" group="player" order={3} onPress={() => handleMediaTypeChange('audio')}>
            <TouchableOpacity
              focusable={false}
              style={[
                styles.typeButton,
                mediaType === 'audio' && styles.typeButtonActive,
              ]}
              onPress={() => handleMediaTypeChange('audio')}
            >
              <Text
                style={[
                  styles.typeButtonText,
                  mediaType === 'audio' && styles.typeButtonTextActive,
                ]}
              >
                🎵 Áudio
              </Text>
            </TouchableOpacity>
          </Focusable>
          
          <Focusable id="player-type-video" group="player" order={4} onPress={() => handleMediaTypeChange('video')}>
            <TouchableOpacity
              focusable={false}
              style={[
                styles.typeButton,
                mediaType === 'video' && styles.typeButtonActive,
              ]}
              onPress={() => handleMediaTypeChange('video')}
            >
              <Text
                style={[
                  styles.typeButtonText,
                  mediaType === 'video' && styles.typeButtonTextActive,
                ]}
              >
                🎬 Vídeo
              </Text>
            </TouchableOpacity>
          </Focusable>

          {/* Botão de mute */}
          <Focusable id="player-mute" group="player" order={5} onPress={toggleMute}>
            <TouchableOpacity focusable={false} onPress={toggleMute} style={styles.muteButton}>
              <Text style={styles.muteButtonText}>🔊</Text>
            </TouchableOpacity>
          </Focusable>
        </View>

        {/* Fila de reprodução */}
        {queue.length > 1 && (
          <View style={styles.queueSection}>
            <Text style={styles.queueTitle}>Fila</Text>
            {queue.slice(0, 10).map((track, index) => (
              <Focusable
                key={track.id || index}
                id={`queue-item-${index}`}
                group="player"
                order={10 + index}
                onPress={() => {
                  setQueueIndex(index);
                  loadAndPlay(track);
                }}
              >
                <TouchableOpacity
                  focusable={false}
                  style={[
                    styles.queueItem,
                    index === queueIndex && styles.queueItemActive,
                  ]}
                  onPress={() => {
                    setQueueIndex(index);
                    loadAndPlay(track);
                  }}
                >
                  <Text
                    style={[
                      styles.queueItemTitle,
                      index === queueIndex && styles.queueItemTitleActive,
                    ]}
                    numberOfLines={1}
                  >
                    {track.title}
                  </Text>
                  <Text style={styles.queueItemArtist} numberOfLines={1}>
                    {track.artist}
                  </Text>
                </TouchableOpacity>
              </Focusable>
            ))}
          </View>
        )}

        {/* Erro */}
        {error && (
          <View style={styles.errorContainer}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#121212',
  },
  content: {
    padding: 20,
    paddingBottom: 30,
    alignItems: 'center',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#121212',
  },
  loadingText: {
    color: '#fff',
    marginTop: 10,
    fontSize: 16,
  },
  artworkContainer: {
    maxWidth: '100%',
    borderRadius: 16,
    overflow: 'hidden',
    marginBottom: 30,
  },
  artwork: {
    width: '100%',
    height: '100%',
  },
  artworkPlaceholder: {
    width: '100%',
    height: '100%',
    backgroundColor: '#282828',
    justifyContent: 'center',
    alignItems: 'center',
  },
  artworkPlaceholderText: {
    fontSize: 80,
    color: '#b3b3b3',
  },
  trackInfo: {
    alignItems: 'center',
    marginBottom: 30,
    width: '100%',
  },
  title: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#fff',
    textAlign: 'center',
    marginBottom: 5,
  },
  artist: {
    fontSize: 18,
    color: '#b3b3b3',
    textAlign: 'center',
    marginBottom: 5,
  },
  source: {
    fontSize: 12,
    color: '#727272',
    textTransform: 'uppercase',
  },
  progressContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    marginBottom: 20,
  },
  time: {
    color: '#b3b3b3',
    fontSize: 12,
    width: 40,
    textAlign: 'center',
  },
  progressBar: {
    flex: 1,
    height: 4,
    backgroundColor: '#3d3d3d',
    borderRadius: 2,
    marginHorizontal: 10,
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#1DB954',
    borderRadius: 2,
  },
  bottomControls: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 30,
    gap: 10,
  },
  typeButton: {
    paddingHorizontal: 15,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: '#282828',
  },
  typeButtonActive: {
    backgroundColor: '#1DB954',
  },
  typeButtonText: {
    color: '#b3b3b3',
    fontSize: 14,
  },
  typeButtonTextActive: {
    color: '#fff',
    fontWeight: '600',
  },
  muteButton: {
    padding: 10,
  },
  muteButtonText: {
    fontSize: 20,
  },
  queueSection: {
    width: '100%',
    marginTop: 20,
  },
  queueTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#fff',
    marginBottom: 10,
  },
  queueItem: {
    padding: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#282828',
  },
  queueItemActive: {
    backgroundColor: '#1a1a1a',
    borderLeftWidth: 3,
    borderLeftColor: '#1DB954',
  },
  queueItemTitle: {
    color: '#fff',
    fontSize: 14,
    marginBottom: 2,
  },
  queueItemTitleActive: {
    color: '#1DB954',
  },
  queueItemArtist: {
    color: '#727272',
    fontSize: 12,
  },
  errorContainer: {
    backgroundColor: '#3d1f1f',
    padding: 15,
    borderRadius: 8,
    marginTop: 20,
    width: '100%',
  },
  errorText: {
    color: '#ff6b6b',
  },
});
