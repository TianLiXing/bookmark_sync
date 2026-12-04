import { describe, it, expect } from 'vitest';
import { computeRetentionDeletes } from '../lib/retention';

const DAY = 24 * 60 * 60 * 1000;

describe('computeRetentionDeletes（保留策略：交集）', () => {
  it('仅按天', () => {
    const now = 10 * DAY;
    const items = [
      { id: 'a', createdAt: now - 1 * DAY },
      { id: 'b', createdAt: now - 10 * DAY },
    ];
    expect(computeRetentionDeletes(items, { days: 7 }, now)).toEqual(['b']);
  });

  it('仅按份数', () => {
    const items = [
      { id: 'a', createdAt: 3 },
      { id: 'b', createdAt: 2 },
      { id: 'c', createdAt: 1 },
    ];
    expect(computeRetentionDeletes(items, { count: 2 }, 100).sort()).toEqual(['c']);
  });

  it('天 + 份数取交集', () => {
    const now = 10 * DAY;
    const items = [
      { id: 'old', createdAt: now - 8 * DAY },
      { id: 'r1', createdAt: now - 1 * DAY },
      { id: 'r2', createdAt: now - 2 * DAY },
      { id: 'r3', createdAt: now - 3 * DAY },
    ];
    expect(computeRetentionDeletes(items, { days: 7, count: 2 }, now).sort()).toEqual([
      'old',
      'r3',
    ]);
  });

  it('不限制时全部保留', () => {
    expect(computeRetentionDeletes([{ id: 'a', createdAt: 1 }], {})).toEqual([]);
  });
});