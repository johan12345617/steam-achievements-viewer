import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { AchievementMedia } from '../../models/steam.models';
import { MediaViewerComponent } from './media-viewer.component';
import { resolveVideo, VideoPlayback, watchFrameDrops } from './video-playback';

const originalVideo = {
  codec: 'av01.0.13M.10.0.110.09.16.09.1', width: 3840, height: 2160, frameRate: 60, bitrate: 7931972,
};
const clip = {
  id: 'clip', achievementApiName: 'Voyager', appId: 1, type: 'video', uploadedAt: new Date(),
  url: '/original.mp4', compatibleUrl: '/1080.mp4', originalVideo,
} satisfies AchievementMedia;
const capable = { supported: true, smooth: true, powerEfficient: true };

describe('Automatic video quality', () => {
  it('checks the full original stream before choosing AV1', async () => {
    const probe = spyOn(navigator.mediaCapabilities, 'decodingInfo').and.resolveTo(capable);
    const selection = await firstValueFrom(resolveVideo(clip));
    expect(probe).toHaveBeenCalledOnceWith({
      type: 'file',
      video: {
        contentType: 'video/mp4; codecs="av01.0.13M.10.0.110.09.16.09.1"',
        width: 3840, height: 2160, framerate: 60, bitrate: 7931972,
        colorGamut: 'rec2020', transferFunction: 'pq',
      },
    });
    expect(selection?.url()).toBe(clip.url);
  });

  for (const key of ['supported', 'smooth', 'powerEfficient']) {
    it('chooses 1080p when the browser reports ' + key + ' is false', async () => {
      spyOn(navigator.mediaCapabilities, 'decodingInfo').and.resolveTo({ ...capable, [key]: false });
      expect((await firstValueFrom(resolveVideo(clip)))?.url()).toBe(clip.compatibleUrl);
    });
  }

  it('avoids probing incomplete metadata, images and original-only media', async () => {
    const probe = spyOn(navigator.mediaCapabilities, 'decodingInfo');
    const missing = { ...clip, originalVideo: undefined };
    const invalid = { ...clip, originalVideo: { ...originalVideo, bitrate: 0 } };
    const unknown = { ...clip, originalVideo: { ...originalVideo, codec: 'av1' } };
    const legacy = { ...clip, compatibleUrl: undefined };
    expect((await firstValueFrom(resolveVideo(missing)))?.url()).toBe(clip.compatibleUrl);
    expect((await firstValueFrom(resolveVideo(invalid)))?.url()).toBe(clip.compatibleUrl);
    expect((await firstValueFrom(resolveVideo(unknown)))?.url()).toBe(clip.compatibleUrl);
    expect((await firstValueFrom(resolveVideo(legacy)))?.url()).toBe(clip.url);
    expect(await firstValueFrom(resolveVideo({ ...clip, type: 'image' }))).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('handles unavailable or rejected capability checks', async () => {
    const probe = spyOn(navigator.mediaCapabilities, 'decodingInfo').and.rejectWith(new TypeError());
    expect((await firstValueFrom(resolveVideo(clip)))?.url()).toBe(clip.compatibleUrl);
    probe.and.throwError('API unavailable');
    expect((await firstValueFrom(resolveVideo(clip)))?.url()).toBe(clip.compatibleUrl);
  });

  it('limits how long an unresponsive capability check can delay playback', fakeAsync(() => {
    spyOn(navigator.mediaCapabilities, 'decodingInfo').and.returnValue(new Promise(() => {}));
    const urls: string[] = [];
    resolveVideo(clip).subscribe(value => urls.push(value!.url()));
    expect(urls).toEqual([]);
    tick(750);
    expect(urls).toEqual(['/1080.mp4']);
  }));

  it('remembers a failed automatic choice without overriding a manual selection', () => {
    const playback = new VideoPlayback(clip, clip.url);
    const video = document.createElement('video');
    video.currentTime = 7;
    playback.fallBack(video);
    expect(playback.url()).toBe(clip.compatibleUrl);
    expect(playback.canFallBack()).toBeFalse();
    video.currentTime = 0;
    playback.onMetadata(video);
    expect(video.currentTime).toBe(7);
    expect(playback.autoplay).toBeFalse();
    playback.select('original', video);
    playback.fallBack(video);
    expect(playback.url()).toBe(clip.url);
    playback.select('auto', video);
    expect(playback.url()).toBe(clip.compatibleUrl);
  });

  it('requires sustained drops, resets on seek and stops monitoring on cleanup', () => {
    const video = document.createElement('video');
    spyOnProperty(video, 'paused').and.returnValue(false);
    spyOnProperty(document, 'hidden').and.returnValue(false);
    const stats = spyOn(video, 'getVideoPlaybackQuality').and.callThrough();
    const onDrops = jasmine.createSpy('onDrops');
    const stop = watchFrameDrops(video, 60, onDrops);
    const sample = (frames: number, drops: number) => {
      stats.and.returnValue({ creationTime: 0, totalVideoFrames: frames, droppedVideoFrames: drops, corruptedVideoFrames: 0 });
      video.dispatchEvent(new Event('timeupdate'));
    };

    sample(60, 20);
    sample(120, 20);
    sample(180, 40);
    video.dispatchEvent(new Event('seeking'));
    sample(240, 60);
    expect(onDrops).not.toHaveBeenCalled();
    sample(300, 80);
    expect(onDrops).toHaveBeenCalledTimes(1);
    stop();
    stats.calls.reset();
    sample(360, 100);
    expect(stats).not.toHaveBeenCalled();
  });
});

describe('Achievement media viewer', () => {
  function openViewer(media: AchievementMedia[]) {
    const fixture = TestBed.createComponent(MediaViewerComponent);
    fixture.componentRef.setInput('media', media);
    fixture.autoDetectChanges();
    return fixture;
  }

  it('assigns only the selected source, falls back once on error and allows manual switching', async () => {
    spyOn(navigator.mediaCapabilities, 'decodingInfo').and.resolveTo(capable);
    const source = spyOnProperty(HTMLMediaElement.prototype, 'src', 'set');
    const fixture = openViewer([clip]);
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    const video = root.querySelector('video')!;
    const picker = root.querySelector('select')!;
    expect(source).toHaveBeenCalledOnceWith(clip.url);
    video.dispatchEvent(new Event('error'));
    await fixture.whenStable();
    expect(source.calls.mostRecent().args[0]).toBe(clip.compatibleUrl);
    video.dispatchEvent(new Event('error'));
    await fixture.whenStable();
    expect(source).toHaveBeenCalledTimes(2);
    picker.value = 'original';
    picker.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    expect(source.calls.mostRecent().args[0]).toBe(clip.url);
  });

  it('continues playback at the same timestamp when real frame delivery contradicts the probe', async () => {
    spyOn(navigator.mediaCapabilities, 'decodingInfo').and.resolveTo(capable);
    const source = spyOnProperty(HTMLMediaElement.prototype, 'src', 'set');
    spyOnProperty(HTMLMediaElement.prototype, 'paused').and.returnValue(false);
    spyOnProperty(document, 'hidden').and.returnValue(false);
    const stats = spyOn(HTMLVideoElement.prototype, 'getVideoPlaybackQuality').and.callThrough();
    const fixture = openViewer([clip]);
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    const video = root.querySelector('video')!;
    video.currentTime = 12;
    for (const second of [1, 2]) {
      stats.and.returnValue({
        totalVideoFrames: 60 * second, droppedVideoFrames: 12 * second, creationTime: 0, corruptedVideoFrames: 0,
      });
      video.dispatchEvent(new Event('timeupdate'));
    }
    await fixture.whenStable();
    expect(source.calls.allArgs()).toEqual([[clip.url], [clip.compatibleUrl]]);
    video.currentTime = 0;
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(video.currentTime).toBe(12);
    expect(video.autoplay).toBeTrue();
    expect(root.querySelector('select')!.selectedOptions[0].text).toBe('Auto · 1080p');
  });

  it('ignores a late probe after moving to a different video', fakeAsync(() => {
    let finish!: (result: MediaCapabilitiesDecodingInfo) => void;
    spyOn(navigator.mediaCapabilities, 'decodingInfo').and.returnValue(new Promise(resolve => finish = resolve));
    const source = spyOnProperty(HTMLMediaElement.prototype, 'src', 'set');
    const legacy = { ...clip, id: 'legacy', url: '/legacy.mp4', compatibleUrl: undefined };
    const fixture = openViewer([clip, legacy]);
    tick();
    expect(source).not.toHaveBeenCalled();
    const root: HTMLElement = fixture.nativeElement;
    root.querySelector<HTMLButtonElement>('button[title^="Next"]')!.click();
    tick();
    finish(capable);
    tick();
    expect(source).toHaveBeenCalledOnceWith(legacy.url);
    expect(root.querySelector('select')).toBeNull();
  }));
});
