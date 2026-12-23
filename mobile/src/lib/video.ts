import type { AchievementMedia, OriginalVideo } from './types';

export type Quality = 'auto' | 'original' | '1080p';

export interface VideoCapabilities {
  supportsAv1(width: number, height: number, fps: number, bitrate: number,
    levelIndex: number, bitDepth: number, hdr10: boolean): Promise<boolean>;
}

type Sources = Pick<AchievementMedia, 'url' | 'compatibleUrl' | 'originalVideo'>;

// Only request profiles that the Android module can check. A short 10-bit
// string would leave the source's HDR requirements unknown.
function av1Requirements(video: OriginalVideo) {
  const { codec, width, height, frameRate, bitrate } = video;
  const match = /^av01\.0\.(\d{2})M\.(08|10)(?:\.0\.11[012]\.(01\.01\.01|01\.13\.01|09\.16\.09)\.[01])?$/.exec(codec);
  if (!match || Number(match[1]) > 23 || ![width, height, bitrate].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647) ||
    !Number.isFinite(frameRate) || frameRate <= 0 || frameRate > 240) return null;

  const bitDepth = Number(match[2]);
  const hdr10 = match[3] === '09.16.09';
  if ((bitDepth === 10 && !match[3]) || (hdr10 && bitDepth !== 10)) return null;
  return { levelIndex: Number(match[1]), bitDepth, hdr10 };
}

export function hasAlternative({ url, compatibleUrl }: Sources): boolean {
  return !!compatibleUrl && compatibleUrl !== url;
}

export async function autoQuality(media: Sources, device: VideoCapabilities | null): Promise<'original' | '1080p'> {
  if (!hasAlternative(media)) return 'original';
  if (!device || !media.originalVideo) return '1080p';
  const video = media.originalVideo;
  const requirements = av1Requirements(video);
  if (!requirements) return '1080p';

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const supported = await Promise.race([
      device.supportsAv1(video.width, video.height, video.frameRate, video.bitrate,
        requirements.levelIndex, requirements.bitDepth, requirements.hdr10),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1500); }),
    ]);
    return supported === true ? 'original' : '1080p';
  } catch {
    return '1080p';
  } finally {
    clearTimeout(timer);
  }
}

export function playbackUrl(media: Sources, mode: Quality, automatic: 'original' | '1080p'): string {
  const quality = mode === 'auto' ? automatic : mode;
  return quality === '1080p' && media.compatibleUrl ? media.compatibleUrl : media.url;
}

export function canFallBack(media: Sources, failedUrl: string, mode: Quality): boolean {
  return mode === 'auto' && hasAlternative(media) && failedUrl === media.url;
}
