import { Platform, Share } from 'react-native';
import Constants from 'expo-constants';
import { File, Paths } from 'expo-file-system';
import { createCrashLog, formatReport, type CrashStore } from './crashLog';

function fileStore(): CrashStore {
  const file = new File(Paths.document, 'crash-log.json');
  return { read: () => file.exists ? file.textSync() : null, write: text => file.write(text) };
}
function memoryStore(): CrashStore {
  let saved: string | null = null;
  return { read: () => saved, write: text => { saved = text; } };
}

export const crashLog = createCrashLog(Platform.OS === 'web' ? memoryStore() : fileStore());

let screen = 'Startup';
export const currentScreen = (): string => screen;
export const setCurrentScreen = (name: string): void => { screen = name; };

function deviceLabel(): string {
  const config = Constants.expoConfig;
  const app = `${config?.name ?? 'App'} ${config?.version ?? '?'} (${config?.android?.versionCode ?? '?'})`;
  return Platform.OS === 'android'
    ? `${app} · Android ${Platform.constants.Release} (API ${Platform.Version}) · ${Platform.constants.Manufacturer} ${Platform.constants.Model}`
    : `${app} · ${Platform.OS} ${Platform.Version}`;
}

export const shareCrashLog = async (): Promise<void> => {
  await Share.share({ title: 'Crash log', message: formatReport(deviceLabel(), crashLog.list()) });
};

// Errors outside rendering (events, timers) never reach an error boundary. Save them, then
// let React Native handle them as before. index.ts loads this file ahead of the app.
if (Platform.OS !== 'web') {
  const previous = ErrorUtils.getGlobalHandler();
  ErrorUtils.setGlobalHandler((error, isFatal) => {
    crashLog.add(isFatal ? 'fatal' : 'error', error, screen);
    previous(error, isFatal);
  });
}
