import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { cssInterop } from 'nativewind';
import { Chips, LoadError } from './ui';
import type { AchievementMedia } from '../lib/types';
import { autoQuality, canFallBack, hasAlternative, playbackUrl, type Quality, type VideoCapabilities } from '../lib/video';

cssInterop(VideoView, { className: 'style' });
const StyledVideoView = VideoView as React.ComponentType<React.ComponentProps<typeof VideoView> & { className?: string }>;
const device = requireOptionalNativeModule<VideoCapabilities>('VideoCapabilities');

export function AchievementVideo({ media }: { media: AchievementMedia }) {
  const [automatic, setAutomatic] = useState<'original' | '1080p' | null>(null);
  const [mode, setMode] = useState<Quality>('auto');
  const [failed, setFailed] = useState(false);
  const resume = useRef({ seconds: 0, playing: false });

  // Do not start a 4K download before the capability check resolves.
  useEffect(() => {
    let active = true;
    autoQuality(media, device).then(result => { if (active) setAutomatic(result); });
    return () => { active = false; };
  }, [media]);

  const uri = automatic && !failed ? playbackUrl(media, mode, automatic) : null;
  const player = useVideoPlayer(uri, instance => {
    if (!uri) return;
    if (resume.current.seconds > 0) instance.currentTime = resume.current.seconds;
    if (resume.current.playing) instance.play();
  });

  useEffect(() => {
    if (!uri) return;
    function handleError() {
      if (uri && canFallBack(media, uri, mode)) {
        resume.current.seconds = player.currentTime;
        setAutomatic('1080p');
      } else {
        setFailed(true);
      }
    }
    const status = player.addListener('statusChange', event => {
      if (event.status === 'error') handleError();
    });
    const playing = player.addListener('playingChange', event => {
      if (player.status === 'readyToPlay') resume.current.playing = event.isPlaying;
    });
    if (player.status === 'error') handleError();
    return () => { status.remove(); playing.remove(); };
  }, [media, uri, player, mode]);

  function choose(next: Quality) {
    resume.current = { seconds: player.currentTime, playing: player.playing };
    setFailed(false);
    setMode(next);
  }

  if (!automatic) return <ActivityIndicator className="flex-1" accessibilityLabel="Checking playback support" />;
  return <>
    <View className="flex-1 justify-center">
      {failed ? <LoadError message="Couldn’t play this video." onRetry={() => setFailed(false)} />
        : <StyledVideoView player={player} nativeControls fullscreenOptions={{ enable: true }} contentFit="contain" className="h-full w-full" />}
    </View>
    {hasAlternative(media) ? <View className="px-3 pt-3">
      <Chips<Quality> value={mode} onChange={choose} options={[
        { value: 'auto', label: automatic === 'original' ? 'Auto · Original' : 'Auto · 1080p' },
        { value: 'original', label: 'Original' },
        { value: '1080p', label: '1080p' },
      ]} />
    </View> : null}
  </>;
}
