import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCrashLog, formatCrash, formatReport, MAX_ENTRIES, redact } from '../src/lib/crashLog';

function memoryLog(initial: string | null = null) {
  let saved = initial;
  return createCrashLog({ read: () => saved, write: text => { saved = text; } });
}

test('keeps the newest crashes first, with the screen, stack and component stack', () => {
  const log = memoryLog();
  log.add('fatal', new TypeError('undefined is not a function'), 'Library');
  log.add('render', new Error('second'), 'Progress', '\n    at DashboardScreen');
  const [latest, first] = log.list();
  assert.equal(latest.componentStack, 'at DashboardScreen');
  assert.deepEqual([first.kind, first.screen, first.message], ['fatal', 'Library', 'TypeError: undefined is not a function']);
  assert.match(first.stack, /crashLog\.test/);
  const report = formatReport('App 1.0.0', log.list());
  assert.ok(report.startsWith('App 1.0.0'));
  assert.ok(report.indexOf('second') < report.indexOf('undefined is not a function'));
});

test('limits stored entries and very long stacks', () => {
  const log = memoryLog();
  const error = new Error('big');
  error.stack = 'x'.repeat(100_000);
  for (let i = 0; i < MAX_ENTRIES + 5; i++) log.add('error', error, 'Progress');
  assert.equal(log.list().length, MAX_ENTRIES);
  assert.ok(log.list()[0].stack.length <= 6000);
});

test('removes login codes, tokens, signed links and Steam IDs', () => {
  assert.equal(redact('steamachievements://auth/callback?code=abc&state=def failed'), 'steamachievements://auth/callback?<redacted> failed');
  assert.equal(redact('GET https://r2.example/clip.mp4?X-Amz-Signature=abc'), 'GET https://r2.example/clip.mp4?<redacted>');
  assert.equal(redact('Authorization: Bearer abc.def'), 'Authorization: Bearer <redacted>');
  assert.equal(redact('/steam/dashboard/76561198000000001'), '/steam/dashboard/<steam-id>');
  // Stack positions are what make a log useful.
  const frame = 'at DashboardScreen (address at index.android.bundle:1:1028903)';
  assert.equal(redact(frame), frame);
});

test('survives a damaged log, a failing disk and thrown non-errors', () => {
  assert.deepEqual(memoryLog('{broken').list(), []);
  const failing = createCrashLog({ read: () => { throw new Error('disk'); }, write: () => { throw new Error('disk'); } });
  assert.equal(failing.add('fatal', 'plain text', 'Progress').message, 'plain text');
});

test('shared text states the message once and keeps the time readable by metro-symbolicate', () => {
  const entry = { time: '2026-12-25T23:08:53.434Z', kind: 'render', screen: 'Progress', message: 'TypeError: x', stack: 'TypeError: x\n    at A' } as const;
  assert.equal(formatCrash(entry), '[2026-12-25 23.08.53 UTC] render on Progress\nTypeError: x\n    at A');
  assert.equal(formatCrash({ ...entry, stack: '' }), '[2026-12-25 23.08.53 UTC] render on Progress\nTypeError: x');
});

test('clear removes every entry', () => {
  const log = memoryLog();
  log.add('error', new Error('x'), 'Progress');
  log.clear();
  assert.deepEqual(log.list(), []);
});
