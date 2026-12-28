import type { AppConfig, FireCity, FireCityInputs } from '../models/types';
import {
  HANGZHOU_EMPLOYEE_SOCIAL_INSURANCE_RATE, HANGZHOU_SOCIAL_INSURANCE_MONTHLY_BASE_MAX,
  HANGZHOU_SOCIAL_INSURANCE_MONTHLY_BASE_MIN, HANGZHOU_HOUSING_FUND_MONTHLY_BASE_MAX,
  HANGZHOU_HOUSING_FUND_MONTHLY_BASE_MIN,
} from '../utils/tax';

export const FIRE_CITIES = { guangzhou: '广州海珠', hangzhou: '杭州' } as const;
export const fireCityOf = (config: AppConfig): FireCity => config.fireCity === 'hangzhou' ? 'hangzhou' : 'guangzhou';

// 首次修改或切换前只读取旧值，不在账本同步完成前写入空方案。
function guangzhouInputs(config: AppConfig): FireCityInputs {
  return config.fireGuangzhou ?? {
    fireExpectedAnnualWageIncome: config.fireExpectedAnnualWageIncome,
    fireHousingFundRate: config.fireHousingFundRate,
    fireExpenseTagKind: config.fireExpenseTagKind,
    fireRentTaxDeductionEnabled: config.fireRentTaxDeductionEnabled,
    fireSeveranceEnabled: config.fireSeveranceEnabled,
    fireHousingFundRentWithdrawalEnabled: config.fireHousingFundRentWithdrawalEnabled,
    futureFireExpenses: (config.futureFireExpenses ?? []).map(item => ({ ...item })),
  };
}

export function selectFireCity(config: AppConfig, fireCity: FireCity): Partial<AppConfig> {
  return { fireCity, fireGuangzhou: guangzhouInputs(config) };
}

export function updateFireInputs(config: AppConfig, changes: Partial<FireCityInputs>): Partial<AppConfig> {
  const current = guangzhouInputs(config);
  return fireCityOf(config) === 'guangzhou'
    ? { fireGuangzhou: { ...current, ...changes } }
    : { fireGuangzhou: current, ...changes };
}

export function activeFireConfig(config: AppConfig): AppConfig {
  return fireCityOf(config) === 'hangzhou' ? config : {
    ...config, ...guangzhouInputs(config), fireTalentSubsidyEnabled: false,
  };
}

// 2026 个人缴费，各险种分别封顶。广州养老粤人社发 2026 年调整、医保穗医保规字〔2022〕1号。
// 公积金 https://gjj.gz.gov.cn/gg/tzgg/content/post_10879601.html 及 9 月最低工资调整。
const guangzhouBands = [
  { rate: 0.08, min: 5521, max: 27603 },
  { rate: 0.02, min: 6234, max: 31170 },
  { rate: 0.002, min: 2680, max: 42933 },
];
export const FIRE_CONTRIBUTIONS = {
  guangzhou: {
    socialInsuranceBands: guangzhouBands,
    socialInsuranceRate: guangzhouBands.reduce((sum, band) => sum + band.rate, 0),
    housingFundMonthlyBaseMin: 2680,
    housingFundMonthlyBaseMax: 41697,
  },
  hangzhou: {
    socialInsuranceRate: HANGZHOU_EMPLOYEE_SOCIAL_INSURANCE_RATE,
    socialInsuranceMonthlyBaseMin: HANGZHOU_SOCIAL_INSURANCE_MONTHLY_BASE_MIN,
    socialInsuranceMonthlyBaseMax: HANGZHOU_SOCIAL_INSURANCE_MONTHLY_BASE_MAX,
    housingFundMonthlyBaseMin: HANGZHOU_HOUSING_FUND_MONTHLY_BASE_MIN,
    housingFundMonthlyBaseMax: HANGZHOU_HOUSING_FUND_MONTHLY_BASE_MAX,
  },
};

// 广州 2025 年城镇非私营单位在岗职工年均工资估值，与公积金缴存上限分开。
// https://tjj.gz.gov.cn/zzfwzq/tjgb/content/post_10894735.html
export const GUANGZHOU_SEVERANCE_CAP = 171731 * 3 / 12;

// 穗公积金中心规字〔2026〕4号，普通家庭在穗租房自住。
// https://gjj.gz.gov.cn/gkmlpt/content/11/11094/post_11094823.html
export function guangzhouAnnualRentLimit(config: AppConfig, annualRent: number) {
  if (annualRent <= 0) return 0;
  if (config.fireGuangzhouLeaseRegistered) return Math.min(annualRent, 8000 * 12);
  return config.fireHasGuangzhouHome ? 0 : 3000 * 12;
}
