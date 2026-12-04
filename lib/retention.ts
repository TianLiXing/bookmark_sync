import type { RetentionPolicy } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 计算需要删除的快照 id。
 * 组合语义为“交集”：若设了 days，只保留 N 天内的；若设了 count，只保留最新 K 份；
 * 两者都设时，必须同时满足，任一超出即删除。
 */
export function computeRetentionDeletes(
  items: { id: string; createdAt: number }[],
  policy: RetentionPolicy | undefined,
  now = Date.now(),
): string[] {
  const days = policy?.days && policy.days > 0 ? policy.days : null;
  const count = policy?.count && policy.count > 0 ? policy.count : null;
  const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt);
  let survivors = sorted;
  if (days) {
    const cutoff = now - days * DAY_MS;
    survivors = survivors.filter((r) => r.createdAt >= cutoff);
  }
  if (count) {
    survivors = survivors.slice(0, count);
  }
  const keep = new Set(survivors.map((r) => r.id));
  return sorted.filter((r) => !keep.has(r.id)).map((r) => r.id);
}