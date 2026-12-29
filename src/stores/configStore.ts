import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { getAccountStorage } from '../utils/accountCache';
import type { AppConfig } from '../models/types';
import { DEFAULT_FIRE_GRADUATION_DATE } from '../calculations/fireExpenses';
import { DEFAULT_RECURRING_INCOME_BASELINE } from '../calculations/reconcileTransfers';

export const DEFAULT_WISH_DEADLINE_MILESTONES = [
  { id: 'milestone_graduation', name: '毕业前', date: DEFAULT_FIRE_GRADUATION_DATE },
];

export const DEFAULT_CONFIG: AppConfig = {
  birthDate: '2002-12-29',
  retireAge: 55,
  fireTargetYears: undefined,
  safeWithdrawRate: 0.04,
  investAnnualGrowthRate: 0.04,
  fireUseAverageAnnualRate: true,
  fireCity: 'guangzhou',
  fireHousingFundRate: 0.12,
  fireExpenseTagKind: 'independent',
  fireSavingsAllocationRate: 0.5,
  fireTalentDegree: 'master',
  fireProfileSource: 'boncv',
  fireGraduationDate: null,
  fireHasHangzhouHome: false,
  fireHasHangzhouHukou: false,
  fireHousingFundBalance: 0,
  fireExpectedAnnualWageIncome: 500000,
  fireExpectedTalentClass: 'e',
  fireETalentRecognitionYear: 3,
  fireTalentSubsidyEnabled: true,
  fireRentTaxDeductionEnabled: true,
  fireSeveranceEnabled: true,
  fireHousingFundRentWithdrawalEnabled: true,
  fireGuangzhouExitEligible: true,
  lifeExpectancy: 85,
  investAllocTargets: { us: 0.2333, eu: 0.0333, asia: 0.0333, a: 0.0333, longBond: 0.2333, usBond: 0.1, gold: 0.3333 },
  creditBillDate: 1,
  creditPayDate: 1,
  creditPrepDays: 0,
  reconcileDates: [1, 11, 21],
  incomeItems: [],
  recurringIncomeBaseline: DEFAULT_RECURRING_INCOME_BASELINE,
  raiseSavings: { enabled: true, includeVolatileIncome: true, mode: 'automatic', manualRaiseAmount: 0 },
  futureFireExpenses: [],
  majorFireWishes: [],
  wishes: [],
  shoppingList: [],
  wishInternSavingRecords: [],
  wishDeadlineMilestones: DEFAULT_WISH_DEADLINE_MILESTONES,
  majorExpenseThreshold: 500,
  investAutoSumStartMonth: undefined,
  dramDecision: {
    symbol: 'DRAM',
    shares: 2.8255,
    costPrice: 70.77,
    targetWeight: 0.2,
    hardLimit: 0.25,
    minBuyWeight: 0.1,
    drawdownClear: 0.3,
  },
};

interface ConfigStore {
  config: AppConfig;
  setConfig: (c: Partial<AppConfig>) => void;
  resetConfig: () => void;
}

export const useConfigStore = create<ConfigStore>()(
  persist(
    (set) => ({
      config: DEFAULT_CONFIG,
      setConfig: (c) => set((s) => ({ config: { ...s.config, ...c } })),
      resetConfig: () => set({ config: DEFAULT_CONFIG }),
    }),
    { name: 'app-config', storage: createJSONStorage(getAccountStorage) },
  ),
);
