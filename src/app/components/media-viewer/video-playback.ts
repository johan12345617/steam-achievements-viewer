import { computed, signal } from '@angular/core';
import { Observable, catchError, defer, map, of, timeout } from 'rxjs';
import { AchievementMedia } from '../../models/steam.models';

type Quality = 'auto' | 'original' | '1080p';
const av1Codec = /^av01\.[0-2]\.\d{2}[MH]\.(?:08|10|12)(?:\.[01]\.[01][01][0-3]\.(\d{2})\.(\d{2})\.\d{2}\.[01])?$/;

// Probe the encoded stream, including its level, bit depth and HDR characteristics.
// A browser can support AV1 at 1080p and still struggle at 4K60.
function canDecodeOriginal(item: AchievementMedia): Observable<boolean> {
  const info = item.originalVideo;
  if (!info || typeof info.codec !== 'string') return of(false);
  const { codec, width, height, frameRate, bitrate } = info;
  const match = av1Codec.exec(codec);
  if (!match || ![width, height, bitrate].every(v => Number.isSafeInteger(v) && v > 0)
    || !Number.isFinite(frameRate) || frameRate <= 0) {
    return of(false);
  }

  const video: VideoConfiguration = {
    contentType: `${item.contentType || 'video/mp4'}; codecs="${codec}"`,
    width, height, framerate: frameRate, bitrate,
  };
  const [, primaries, transfer] = match;
  if (primaries === '09') video.colorGamut = 'rec2020';
  if (transfer === '16') video.transferFunction = 'pq';
  if (transfer === '18') video.transferFunction = 'hlg';

  return defer(() => navigator.mediaCapabilities.decodingInfo({ type: 'file', video })).pipe(
    timeout(750),
    map(result => result.supported === true && result.smooth === true && result.powerEfficient === true),
    catchError(() => of(false)),
  );
}

export function resolveVideo(item: AchievementMedia): Observable<VideoPlayback | null> {
  if (item.type !== 'video') return of(null);
  const compatible = item.compatibleUrl;
  if (!compatible || compatible === item.url) return of(new VideoPlayback(item, item.url));
  return canDecodeOriginal(item).pipe(
    map(smooth => new VideoPlayback(item, smooth ? item.url : compatible)),
  );
}

export class VideoPlayback {
  readonly quality = signal<Quality>('auto');
  readonly hasAlternative = !!this.item.compatibleUrl && this.item.compatibleUrl !== this.item.url;
  private readonly autoUrl = signal(this.initialUrl);
  readonly autoLabel = computed(() => this.quality() !== 'auto' ? 'Auto'
    : this.autoUrl() === this.item.url ? 'Auto · Original' : 'Auto · 1080p');
  readonly url = computed(() => {
    switch (this.quality()) {
      case 'auto': return this.autoUrl();
      case 'original': return this.item.url;
      case '1080p': return this.item.compatibleUrl || this.item.url;
    }
  });
  readonly canFallBack = computed(() => this.hasAlternative
    && this.quality() === 'auto' && this.url() === this.item.url);
  autoplay = true;
  private resumeAt = 0;

  constructor(readonly item: AchievementMedia, private readonly initialUrl: string) {}

  select(quality: string, video?: HTMLVideoElement): void {
    if (quality !== 'auto' && quality !== 'original' && quality !== '1080p') return;
    const previous = this.url();
    this.quality.set(quality);
    if (video && previous !== this.url()) this.rememberPosition(video);
  }

  fallBack(video: HTMLVideoElement): void {
    if (!this.canFallBack() || !this.item.compatibleUrl) return;
    this.rememberPosition(video);
    this.autoUrl.set(this.item.compatibleUrl);
  }

  private rememberPosition(video: HTMLVideoElement): void {
    this.resumeAt = video.currentTime;
    this.autoplay = !video.paused || !!video.error;
  }

  onMetadata(video: HTMLVideoElement): void {
    if (this.resumeAt > 0) video.currentTime = this.resumeAt;
    this.resumeAt = 0;
  }
}

// Check successive windows of roughly a second, ignoring pauses and seeks.
// MediaCapabilities can optimistically report smooth playback on a new device.
export function watchFrameDrops(video: HTMLVideoElement, fps: number, onDrops: () => void): () => void {
  if (typeof video.getVideoPlaybackQuality !== 'function') return () => {};
  let previous = video.getVideoPlaybackQuality();
  let slowWindows = 0;
  const reset = () => {
    previous = video.getVideoPlaybackQuality();
    slowWindows = 0;
  };
  const sample = () => {
    if (video.paused || video.seeking || document.hidden) return reset();
    const current = video.getVideoPlaybackQuality();
    const frames = current.totalVideoFrames - previous.totalVideoFrames;
    if (frames < 0) return reset();
    if (frames < fps) return;
    const dropped = current.droppedVideoFrames - previous.droppedVideoFrames;
    previous = current;
    slowWindows = dropped / frames >= 0.1 ? slowWindows + 1 : 0;
    if (slowWindows === 2) onDrops();
  };
  video.addEventListener('timeupdate', sample);
  video.addEventListener('seeking', reset);
  video.addEventListener('pause', reset);
  document.addEventListener('visibilitychange', reset);
  return () => {
    video.removeEventListener('timeupdate', sample);
    video.removeEventListener('seeking', reset);
    video.removeEventListener('pause', reset);
    document.removeEventListener('visibilitychange', reset);
  };
}
