import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDashboard, normalizeGameDetail, percentValue } from '../src/lib/achievements';
import type { Achievement, Dashboard } from '../src/lib/types';

// Steam's live API returns the percentage as a string, whatever the declared type says.
const achievement = (globalPercent: unknown): Achievement => ({
  apiName: 'ACH', displayName: 'Name', description: '', icon: '', iconGray: '',
  achieved: true, unlockTime: 1, hidden: false, globalPercent: globalPercent as number | null,
});
const game = { appid: 620, name: 'Portal 2', playtime_forever: 1 };

test('converts Steam percentage strings and rejects unusable values', () => {
  assert.equal(percentValue('73.9'), 73.9);
  assert.equal(percentValue('0.0'), 0);
  assert.equal(percentValue(12.5), 12.5);
  for (const value of ['', ' ', 'n/a', null, undefined, NaN, Infinity, {}]) assert.equal(percentValue(value), null);
});

test('a live dashboard with string percentages can be formatted', () => {
  const dashboard = normalizeDashboard({
    totalGames: 1, totalAchievements: 1, unlockedAchievements: 1, topGamesWithStats: [],
    recentUnlocks: [{ achievement: achievement('64.6'), game, unlockedAt: 1 }],
    rarestAchievement: achievement('10.0'), rarestAchievementGame: game,
  } satisfies Dashboard);
  assert.equal(dashboard.rarestAchievement?.globalPercent?.toFixed(1), '10.0');
  assert.equal(dashboard.recentUnlocks[0].achievement.globalPercent?.toFixed(1), '64.6');
});

test('an empty dashboard keeps its missing rarest achievement', () => {
  const dashboard = normalizeDashboard({
    totalGames: 0, totalAchievements: 0, unlockedAchievements: 0, topGamesWithStats: [],
    recentUnlocks: [], rarestAchievement: null, rarestAchievementGame: null,
  });
  assert.equal(dashboard.rarestAchievement, null);
});

test('game details keep missing percentages as null', () => {
  const detail = normalizeGameDetail({ gameName: 'Portal 2', achievements: [achievement('9.1'), achievement(null)] });
  assert.deepEqual(detail.achievements.map(a => a.globalPercent), [9.1, null]);
});
