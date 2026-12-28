import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../stores/configStore';
import { calcHistoryStats } from './history';
import { calcFire } from './fire';
import { fireSeverancePlan } from './fireSeverance';

const now = new Date(2025, 0, 1);
const config = { ...DEFAULT_CONFIG, fireCity: 'hangzhou' as const, fireTargetYears: 8, fireTalentSubsidyEnabled: false,
  fireHousingFundRentWithdrawalEnabled: false, investAnnualGrowthRate: 0 };
const stats = { ...calcHistoryStats([]), totalExpenseAvg: 2000, monthlyIncomeAvg: 2000 };

describe('FIRE 离职补偿情景', () => {
  it('按日历年限区分不足半年、满半年和整年，未入职没有代通知金', () => {
    const estimate = (date: string) => fireSeverancePlan(now, date, 3, true, 0.1).estimate(120000);
    expect(estimate('2028-01-01')).toMatchObject({ net: 0, notice: 0 });
    expect(estimate('2027-07-02')).toMatchObject({ months: 0.5, net: 15000 });
    expect(estimate('2027-07-01')).toMatchObject({ months: 1, net: 20000 });
    expect(estimate('2027-01-01')).toMatchObject({ months: 1, net: 20000 });
    expect(estimate('2026-01-01')).toMatchObject({ months: 2, net: 33000 });
    expect(estimate('2026-07-01')).toMatchObject({ months: 2, compensation: 21000, notice: 11000 });
  });
  it('高薪限制 N 的工资和年限，但保留一个月原工资，超额单独计税', () => {
    const plan = fireSeverancePlan(now, '2020-01-01', 9, true, 0);
    expect(plan.estimate(120000)).toMatchObject({ months: 14, capped: false, net: 150000 });
    expect(plan.estimate(600000)).toMatchObject({ months: 12, capped: true, compensation: 505812,
      notice: 50000, tax: 2480, net: 553332 });
  });
  it('默认计入，关闭可还原；只在目标时点到账一次，不进入消费分配或当前进度', () => {
    const options = { now, postEssentialSavingsRate: 0.4 };
    const off = calcFire({ ...config, fireSeveranceEnabled: false }, stats, 10000, options);
    const on = calcFire({ ...config, fireSeveranceEnabled: undefined }, stats, 10000, options);
    expect(off.severance.net).toBe(0);
    expect(on.severance.net).toBeGreaterThan(0);
    expect(on.fireTarget).toBe(off.fireTarget);
    expect(on.progress).toBe(off.progress);
    expect(on.requiredAnnualGrossIncome).toBeLessThan(off.requiredAnnualGrossIncome);
    expect(on.monthlyNeeded).toBeLessThan(off.monthlyNeeded);
    expect(on.projectedLiquidAssets).toBeCloseTo(10000 + on.severance.net
      + (on.equivalentAnnualNetIncome - 24000) * 8 * 0.4, 5);
    expect(on.projectedLiquidAssets).toBeCloseTo(on.fireTarget, 0);
    expect(on.requiredAnnualSavings * 8).toBeCloseTo(on.fireTarget - 10000 - on.severance.net, 5);
  });
  it('同薪比较按给定年薪估计补偿，公积金封存半年独立折现', () => {
    const cfg = { ...config, investAnnualGrowthRate: 0.04, fireHousingFundRentWithdrawalEnabled: true };
    const ref = calcFire(cfg, stats, 0, { now, postEssentialSavingsRate: 0.65 });
    const comparison = calcFire(cfg, stats, 0, { now, salaryComparisonGrossIncomes: [ref.requiredAnnualGrossIncome] });
    expect(comparison.salaryComparisonSavingsRates[0]).toBeCloseTo(0.65, 5);
    expect(ref.housingFundExitValueAtFire).toBeGreaterThan(0);
    expect(ref.projectedLiquidAssets + ref.housingFundExitValueAtFire).toBeCloseTo(ref.fireTarget, 0);
  });
  it('未就业时不以补偿填补资金缺口', () => {
    const result = calcFire({ ...config, fireGraduationDate: '2035-01-01' }, stats, 0, { now });
    expect(result.severance.net).toBe(0);
    expect(result.canReachTarget).toBe(false);
  });
  it('超过十二年工龄时先找封顶前的最低可行年薪', () => {
    const cfg = { ...config, fireGraduationDate: '2005-01-01', fireTargetYears: 1 };
    const target = { ...stats, totalExpenseAvg: 3800 };
    const result = calcFire(cfg, target, 0, { now });
    expect(result.requiredAnnualGrossIncome).toBeLessThan(42151 * 12);
    expect(result.severance.months).toBe(21);
    expect(result.projectedLiquidAssets).toBeCloseTo(result.fireTarget, 0);
    const higher = calcFire(cfg, { ...stats, totalExpenseAvg: 4000 }, 0, { now });
    expect(higher.requiredAnnualGrossIncome).toBeGreaterThan(42151 * 12);
    expect(higher.severance.months).toBe(12);
    expect(higher.projectedLiquidAssets).toBeCloseTo(higher.fireTarget, 0);
  });
});
