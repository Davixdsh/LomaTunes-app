import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';

/**
 * Codegen spec for the embedded-CPython TurboModule (C++).
 * Contract mirrors Android: ytdlp.main.request_json(action, payloadJson)
 * returns a JSON string; the JS adapter parses it. One generic entry point
 * preserves every existing action without rewriting Python.
 */
export interface Spec extends TurboModule {
  request(action: string, payloadJson: string): Promise<string>;
  romanize(payloadJson: string): Promise<string>;
  cancelCurrentRequest(): Promise<string>;
  getStatus(): Promise<string>;
  connectWebSession(profileId: string, consentVersion: number): Promise<string>;
  // Hot update (LomaTunes Testing only; native refuses on main).
  hotUpdate(action: string, payloadJson: string): Promise<string>;
}

export default TurboModuleRegistry.get<Spec>('LomaTunesPython');
