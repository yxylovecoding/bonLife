import { describe, expect, it } from 'vitest';
import { alignBudgetSwingDate, alignBudgetSwingsToWindow, budgetCalendarTags, budgetSwingDateBounds, budgetSwingsForWindow, normalizeBudgetSwings, rollBudgetMonths } from './budget';
import type { BudgetSwing, DailyTag } from '../models/types';
import { resolveAllIncomeForMonth } from '../utils/payroll';
import { dailyLivingAmount } from '../utils/cityLiving';

describe('三个月预算', () => {
  it('本月剩余结余依次进入次月、后月，保留分位且不修改原始收支', () => {
    const months = [
      { income: 7100, expense: 2851 },
      { income: 9483.81, expense: 12862.69 },
      { income: 1000, expense: 2000 },
    ];
    const before = structuredClone(months);
    expect(rollBudgetMonths(months)).toEqual([
      { income: 7100, expense: 2851, carry: 0, balance: 4249 },
      { income: 13732.81, expense: 12862.69, carry: 4249, balance: 870.12 },
      { income: 1870.12, expense: 2000, carry: 870.12, balance: -129.88 },
    ]);
    expect(months).toEqual(before);
  });

  it('赤字作为下月支出结转，后月恢复收入可以补回缺口', () => {
    expect(rollBudgetMonths([
      { income: 0, expense: 100 },
      { income: 200, expense: 300 },
      { income: 500, expense: 100 },
    ])).toEqual([
      { income: 0, expense: 100, carry: 0, balance: -100 },
      { income: 200, expense: 400, carry: -100, balance: -200 },
      { income: 500, expense: 300, carry: -200, balance: 200 },
    ]);
  });

  it.each([
    [2026, 10, '2027-01', 31],
    [2026, 11, '2027-02', 28],
    [2027, 11, '2028-02', 29],
  ])('从 %s 年 %s 月偏移预测后月 %s 的完整收支', (year, month, following, days) => {
    const context = { config: { internshipEnabledFrom: '2026-01-01' } };
    const saved: DailyTag[] = [{ date: `${following}-02`, tag: 'travel' }];
    const tags = budgetCalendarTags(saved, new Date(year, month, 30), context);
    const followingTags = tags.filter(tag => tag.date.startsWith(following));
    expect(followingTags).toHaveLength(days);
    expect(followingTags.find(tag => tag.date.endsWith('-02'))?.tag).toBe('travel');
    const stats = { stateDailyAvg: { school: 10, intern: 20, home: 30, travel: 100 } };
    expect(followingTags.reduce((sum, tag) => sum + dailyLivingAmount(tag.date, tag.tag, stats, context), 0))
      .toBe((days - 1) * 10 + 100);
    const income = resolveAllIncomeForMonth([
      { id: 'salary', name: '固定收入', amount: 1000, payDay: 0, isActive: true },
    ], Number(following.slice(0, 4)), Number(following.slice(5)) - 1, {}, {}, context);
    expect(income[0]).toMatchObject({ resolvedPayDate: `${following}-${days}`, resolvedAmount: 1000 });
    expect(saved).toEqual([{ date: `${following}-02`, tag: 'travel' }]);
  });
});

describe('预算波动', () => {
  const swing = (patch: Partial<BudgetSwing>): BudgetSwing => ({
    id: 'swing', date: '2026-12-20', direction: 'expense', amount: 100, note: '', ...patch,
  });

  it('只保留有效日期、方向和金额，备注超长时截断', () => {
    expect(normalizeBudgetSwings([
      swing({ id: 'ok', note: '机票', amount: 12.345 }),
      { id: '', date: '2026-12-01', direction: 'income', amount: 1, note: '' },
      { id: 'bad-date', date: '12/01', direction: 'income', amount: 8, note: 'x' },
      { id: 'income', date: '2027-01-03', direction: 'income', amount: -5, note: `${'备'.repeat(90)}` },
      null,
    ])).toEqual([
      swing({ id: 'ok', note: '机票', amount: 12.35 }),
      { id: 'bad-date', date: '', direction: 'income', amount: 8, note: 'x' },
      { id: 'income', date: '2027-01-03', direction: 'income', amount: 0, note: '备'.repeat(80) },
    ]);
  });

  it('按日期计入本月、次月和后月，并进入结余结转', () => {
    const swings = [
      swing({ id: 'today', date: '2026-12-02', amount: 20, note: '今天' }),
      swing({ id: 'past', date: '2026-12-01', amount: 10, note: '本月较早' }),
      swing({ id: 'next', date: '2027-01-15', direction: 'income', amount: 50.5, note: '报销' }),
      swing({ id: 'later', date: '2027-02-01', amount: 30, note: '后月' }),
      swing({ id: 'zero', date: '2026-12-03', amount: 0, note: '零' }),
      swing({ id: 'far', date: '2027-03-01', amount: 80, note: '更远' }),
    ];
    const months = [
      { income: 1000, expense: 200 },
      { income: 1000, expense: 200 },
      { income: 1000, expense: 200 },
    ];
    const windows = [
      { yearMonth: '2026-12' },
      { yearMonth: '2027-01' },
      { yearMonth: '2027-02' },
    ];
    const adjusted = months.map((month, index) => {
      const matched = budgetSwingsForWindow(swings, windows[index]);
      return {
        income: month.income + matched.filter((item) => item.direction === 'income').reduce((sum, item) => sum + item.amount, 0),
        expense: month.expense + matched.filter((item) => item.direction === 'expense').reduce((sum, item) => sum + item.amount, 0),
      };
    });
    expect(adjusted).toEqual([
      { income: 1000, expense: 230 },
      { income: 1050.5, expense: 200 },
      { income: 1000, expense: 230 },
    ]);
    expect(budgetSwingsForWindow(swings, windows[0]).map((item) => item.id)).toEqual(['past', 'today']);
    expect(budgetSwingsForWindow(swings, { yearMonth: '2026-12', fromDate: '2026-12-02' }).map((item) => item.id)).toEqual(['today']);
    expect(rollBudgetMonths(adjusted).map((month) => month.balance)).toEqual([770, 1620.5, 2390.5]);
  });

  it('跨年时把落在预算月份的日期归入对应年月，收入计入后月', () => {
    const today = new Date(2026, 11, 24);
    expect(budgetSwingDateBounds(today)).toEqual({ min: '2026-12-01', max: '2027-02-28' });
    expect(alignBudgetSwingDate('2026-02-24', today)).toBe('2027-02-24');
    expect(alignBudgetSwingDate('2026-01-15', today)).toBe('2027-01-15');
    expect(alignBudgetSwingDate('2026-12-30', today)).toBe('2026-12-30');
    expect(alignBudgetSwingDate('2027-02-24', today)).toBe('2027-02-24');
    expect(alignBudgetSwingDate('2026-03-01', today)).toBe('2026-03-01');
    expect(alignBudgetSwingDate('2026-02-31', today)).toBe('2027-02-28');
    const aligned = alignBudgetSwingsToWindow([
      swing({ id: 'scholarship', date: '2026-02-24', direction: 'income', amount: 7000, note: '奖学金' }),
    ], today);
    expect(aligned[0].date).toBe('2027-02-24');
    expect(budgetSwingsForWindow(aligned, { yearMonth: '2027-02' })).toEqual(aligned);
    expect(budgetSwingsForWindow(aligned, { yearMonth: '2026-12' })).toEqual([]);
  });
});
