import { describe, expect, it } from 'vitest';
import { calcTopUpRebalance } from './rebalance';

const targets = { us: 0.35, eu: 0.05, asia: 0.05, a: 0.05, longBond: 0.2, usBond: 0.05, gold: 0.25 };
const empty = { us: 0, eu: 0, asia: 0, a: 0, longBond: 0, usBond: 0, gold: 0 };

describe('长债分档补仓', () => {
  it.each([
    [0, 1000], [4999.99, 1000], [5000, 700], [9999.99, 700],
    [10000, 500], [14999.99, 500], [15000, 300], [19940, 60],
    [19999.99, 0.01], [20000, 0], [22000, 0],
  ])('加仓前长债 %s 元，投入 1000 元时补 %s 元', (balance, expected) => {
    const result = calcTopUpRebalance({ ...empty, longBond: balance }, targets, 1000, 20000);
    expect(result.longBond).toBe(expected);
    expect(Object.values(result).reduce((sum, amount) => sum + Math.round(amount * 100), 0)).toBe(100000);
  });

  it('半分向上取整，剩余资金仅按非长债品类的欠配额分配', () => {
    const result = calcTopUpRebalance({ ...empty, longBond: 11000, gold: 4000 },
      { ...empty, longBond: 0.2, us: 0.4, a: 0.2, gold: 0.2 }, 3000.01, 20000);
    expect(result).toEqual({ ...empty, longBond: 1500.01, us: 1000, a: 500 });
  });

  it('大额加仓也不突破目标，溢出金额回到其他欠配品类', () => {
    expect(calcTopUpRebalance({ ...empty, longBond: 4000 }, { ...empty, longBond: 0.2, us: 0.8 }, 25000, 20000))
      .toEqual({ ...empty, longBond: 16000, us: 9000 });
  });

  it('自定义目标随比例分档，零目标不补长债', () => {
    expect(calcTopUpRebalance({ ...empty, longBond: 6000 }, targets, 200, 8000).longBond).toBe(60);
    expect(calcTopUpRebalance(empty, targets, 200, 0).longBond).toBe(0);
  });
});
