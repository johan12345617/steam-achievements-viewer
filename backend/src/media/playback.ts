import { BadRequestException } from '@nestjs/common';
import type { _Object } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';

export const PLAYBACK_VERSION = 'h264-1080p-v1';
export const MAX_VIDEO_SIZE = 100 * 1024 * 1024;

export function playbackConfig(account: string, bucket: string) {
  return {
    version: PLAYBACK_VERSION,
    storageId: createHash('sha256').update(account + '/' + bucket).digest('hex'),
  };
}

export interface OriginalVideo {
  codec: string;
  width: number;
  height: number;
  frameRate: number;
  bitrate: number;
}

export interface CompatibleUpload {
  compatibleToken: string;
  sourceETag: string;
  sizeBytes: number;
  originalVideo?: OriginalVideo;
}

export function normalizeETag(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const tag = value.replace(/^"(.+)"$/, '$1').toLowerCase();
  return /^[a-f0-9]{32}(?:-[1-9]\d{0,4})?$/.test(tag) ? tag : undefined;
}

function validateVideo(source: OriginalVideo): OriginalVideo {
  const { codec, width, height, frameRate, bitrate } = source ?? {};
  const integer = (value: number, max: number) => Number.isInteger(value) && value > 0 && value <= max;
  if (
    typeof codec !== 'string' ||
    !/^av01\.[0-2]\.\d{2}[MH]\.(?:08|10|12)(?:\.[01]\.[01][01][0-3]\.\d{2}\.\d{2}\.\d{2}\.[01])?$/.test(codec) ||
    !integer(width, 16384) || !integer(height, 16384) ||
    !Number.isFinite(frameRate) || frameRate <= 0 || frameRate > 1000 ||
    !integer(bitrate, 2_000_000_000)
  ) {
    throw new BadRequestException('Invalid original AV1 video description');
  }
  return { codec, width, height, frameRate, bitrate };
}

// Keep copies outside media/ so even an older viewer only lists the original.
export function playbackPrefix(originalKey: string): string {
  const index = originalKey.lastIndexOf('/media/');
  if (index < 0 || !/^[^/]+\.(mp4|mov|webm)$/i.test(originalKey.slice(index + 7))) {
    throw new BadRequestException('Expected an original video');
  }
  return originalKey.slice(0, index) + '/playback/' + originalKey.slice(index + 7) + '/';
}

// ListObjectsV2 does not include custom metadata. Put the small, validated
// stream description in the key to avoid a HEAD request per achievement.
export function playbackKey(originalKey: string, etag: string, video?: OriginalVideo): string {
  const tag = normalizeETag(etag);
  if (!tag) throw new BadRequestException('Invalid original video ETag');
  const info = video === undefined ? '' : '.' + Buffer.from(JSON.stringify(validateVideo(video))).toString('base64url');
  return playbackPrefix(originalKey) + tag + '/' + PLAYBACK_VERSION + info + '.mp4';
}

export function findPlayback(original: _Object, objects: _Object[]): { compatibleUrl: string; originalVideo?: OriginalVideo } | undefined {
  const tag = normalizeETag(original.ETag);
  if (!tag || !original.Key) return undefined;
  const prefix = playbackPrefix(original.Key) + tag + '/' + PLAYBACK_VERSION;
  for (const object of objects) {
    if (!object.Key?.startsWith(prefix) || !object.Size || object.Size > MAX_VIDEO_SIZE) continue;
    const suffix = object.Key.slice(prefix.length);
    if (suffix === '.mp4') return { compatibleUrl: object.Key };
    const info = suffix.match(/^\.([a-zA-Z0-9_-]{1,512})\.mp4$/);
    if (!info) continue;
    try {
      const originalVideo = validateVideo(JSON.parse(Buffer.from(info[1], 'base64url').toString('utf8')));
      return { compatibleUrl: object.Key, originalVideo };
    } catch {
      // Ignore malformed objects without making the rest of the game unavailable.
    }
  }
  return undefined;
}
