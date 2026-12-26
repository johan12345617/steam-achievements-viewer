import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { crashLog, currentScreen, shareCrashLog } from '../lib/crashes';
import { errorMessage } from '../lib/data';
import { Button, Notice, PageTitle, Screen } from './ui';

/** Logs a rendering error and shows a way back, instead of closing the app. */
export default class CrashBoundary extends Component<{ children: ReactNode; screen?: string }, { failure: string | null }> {
  state = { failure: null };
  static getDerivedStateFromError(error: unknown) { return { failure: errorMessage(error) }; }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    crashLog.add('render', error, this.props.screen ?? currentScreen(), info.componentStack);
  }
  render() {
    if (this.state.failure === null) return this.props.children;
    return <Screen bottom><ScrollView className="flex-1"><View className="mx-auto w-full max-w-3xl gap-3 p-5">
      <PageTitle title="This screen stopped working" subtitle="The details were saved in the crash log on this device. You can also find them later in Account." />
      <Notice error>{this.state.failure}</Notice>
      <Button icon="refresh" onPress={() => this.setState({ failure: null })}>Try again</Button>
      <Button secondary icon="share-outline" onPress={() => void shareCrashLog().catch(() => { /* Share sheet unavailable. */ })}>Share crash log</Button>
    </View></ScrollView></Screen>;
  }
}
