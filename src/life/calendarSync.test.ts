import { describe, expect, it } from 'vitest';
import { needsPeriodSync, needsTrainingSync } from './calendarSync';

describe('BonFit 打开时使用已保存的日历与运动计划', () => {
  const saved = { year: 2026, connected: true, syncedAt: '2020-01-01T00:00:00Z', tasks: [], completions: [] };
  it('已同步的空记录也有效，超过五分钟不自动重新同步', () => {
    expect(needsPeriodSync('fit', saved)).toBe(false);
    expect(needsTrainingSync('fit', saved, false)).toBe(false);
    expect(needsTrainingSync('fit', saved, true)).toBe(true);
  });
  it('仅在已连接但缺快照时自动补取', () => {
    const missing = { ...saved, syncedAt: null };
    expect(needsPeriodSync('fit', missing)).toBe(true);
    expect(needsTrainingSync('fit', missing, false)).toBe(true);
    expect(needsPeriodSync('fit', { ...missing, connected: false })).toBe(false);
    expect(needsTrainingSync('fit', { ...missing, connected: false }, false)).toBe(false);
  });
  it('保留其他页面的同步策略', () => {
    expect(needsPeriodSync('well', saved)).toBe(true);
    expect(needsPeriodSync('done', saved)).toBe(false);
    expect(needsTrainingSync('log', saved, false)).toBe(true);
  });
});
