import type {HostComponent, ViewProps} from 'react-native';
import codegenNativeComponent from 'react-native/Libraries/Utilities/codegenNativeComponent';
import type {WithDefault} from 'react-native/Libraries/Types/CodegenTypes';

export interface LomaTunesVideoViewProps extends ViewProps {
  /** contain | cover | stretch, mirroring expo-av ResizeMode. */
  resizeMode?: string;
  /** False keeps the surface allocated but hidden (audio mode). */
  active?: WithDefault<boolean, true>;
}

export default codegenNativeComponent<LomaTunesVideoViewProps>(
  'LomaTunesVideoView',
) as HostComponent<LomaTunesVideoViewProps>;
