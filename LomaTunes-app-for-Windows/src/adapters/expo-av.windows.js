/**
 * Windows stand-in for expo-av (no Windows implementation exists).
 * Metro maps 'expo-av' here so shared player code bundles unchanged;
 * Etapa 3 replaces the internals with Windows MediaPlayer/WinRT (or libmpv)
 * behind this same JS surface. Until then every call fails explicitly.
 */
const unavailable = () => { throw new Error('Player Windows ainda não implementado (Etapa 3).'); };
export const Audio = {Sound: class { async loadAsync() { unavailable(); } }, setAudioModeAsync: async () => {}};
export const Video = () => null;
export const ResizeMode = {CONTAIN: 'contain', COVER: 'cover', STRETCH: 'stretch'};
export default {Audio, Video, ResizeMode};
