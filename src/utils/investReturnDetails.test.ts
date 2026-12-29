import { describe, expect, it } from 'vitest';
import type { InvestHoldings, InvestKey, InvestPositionItem, MonthlyRecord } from '../models/types';
import { buildInvestItemReturns, buildInvestReturnCalendar, RETURN_CATEGORY_KEYS, suggestedReturnGroupName } from './investReturnDetails';
import { summarizeInvestPositionItems } from './investPositionItems';

function record(
  yearMonth: string,
  profits: Partial<InvestHoldings>,
  accumulatedProfit: number,
): MonthlyRecord {
  return {
    yearMonth,
    accumulatedProfit,
    investBreakdownProfit: profits,
    investTotal: 0,
    income: 0,
    totalExpense: 0,
    volatileLife: 0,
    periodicLife: 0,
    consumption: 0,
    school: 0,
    homeDays: 0,
    travelDays: 0,
  };
}

function positionItem(id: string, profit: number): InvestPositionItem {
  return {
    id,
    name: id,
    symbol: '',
    status: 'active',
    historicalProfitCny: 0,
    holdingProfitCny: profit,
    profitInputMode: 'historical',
  };
}

describe('品类收益明细', () => {
  it('年度明细隐藏已抵消的旧账汇总，保留期初扣减、期末余额和零收益的真实持仓', () => {
    const records = ['2025-12', '2026-01', '2026-02'].map((month, index) => ({
      ...record(month, {}, 0),
      investPositionItems: {
        account: [{ ...positionItem(`legacy-${month}-account`, 0), historicalProfitCny: [100, 120, 85][index] }],
        aggregate: [positionItem(`legacy-${month}-aggregate`, 0)],
        asia: [{ ...positionItem('carried', 0), name: '原亚股汇总' }],
        us: [positionItem(`legacy-${month}-us-holding`, 0), positionItem('fund', 0)],
      },
    }));
    const items = buildInvestItemReturns(records, '2026-02-28', '2026');
    expect(items.account?.map(item => item.value)).toEqual([-100, 85]);
    expect(items.aggregate).toBeUndefined();
    expect(items.asia).toBeUndefined();
    expect(items.us?.map(item => item.id)).toEqual(['fund']);
    expect(buildInvestReturnCalendar(records, '2026-02-28').byYear['2026'].total).toBe(-15);
  });

  it('按累计收益差额计算月、年与投资以来各品类收益', () => {
    const calendar = buildInvestReturnCalendar([
      record('2024-12', { us: 1000, gold: 200 }, 1200),
      record('2025-01', { us: 1300, gold: 150 }, 1450),
      record('2025-02', { us: 1200, gold: 250 }, 1450),
    ], '2025-02-28');

    expect(calendar.byMonth['2025-01']).toMatchObject({
      total: 250,
      byCategory: { us: 300, gold: -50 },
    });
    expect(calendar.byMonth['2025-02']).toMatchObject({ total: 0, byCategory: { us: -100, gold: 100 } });
    expect(calendar.byYear['2025']).toMatchObject({ total: 250, byCategory: { us: 200, gold: 50 } });
    expect(calendar.allTime).toMatchObject({ total: 1450, byCategory: { us: 1200, gold: 250 } });
    expect(calendar.byMonth['2024-12'].total).toBeNull();
    expect(calendar.byYear['2024'].total).toBeNull();
    expect(calendar.earliestYear).toBe(2024);
    expect(calendar.currentYear).toBe(2025);
    expect(calendar.asOfMonth).toBe('2025-02');
  });

  it('缺少品类数据时仍显示整体收益，明细留空', () => {
    const calendar = buildInvestReturnCalendar([
      record('2025-01', {}, 500),
      record('2025-02', {}, 800),
    ], '2025-02-28');

    expect(calendar.byMonth['2025-02'].total).toBe(300);
    expect(calendar.byYear['2025'].total).toBe(300);
    expect(calendar.allTime.total).toBe(800);
    for (const key of RETURN_CATEGORY_KEYS) {
      expect(calendar.byMonth['2025-02'].byCategory[key]).toBeNull();
      expect(calendar.allTime.byCategory[key]).toBeNull();
    }
  });

  it('优先使用持仓条目的累计收益，并兼容跨年月份', () => {
    const records: MonthlyRecord[] = [
      record('2025-12', {}, 0),
      record('2026-01', {}, 0),
    ];
    records[0].investPositionItems = { us: [positionItem('p1', 400)] };
    records[1].investPositionItems = { us: [positionItem('p1', 650)], asia: [positionItem('p2', -30)] };

    const calendar = buildInvestReturnCalendar(records, '2026-01-31');
    expect(calendar.byMonth['2026-01'].byCategory.us).toBe(250);
    expect(calendar.byMonth['2026-01'].byCategory.asia).toBe(-30);
    expect(calendar.byMonth['2026-01'].total).toBe(220);
    expect(calendar.byYear['2026'].byCategory.us).toBe(250);
    expect(calendar.allTime.byCategory.us).toBe(650);
    expect(calendar.allTime.byCategory.asia).toBe(-30);
    expect(calendar.allTime.total).toBe(620);
  });

  it('缺月收益归入下一个有记录的月份，不纳入未来月份', () => {
    const calendar = buildInvestReturnCalendar([
      record('2025-01', { a: 100 }, 100),
      record('2025-03', { a: 180 }, 180),
      record('2025-12', { a: 500 }, 500),
    ], '2025-03-31');

    expect(calendar.byMonth['2025-12']).toBeUndefined();
    expect(calendar.byMonth['2025-03'].byCategory.a).toBe(80);
    expect(calendar.allTime.byCategory.a).toBe(180);
    expect(calendar.byYear['2025'].total).toBe(80);
    expect(Object.keys(calendar.byMonth)).toHaveLength(2);
  });

  it('月、年和投资以来均纳入未分类账户及汇总账户', () => {
    const previous = record('2025-12', { us: 50 }, 900);
    const current = record('2026-01', {}, 0);
    current.investPositionItems = {
      us: [positionItem('us', 210.72)],
      account: [{ ...positionItem('account', 0), status: 'closed', historicalProfitCny: 1000 }],
      aggregate: [positionItem('aggregate', 249.24)],
    };

    const calendar = buildInvestReturnCalendar([previous, current], '2026-01-31');

    expect(calendar.allTime).toMatchObject({
      total: 1459.96, byCategory: { us: 210.72 }, uncategorized: 1249.24,
    });
    const period = { total: 559.96, byCategory: { us: 160.72 }, uncategorized: 399.24 };
    expect(calendar.byMonth['2026-01']).toMatchObject(period);
    expect(calendar.byYear['2026']).toMatchObject(period);
  });

  it('只使用当月行情更新当前收益，跳过没有投资余额的账单月份', () => {
    const previous = record('2026-01', {}, 0);
    const current = record('2026-03', {}, 0);
    const items = {
      a: [{ ...positionItem('fund', 50), symbol: 'FUND', quoteCurrency: 'CNY', shares: 100, costPrice: 1 }],
    };
    previous.investPositionItems = items;
    current.investPositionItems = items;
    const blankMonth = { ...record('2026-02', {}, 0), investBreakdownProfit: undefined };
    const currentSummary = summarizeInvestPositionItems(items, {
      FUND: { price: 2, currency: 'CNY', fxRateToCny: 1, live: true },
    });

    const calendar = buildInvestReturnCalendar([previous, blankMonth, current], '2026-03-15', currentSummary);

    expect(calendar.allTime).toMatchObject({ total: 100, byCategory: { a: 100 } });
    expect(calendar.byMonth['2026-02']).toBeUndefined();
    expect(calendar.byMonth['2026-03']).toMatchObject({ total: 50, byCategory: { a: 50 } });
  });

  it('逐支收益按所选月份、年度和投资以来展示', () => {
    const first = record('2025-12', {}, 0);
    const second = record('2026-01', {}, 0);
    const third = record('2026-02', {}, 0);
    first.investPositionItems = { us: [
      { ...positionItem('a', 10), name: '标普A' },
      { ...positionItem('b', 20), name: '标普B' },
    ] };
    second.investPositionItems = { us: [
      { ...positionItem('a', 15), name: '标普A' },
      { ...positionItem('b', 25), name: '标普B' },
    ] };
    third.investPositionItems = { us: [
      { ...positionItem('a', 18), name: '标普A' },
      { ...positionItem('b', 21), name: '标普B' },
    ] };
    const records = [first, second, third];
    expect(buildInvestItemReturns(records, '2026-02-28', null).us?.map((item) => item.value)).toEqual([18, 21]);
    expect(buildInvestItemReturns(records, '2026-02-28', '2026-01').us?.map((item) => item.value)).toEqual([5, 5]);
    expect(buildInvestItemReturns(records, '2026-02-28', '2026').us?.map((item) => item.value)).toEqual([8, 1]);
    expect(suggestedReturnGroupName(['标普A', '标普B'])).toBe('标普');
    expect(suggestedReturnGroupName(['易方达标普500A', '华夏标普500B'])).toBe('标普500');
  });
  it('清仓条目消失后仍按负向收益计入对应月份', () => {
    const first = record('2026-01', {}, 0);
    const second = record('2026-02', {}, 0);
    first.investPositionItems = { us: [{ ...positionItem('a', 30), name: '标普A' }] };
    second.investPositionItems = { us: [positionItem('b', 50)] };
    expect(buildInvestItemReturns([first, second], '2026-02-28', '2026-02').us).toEqual([
      { id: 'b', name: 'b', value: 50 },
      { id: 'a', name: '标普A', value: -30 },
    ]);
  });
  it('品类顺序与展示一致', () => {
    expect([...RETURN_CATEGORY_KEYS] as InvestKey[]).toEqual([
      'us', 'asia', 'eu', 'a', 'longBond', 'usBond', 'gold',
    ]);
  });
});
