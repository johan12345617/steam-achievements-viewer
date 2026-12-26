import React, { useCallback, useState } from 'react';
import { Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { crashLog, shareCrashLog } from '../lib/crashes';
import { errorMessage } from '../lib/data';
import { Button, Notice } from './ui';

export default function CrashLogs() {
  const [entries, setEntries] = useState(crashLog.list);
  const [error, setError] = useState<string | null>(null);
  useFocusEffect(useCallback(() => setEntries(crashLog.list()), []));
  if (!entries.length) return <Text className="mb-5 text-base leading-6 text-steam-muted">No crashes recorded on this device.</Text>;
  return <View className="mb-5 gap-3">
    <Text className="text-sm leading-5 text-steam-muted">The crash log stays on this device until you share it. Sign-in tokens and Steam IDs are removed.</Text>
    {error ? <Notice error>{error}</Notice> : null}
    {entries.slice(0, 3).map((entry, index) => <View key={`${entry.time}:${index}`} className="rounded-xl bg-steam-navy p-3">
      <Text className="text-xs text-steam-muted">{new Date(entry.time).toLocaleString()} · {entry.screen}</Text>
      <Text selectable numberOfLines={3} className="mt-1 text-sm leading-5 text-steam-text">{entry.message}</Text>
    </View>)}
    {entries.length > 3 ? <Text className="text-xs text-steam-muted">{entries.length - 3} more in the shared log.</Text> : null}
    <Button secondary icon="share-outline" onPress={() => void shareCrashLog().catch(reason => setError(errorMessage(reason)))}>Share crash log</Button>
    <Button secondary icon="trash-outline" onPress={() => { try { crashLog.clear(); setEntries([]); } catch (reason) { setError(errorMessage(reason)); } }}>Clear crash log</Button>
  </View>;
}
