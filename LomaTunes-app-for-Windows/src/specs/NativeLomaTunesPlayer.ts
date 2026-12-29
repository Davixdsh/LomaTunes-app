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
  // Transition bridge (LomaAudioEngine audio, Testing identity).
  // mode: 'off' | 'crossfade'. prepareNext trackJson:
  // {id|trackId, uri, headers{}, durationMs, generation, title,
  // artist, album, artworkUrl}. All resolve with status JSON
  // carrying a "transition" object; onTransition streams that
  // same object per transition event (dedupe by eventSeq).
  setTransitionMode(
    mode: string,
    crossfadeMs: number,
    // Crossfade audit correlation id (diagnostic only).
    transitionId: string,
  ): Promise<string>;
  prepareNext(trackJson: string): Promise<string>;
  cancelPrepareNext(): Promise<string>;
  skipToNext(): Promise<string>;
  // Anonymous PO token (Davi 2026-12-29): requestJson
  // {profileId, videoId, loggedIn}. Logged-in profiles are
  // refused natively (account route, no token generated);
  // logged-out profiles mint in an isolated hidden WebView2
  // with a per-profile user-data folder. Resolves JSON
  // {success, token?, visitor?, code?, error?}; the token is
  // never logged.
  mintPoToken(requestJson: string): Promise<string>;
  forgetPoTokenProfile(profileId: string): Promise<string>;
  readonly onPlaybackStatus: EventEmitter<string>;
  readonly onMediaButton: EventEmitter<string>;
  readonly onTransition: EventEmitter<string>;
}

export default TurboModuleRegistry.get<Spec>('LomaTunesPlayer');
