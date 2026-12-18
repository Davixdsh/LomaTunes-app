import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';
import type {EventEmitter} from 'react-native/Libraries/Types/CodegenTypes';

/**
 * Native Windows floating miniplayer: an always-on-top Win32 window
 * (Spotify-style picture-in-picture) rendered natively so it floats above
 * every other app. The shared Player pushes JSON state (cover, title,
 * artist, playback, lyrics) and receives actions back as JSON strings:
 * {action: 'toggle'|'next'|'previous'|'seek'|'close'|'open', positionMs?}.
 * show/update/updatePosition resolve 'visible' or 'hidden'.
 */
export interface Spec extends TurboModule {
  show(stateJson: string): Promise<string>;
  update(stateJson: string): Promise<string>;
  updatePosition(
    positionMs: number,
    durationMs: number,
    isPlaying: boolean,
  ): Promise<string>;
  hide(): Promise<string>;
  isVisible(): Promise<string>;
  readonly onMiniPlayerAction: EventEmitter<string>;
}

export default TurboModuleRegistry.get<Spec>('LomaTunesMiniPlayer');
