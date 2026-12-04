import { describe, expect, it } from 'vitest';
import type { InvestHoldings, InvestKey, InvestPositionItem, MonthlyRecord } from '../models/types';
import { buildInvestReturnCalendar, RETURN_CATEGORY_KEYS } from './investReturnDetails';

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
    expect(calendar.byMonth['2026-01'].byCategory.asia).toBeNull();
    expect(calendar.byMonth['2026-01'].total).toBe(250);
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

  it('品类顺序与展示一致', () => {
    expect([...RETURN_CATEGORY_KEYS] as InvestKey[]).toEqual([
      'us', 'asia', 'eu', 'a', 'longBond', 'usBond', 'gold',
    ]);
  });
});
