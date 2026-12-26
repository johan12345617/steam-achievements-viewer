export type CrashKind = 'render' | 'fatal' | 'error';

export interface CrashEntry {
  time: string;
  kind: CrashKind;
  screen: string;
  message: string;
  stack: string;
  componentStack?: string;
}

export interface CrashStore { read: () => string | null; write: (text: string) => void }

export const MAX_ENTRIES = 10;
const MAX_STACK = 6000;

/** Logs are meant to be shared, so drop query strings, bearer tokens and Steam IDs. */
export const redact = (text: string): string => text
  .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#][^\s)"']*/gi, '$1?<redacted>')
  .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
  .replace(/\b7656\d{13}\b/g, '<steam-id>');

const clean = (text: string): string => redact(text).slice(0, MAX_STACK);

export function createCrashLog(store: CrashStore) {
  function list(): CrashEntry[] {
    try {
      const saved: unknown = JSON.parse(store.read() ?? '[]');
      return Array.isArray(saved) ? saved as CrashEntry[] : [];
    } catch { return []; }
  }
  return {
    list,
    /** Synchronous: after a fatal error, Android ends the process as soon as the handler returns. */
    add(kind: CrashKind, error: unknown, screen: string, componentStack?: string | null): CrashEntry {
      const known = error instanceof Error;
      const entry: CrashEntry = {
        time: new Date().toISOString(),
        kind,
        screen,
        message: clean(known ? `${error.name}: ${error.message}` : String(error)),
        stack: clean(known ? error.stack ?? '' : ''),
        ...(componentStack ? { componentStack: clean(componentStack.trim()) } : {}),
      };
      // A logger must never cause a second crash.
      try { store.write(JSON.stringify([entry, ...list()].slice(0, MAX_ENTRIES))); } catch { /* Logcat still has it. */ }
      return entry;
    },
    clear() { store.write('[]'); },
  };
}

// No colons in the time: metro-symbolicate would read 23:08:53 as a file position.
const timeLabel = (time: string): string => time.replace('T', ' ').replace(/:/g, '.').replace(/\.\d{3}Z$/, ' UTC');

export const formatCrash = (entry: CrashEntry): string => [
  `[${timeLabel(entry.time)}] ${entry.kind} on ${entry.screen}`,
  ...(entry.stack.startsWith(entry.message) ? [] : [entry.message]),
  entry.stack,
  ...(entry.componentStack ? ['Component stack:', entry.componentStack] : []),
].filter(Boolean).join('\n');

export const formatReport = (device: string, entries: CrashEntry[]): string =>
  [device, ...entries.map(formatCrash)].join('\n\n');
