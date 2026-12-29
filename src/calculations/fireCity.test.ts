import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../models/types';
import { DEFAULT_CONFIG } from '../stores/configStore';
import { calculateAnnualComprehensiveTax } from '../utils/tax';
import { calcHistoryStats } from './history';
import { calcFire } from './fire';
import { calcPostFireExpenses } from './fireScenario';
import { activeFireConfig, fireCityOf, FIRE_CONTRIBUTIONS, selectFireCity, updateFireInputs } from './fireCity';

const rent = { id: 'r', name: '房租', monthlyAmount: 4000, isActive: true };
const legacy: AppConfig = { ...DEFAULT_CONFIG, fireCity: undefined, fireTargetYears: 5,
  fireExpectedAnnualWageIncome: 580000, futureFireExpenses: [rent], investAnnualGrowthRate: 0 };
const now = new Date(2026, 0, 1);
const stats = { ...calcHistoryStats([]), totalExpenseAvg: 8000 };
const project = (config: AppConfig) => calcFire(config, stats, 0, { now });

describe('广州海珠和杭州 FIRE 方案', () => {
  it('新配置和旧账本默认海珠，杭州应届和 E 类补贴不会进入广州', () => {
    expect(DEFAULT_CONFIG.fireCity).toBe('guangzhou');
    expect(fireCityOf(legacy)).toBe('guangzhou');
    expect(project(legacy)).toMatchObject({ graduateLifeSubsidyTotal: 0, graduateRentSubsidyTotal: 0,
      eTalentRentSubsidyTotal: 0, talentSubsidyNominalTotal: 0, talentSubsidyFutureValue: 0 });
    expect(project({ ...legacy, fireCity: 'hangzhou' })).toMatchObject({ graduateLifeSubsidyTotal: 30000,
      eTalentRentSubsidyTotal: 90000, talentSubsidyNominalTotal: 120000 });
  });

  it('城市切换、修改和重新读取后，各自保留房租、年薪、居住场景和开关', () => {
    const gz = { ...legacy, ...updateFireInputs(legacy, { futureFireExpenses: [{ ...rent, monthlyAmount: 3200 }],
      fireExpectedAnnualWageIncome: 420000, fireExpenseTagKind: 'home', fireSeveranceEnabled: false, fireHousingFundRate: 0.08 }) };
    const hz = { ...gz, ...selectFireCity(gz, 'hangzhou') };
    expect(project(hz)).toEqual(project({ ...legacy, fireCity: 'hangzhou' }));
    expect(activeFireConfig(hz).fireExpectedAnnualWageIncome).toBe(580000);
    const changed = { ...hz, ...updateFireInputs(hz, { futureFireExpenses: [], fireHousingFundRate: 0.06 }) };
    const restored = JSON.parse(JSON.stringify({ ...changed, ...selectFireCity(changed, 'guangzhou') }));
    expect(activeFireConfig(restored)).toMatchObject({ fireExpectedAnnualWageIncome: 420000, fireExpenseTagKind: 'home' });
    expect(project(restored)).toMatchObject({ annualRentExpense: 38400, housingFundRate: 0.08, severance: { net: 0 } });
    const back = { ...restored, ...selectFireCity(restored, 'hangzhou') };
    expect(project(back)).toMatchObject({ annualRentExpense: 0, housingFundRate: 0.06 });
    expect(legacy.futureFireExpenses[0].monthlyAmount).toBe(4000);
    expect(calcPostFireExpenses(stats, activeFireConfig(restored).futureFireExpenses, 'independent').monthlyRentExpense).toBe(3200);
  });

  it('先切杭州再编辑，海珠仍保留切换前的初始值', () => {
    const hz = { ...legacy, ...selectFireCity(legacy, 'hangzhou') };
    const edit = { ...hz, ...updateFireInputs(hz, { futureFireExpenses: [] }) };
    expect(project({ ...edit, ...selectFireCity(edit, 'guangzhou') }).annualRentExpense).toBe(48000);
  });

  it('广州分险种应用上下限，公积金使用独立基数', () => {
    const tax = (salary: number) => calculateAnnualComprehensiveTax(salary, { ...FIRE_CONTRIBUTIONS.guangzhou, housingFundRate: 0.12 });
    expect(tax(900000).socialInsuranceAmount).toBeCloseTo((27603 * 0.08 + 31170 * 0.02 + 42933 * 0.002) * 12, 2);
    expect(tax(900000).housingFundAmount).toBeCloseTo(41697 * 0.12 * 12, 2);
    expect(tax(24000).socialInsuranceAmount).toBeCloseTo((5521 * 0.08 + 6234 * 0.02 + 2680 * 0.002) * 12, 2);
    expect(tax(0).socialContributionAmount).toBe(0);
  });

  it('广州未备案无房按每月3000，备案按房租且不超8000，离穗取款单独核算', () => {
    const base = { ...legacy, fireHousingFundBalance: 600000, fireHasHangzhouHome: true };
    const regular = project(base);
    expect(regular.requiredAnnualHousingFundRentWithdrawal).toBeCloseTo(36000);
    expect(regular.annualRentTaxDeduction).toBe(18000);
    expect(regular.housingFundExitWithdrawal).toBeGreaterThan(0);
    expect(regular.housingFundExitWithdrawal).toBe(regular.projectedHousingFundBalance);
    const local = project({ ...base, fireHasGuangzhouHome: true });
    expect(local.annualRentTaxDeduction).toBe(0);
    expect(local.housingFundRentWithdrawalTotal).toBe(0);
    const filed = { ...base, fireGuangzhouLeaseRegistered: true };
    expect(project(filed).requiredAnnualHousingFundRentWithdrawal).toBeCloseTo(48000);
    expect(project({ ...filed, futureFireExpenses: [{ ...rent, monthlyAmount: 9000 }] }).requiredAnnualHousingFundRentWithdrawal).toBeCloseTo(96000);
    const exit = project({ ...filed, fireGuangzhouExitEligible: true });
    expect(exit.housingFundExitWithdrawal).toBeGreaterThan(0);
    expect(exit.housingFundExitWithdrawal).toBe(exit.projectedHousingFundBalance);
    expect(exit.projectedLiquidAssets + exit.housingFundExitValueAtFire).toBeCloseTo(exit.fireTarget, 0);
  });

  it('旧广州方案默认计入双边缴存和期初余额，租房已提部分不再计入销户款', () => {
    const config = { ...legacy, fireGuangzhouExitEligible: undefined, fireHousingFundBalance: 50000,
      fireTargetYears: 1, investAnnualGrowthRate: 0.08 };
    const result = project(config);
    expect(result.housingFundExitEnabled).toBe(true);
    expect(result.housingFundRentWithdrawalTotal).toBeCloseTo(36000);
    expect(result.housingFundExitWithdrawal + result.housingFundRentWithdrawalTotal)
      .toBeCloseTo(50000 + result.requiredAnnualHousingFund * 2);
    expect(result.housingFundExitValueAtFire).toBeCloseTo(result.housingFundExitWithdrawal / Math.sqrt(1.08));
    expect(result.projectedLiquidAssets + result.housingFundExitValueAtFire).toBeCloseTo(result.fireTarget, 0);
    const disabled = project({ ...config, fireGuangzhouExitEligible: false });
    expect(disabled.housingFundExitEnabled).toBe(false);
    expect(disabled.housingFundExitWithdrawal).toBe(0);
    expect(disabled.housingFundRentWithdrawalTotal).toBeCloseTo(36000);
    expect(disabled.requiredAnnualGrossIncome).toBeGreaterThan(result.requiredAnnualGrossIncome);
  });

  it('广州无租房提取时全额销户，仍预留半年现金，关闭销户不影响杭州', () => {
    const base = { ...legacy, fireHousingFundBalance: 5000000, fireHasGuangzhouHome: true, fireTargetYears: 1 };
    const result = project(base);
    expect(result.housingFundRentWithdrawalTotal).toBe(0);
    expect(result.housingFundExitWithdrawal).toBeCloseTo(5000000 + result.requiredAnnualHousingFund * 2);
    expect(result.projectedLiquidAssets).toBeGreaterThanOrEqual(stats.totalExpenseAvg * 6 - 0.01);
    const hz = { ...base, fireCity: 'hangzhou' as const };
    expect(project({ ...hz, fireGuangzhouExitEligible: false })).toEqual(project(hz));
  });

  it('广州开关按本地方案读取，租房已提完时销户金额为零', () => {
    const current = { ...legacy, fireHousingFundRentWithdrawalEnabled: false,
      fireGuangzhou: { fireHousingFundRentWithdrawalEnabled: true, futureFireExpenses: [rent] } };
    const result = calcFire(current, stats, 2000000, { now, annualEssentialExpense: 24000 });
    expect(result.housingFundExitEnabled).toBe(true);
    expect(result.housingFundRentWithdrawalTotal).toBeGreaterThan(0);
    expect(result.housingFundExitWithdrawal).toBe(0);
  });

  it('两地离职补偿使用各自基准，关闭广州公积金提取不留重复资金', () => {
    const short = { ...legacy, fireTargetYears: 1, fireGuangzhouExitEligible: true, fireHousingFundRentWithdrawalEnabled: false };
    const result = project(short);
    expect(result.severance.compensation).toBe(42932.75);
    expect(project({ ...short, fireCity: 'hangzhou' }).severance.compensation).toBe(42151);
    expect(result.housingFundRentWithdrawalTotal + result.housingFundExitWithdrawal).toBe(0);
  });
});
