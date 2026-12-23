import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoQuality, canFallBack, hasAlternative, playbackUrl, type VideoCapabilities } from '../src/lib/video';

const originalVideo = {
  codec: 'av01.0.13M.10.0.110.09.16.09.1',
  width: 3840, height: 2160, frameRate: 60, bitrate: 7931972,
};
const media = { url: 'original.mp4', compatibleUrl: 'copy.mp4', originalVideo };
const capable: VideoCapabilities = { supportsAv1: async () => true };

test('probes the actual 4K60 HDR10 stream and respects the device result', async () => {
  const calls: unknown[][] = [];
  const device: VideoCapabilities = { supportsAv1: async (...args) => { calls.push(args); return true; } };
  assert.equal(await autoQuality(media, device), 'original');
  assert.deepEqual(calls, [[3840, 2160, 60, 7931972, 13, 10, true]]);
  assert.equal(await autoQuality(media, { supportsAv1: async () => false }), '1080p');
});

test('retains fractional frame rates and distinguishes SDR AV1 from HDR10', async () => {
  const calls: unknown[][] = [];
  const device: VideoCapabilities = { supportsAv1: async (...args) => { calls.push(args); return true; } };
  const video = { ...originalVideo, width: 2560, height: 1440, frameRate: 59.94, codec: 'av01.0.12M.08.0.110.01.01.01.0' };
  assert.equal(await autoQuality({ ...media, originalVideo: video }, device), 'original');
  assert.deepEqual(calls, [[2560, 1440, 59.94, 7931972, 12, 8, false]]);
});

test('chooses the compatible copy on absent, invalid or unsupported descriptions', async () => {
  assert.equal(await autoQuality({ ...media, originalVideo: undefined }, capable), '1080p');
  for (const partial of [
    { codec: 'avc1.640028' }, { codec: 'av01.0.13M.10' }, { codec: 'av01.0.13M.08.0.110.09.16.09.1' },
    { codec: 'av01.0.13M.10.0.110.09.18.09.1' }, { codec: 'av01.0.25M.08' }, { width: -1 },
    { frameRate: NaN }, { bitrate: Infinity }, { height: 2160.5 },
  ]) {
    assert.equal(await autoQuality({ ...media, originalVideo: { ...originalVideo, ...partial } }, capable), '1080p');
  }
});

test('chooses 1080p if the native module is missing, throws or fails to answer', async () => {
  assert.equal(await autoQuality(media, null), '1080p');
  assert.equal(await autoQuality(media, { supportsAv1: async () => { throw new Error('unavailable'); } }), '1080p');
  assert.equal(await autoQuality(media, { supportsAv1: () => new Promise(() => {}) }), '1080p');
});

test('a legacy video with one URL remains playable without probing the device', async () => {
  for (const compatibleUrl of [undefined, '', media.url]) {
    const item = { ...media, compatibleUrl };
    assert.equal(hasAlternative(item), false);
    assert.equal(await autoQuality(item, { supportsAv1: async () => false }), 'original');
    assert.equal(playbackUrl(item, 'auto', 'original'), item.url);
    assert.equal(canFallBack(item, item.url, 'auto'), false);
  }
});

test('manual choices override Auto and only Auto can switch once on an error', () => {
  assert.equal(playbackUrl(media, 'auto', 'original'), media.url);
  assert.equal(playbackUrl(media, 'auto', '1080p'), media.compatibleUrl);
  assert.equal(playbackUrl(media, '1080p', 'original'), media.compatibleUrl);
  assert.equal(playbackUrl(media, 'original', '1080p'), media.url);
  assert.equal(canFallBack(media, media.url, 'auto'), true);
  assert.equal(canFallBack(media, media.compatibleUrl, 'auto'), false);
  assert.equal(canFallBack(media, media.url, 'original'), false);
});
