import type { Achievement, Dashboard, GameDetail } from './types';

/** Steam sends global percentages as strings ("73.9"); the screens format and sort them as numbers. */
export function percentValue(value: unknown): number | null {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

const normalizeAchievement = (achievement: Achievement): Achievement =>
  ({ ...achievement, globalPercent: percentValue(achievement.globalPercent) });

export const normalizeGameDetail = (detail: GameDetail): GameDetail =>
  ({ ...detail, achievements: detail.achievements.map(normalizeAchievement) });

export const normalizeDashboard = (dashboard: Dashboard): Dashboard => ({
  ...dashboard,
  recentUnlocks: dashboard.recentUnlocks.map(unlock => ({ ...unlock, achievement: normalizeAchievement(unlock.achievement) })),
  rarestAchievement: dashboard.rarestAchievement && normalizeAchievement(dashboard.rarestAchievement),
});
