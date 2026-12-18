import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';
import type {EventEmitter} from 'react-native/Libraries/Types/CodegenTypes';

/**
 * Native Windows player (Windows.Media.Playback.MediaPlayer).
 * Complex payloads cross as JSON strings: the stream URL and its HTTP
 * headers must never be logged, and a single JSON contract keeps the
 * yt-dlp result shape intact without duplicating it in Codegen structs.
 */
export interface Spec extends TurboModule {
  load(requestJson: string): Promise<string>;
  play(): Promise<string>;
  pause(): Promise<string>;
  stop(): Promise<string>;
  unload(): Promise<string>;
  seekTo(positionMs: number): Promise<string>;
  setVolume(volume: number): Promise<string>;
  setMuted(muted: boolean): Promise<string>;
  setRate(rate: number): Promise<string>;
  setMetadata(metadataJson: string): Promise<string>;
  getStatus(): Promise<string>;
  readonly onPlaybackStatus: EventEmitter<string>;
  readonly onMediaButton: EventEmitter<string>;
}

export default TurboModuleRegistry.get<Spec>('LomaTunesPlayer');
