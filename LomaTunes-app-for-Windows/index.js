/**
 * LomaTunes Windows entry point.
 * Shared application code is imported from ../LomaTunes-app-for-Android/src
 * through Metro watchFolders (see metro.config.js); nothing is duplicated.
 */
import {AppRegistry} from 'react-native';
import App from './src/App';
import {name as appName} from './app.json';

AppRegistry.registerComponent(appName, () => App);
