import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';
import type {EventEmitter} from 'react-native/Libraries/Types/CodegenTypes';

/**
 * Native Windows Home wheel forwarding. The main window subclass
 * intercepts WM_MOUSEWHEEL/WM_MOUSEHWHEEL only while setHomeActive
 * was told the Home route is current, and streams each tick as
 * JSON: {delta, horizontal, shift, ctrl, x, y} with x/y in client
 * DIP. Ctrl+wheel is never intercepted natively. JS decides from
 * cached layout whether the tick scrolls the page, one shelf, or
 * nothing (see src/navigation/homeWheelScroll.cjs).
 */
export interface Spec extends TurboModule {
  setHomeActive(active: boolean): Promise<string>;
  readonly onHomeWheel: EventEmitter<string>;
}

export default TurboModuleRegistry.get<Spec>('LomaTunesHomeScroll');
