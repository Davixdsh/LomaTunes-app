import type {HostComponent, ViewProps} from 'react-native';
import codegenNativeComponent from 'react-native/Libraries/Utilities/codegenNativeComponent';
import type {Double, WithDefault} from 'react-native/Libraries/Types/CodegenTypes';

export interface LomaTunesVideoViewProps extends ViewProps {
  /** contain | cover | stretch, mirroring expo-av ResizeMode. */
  resizeMode?: string;
  /** False keeps the surface allocated but hidden (audio mode). */
  active?: WithDefault<boolean, true>;
  /**
   * HUD rectangle (DIP, relative to the surface) that must
   * NOT be hit-tested by the island: clicks there belong to
   * the RN HUD buttons above the clip. Clicks outside it
   * wake the HUD. Zero size = whole surface wakes.
   */
  hudX?: WithDefault<Double, 0>;
  hudY?: WithDefault<Double, 0>;
  hudWidth?: WithDefault<Double, 0>;
  hudHeight?: WithDefault<Double, 0>;
}

export default codegenNativeComponent<LomaTunesVideoViewProps>(
  'LomaTunesVideoView',
) as HostComponent<LomaTunesVideoViewProps>;
