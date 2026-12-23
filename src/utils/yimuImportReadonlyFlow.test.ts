import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useBillDetailStore } from '../stores/billDetailStore';
import { useMonthlyStore } from '../stores/monthlyStore';
import { importFinanceFile } from './financeImport';
import { triggerUpload } from './syncEngine';
import type { MonthlyRecord } from '../models/types';
import {
  YIMU_ORIGINAL_ROWS, YIMU_CORRECTED_ROWS, YIMU_FEB_ONLY_ROWS, YIMU_JAN_INCOME_ONLY_ROWS, yimuSampleCsv,
  YIMU_EXPECTED_ORIGINAL, YIMU_EXPECTED_CORRECTED, type YimuExpectedStats,
} from './yimuSampleFixture';

// 隔离一木样例·网页原流程导入验证（TEA-14558 一木只读范围）：
// 同一份样例经网页原有财务导入流程（importFinanceFile）原始导入 → 更正再导入 → 重复导入，
// 核对明细、分类（tagStats）、月度与年度统计一致且无重复累计。
// 上传目标（syncEngine）按 391a38d 基线 mock——本用例验证网页原导入流程的落库与整份覆盖语义；
// 服务端查询与写入拒绝见 api/_bonLifeYimuReadonly.test.ts（同一份样例、同一份期望）。

vi.mock('./syncEngine', () => ({
  runWithSyncPaused: vi.fn(async (run: () => Promise<unknown>) => run()),
  triggerUpload: vi.fn(async () => {}),
}));

function webPacket() {
  const bill = useBillDetailStore.getState();
  const monthly = useMonthlyStore.getState();
  return {
    billDetails: {
      tagStats: bill.tagStats, aggregates: bill.aggregates,
      expenseItems: bill.expenseItems, incomeItems: bill.incomeItems, hasOverride: bill.hasOverride,
    },
    monthlyRecords: { records: monthly.records },
  };
}
type WebSnapshot = ReturnType<typeof webPacket>;

// 年度统计＝HistoryPage 年度视图公式：按月记录分组到年，求收入/支出/结余。
function yearStats(records: MonthlyRecord[]) {
  const byYear = new Map<string, { income: number; totalExpense: number }>();
  for (const record of records) {
    const year = String(record.yearMonth ?? '').slice(0, 4);
    const agg = byYear.get(year) ?? { income: 0, totalExpense: 0 };
    agg.income += Number(record.income ?? 0);
    agg.totalExpense += Number(record.totalExpense ?? 0);
    byYear.set(year, agg);
  }
  return [...byYear.entries()].map(([year, agg]) => ({
    year, income: agg.income, totalExpense: agg.totalExpense, surplus: agg.income - agg.totalExpense,
  }));
}

// 分类统计＝按明细「分类」列派生合计（tagStats 与聚合桶为网页存储值，另行捕获）。
function categoryTotals(snapshot: WebSnapshot) {
  const totals = new Map<string, number>();
  for (const month of Object.values(snapshot.billDetails.expenseItems)) {
    for (const item of month) {
      totals.set(item.category, (totals.get(item.category) ?? 0) + item.amount);
    }
  }
  return Object.fromEntries([...totals.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([category, total]) => [category, Math.round(total * 100) / 100]));
}

function assertExpected(snapshot: WebSnapshot, expected: YimuExpectedStats) {
  const { expenseItems, incomeItems, aggregates, tagStats } = snapshot.billDetails;
  const records = snapshot.monthlyRecords.records;
  const jan = records.find((record) => record.yearMonth === '2027-01');
  const feb = records.find((record) => record.yearMonth === '2027-02');
  expect(jan).toBeTruthy();
  expect(feb).toBeTruthy();
  // 明细：每月恰有预期条数（无重复累计）。
  expect(expenseItems['2027-01']).toHaveLength(expected.janExpenseCount);
  expect(expenseItems['2027-02']).toHaveLength(expected.febExpenseCount);
  expect(incomeItems['2027-01']).toHaveLength(expected.janIncomeCount);
  // 明细合计＝月记录＝聚合桶（三处一致）。
  const janSum = Math.round(expenseItems['2027-01'].reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
  const febSum = Math.round(expenseItems['2027-02'].reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
  const incomeSum = Math.round(incomeItems['2027-01'].reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
  expect(janSum).toBe(expected.janExpenseTotal);
  expect(febSum).toBe(expected.febExpenseTotal);
  expect(incomeSum).toBe(expected.janIncome);
  expect(jan!.totalExpense).toBe(expected.janExpenseTotal);
  expect(jan!.income).toBe(expected.janIncome);
  expect(jan!.periodicLife).toBe(expected.periodicLife);
  expect(jan!.school).toBe(expected.school);
  expect(feb!.totalExpense).toBe(expected.febExpenseTotal);
  expect(aggregates['2027-01'].totalExpense).toBe(expected.janExpenseTotal);
  expect(aggregates['2027-01'].income).toBe(expected.janIncome);
  expect(aggregates['2027-01'].periodicLife).toBe(expected.periodicLife);
  expect(aggregates['2027-01'].school).toBe(expected.school);
  expect(aggregates['2027-02'].totalExpense).toBe(expected.febExpenseTotal);
  // 分类（tagStats）：吃好喝好与红。
  expect(tagStats['2027-01'].eatDrinkAmount).toBe(expected.eatDrinkAmount);
  expect(tagStats['2027-01'].eatDrinkCount).toBe(expected.eatDrinkCount);
  expect(tagStats['2027-01'].redAmount).toBe(expected.redAmount);
  // 年度：年视图公式。
  expect(yearStats(records)).toEqual([{
    year: '2027', income: expected.yearIncome, totalExpense: expected.yearExpense, surplus: expected.yearSurplus,
  }]);
}

describe('一木样例网页原流程导入：更正再导入、重复导入无重复累计', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useMonthlyStore.setState({ records: [] });
    useBillDetailStore.setState({ tagStats: {}, aggregates: {}, expenseItems: {}, incomeItems: {}, hasOverride: false });
  });

  it('原始导入→更正再导入→重复导入：明细、分类、月度与年度一致且无重复累计', async () => {
    const packets: Array<Record<string, unknown>> = [];

    // 1) 原始导入。
    let message = await importFinanceFile(yimuSampleCsv('yimu-original.csv', YIMU_ORIGINAL_ROWS));
    expect(message).toContain('已导入');
    const original = webPacket();
    assertExpected(original, YIMU_EXPECTED_ORIGINAL);
    packets.push({ step: '原始导入', message, snapshot: original,
      year: yearStats(original.monthlyRecords.records), categories: categoryTotals(original) });

    // 2) 更正再导入（用户在一木更正后重新导出同一份全量样例）：整份覆盖，旧值不残留。
    message = await importFinanceFile(yimuSampleCsv('yimu-corrected.csv', YIMU_CORRECTED_ROWS));
    expect(message).toContain('已导入');
    const corrected = webPacket();
    assertExpected(corrected, YIMU_EXPECTED_CORRECTED);
    const janItems = corrected.billDetails.expenseItems['2027-01'];
    expect(janItems.some((item) => item.amount === 45 || item.amount === 300)).toBe(false);
    packets.push({ step: '更正再导入', message, snapshot: corrected,
      year: yearStats(corrected.monthlyRecords.records), categories: categoryTotals(corrected) });

    // 3) 重复导入（同一份更正样例再来一次）：存储状态完全一致，不重复累计。
    message = await importFinanceFile(yimuSampleCsv('yimu-corrected-again.csv', YIMU_CORRECTED_ROWS));
    expect(message).toContain('已导入');
    const repeated = webPacket();
    expect(repeated).toEqual(corrected);
    packets.push({ step: '重复导入', message, snapshot: repeated,
      year: yearStats(repeated.monthlyRecords.records), categories: categoryTotals(repeated) });

    expect(triggerUpload).toHaveBeenCalledTimes(3);

    // eslint-disable-next-line no-console
    console.info('YIMU_IMPORT_PACKETS ' + JSON.stringify({
      expected: { original: YIMU_EXPECTED_ORIGINAL, corrected: YIMU_EXPECTED_CORRECTED },
      steps: packets,
    }));
  });

  // 复审补正二（军师 01a29ddf）的反例状态来源：网页原流程对部分月份再导入的真实落库语义——
  // 明细库整份替换、月汇总只覆盖文件内出现的月份（其余月份与手填值保留）。
  // 服务端按此状态做「按月份与收支方向核对」的完整性判断（api/_bonLifeYimuReadonly.test.ts）。
  it('部分月份再导入原流程语义：明细整份替换、月汇总只覆盖文件内月份（反例状态来源）', async () => {
    // 基底：更正版全量（一月支出 478/收入 5000，二月支出 165）。
    let message = await importFinanceFile(yimuSampleCsv('yimu-corrected.csv', YIMU_CORRECTED_ROWS));
    expect(message).toContain('已导入');
    let monthly = useMonthlyStore.getState().records.find((r) => r.yearMonth === '2027-01');
    expect(monthly!.totalExpense).toBe(478);
    expect(monthly!.income).toBe(5000);

    // 再导入仅 2 月两笔：明细库被替换为仅二月；一月汇总（478/5000）原样保留。
    message = await importFinanceFile(yimuSampleCsv('yimu-feb-only.csv', YIMU_FEB_ONLY_ROWS));
    expect(message).toContain('已导入');
    let bill = useBillDetailStore.getState();
    expect(bill.expenseItems['2027-01']).toBeUndefined();
    expect(bill.expenseItems['2027-02']).toHaveLength(2);
    expect(bill.incomeItems['2027-01']).toBeUndefined();
    expect(bill.hasOverride).toBe(true);
    monthly = useMonthlyStore.getState().records.find((r) => r.yearMonth === '2027-01');
    expect(monthly!.totalExpense).toBe(478);
    expect(monthly!.income).toBe(5000);

    // 再导入仅 1 月工资：明细库只剩 1 条收入；一月支出汇总 478 保留（文件金额 0 回退原值）。
    message = await importFinanceFile(yimuSampleCsv('yimu-jan-income.csv', YIMU_JAN_INCOME_ONLY_ROWS));
    expect(message).toContain('已导入');
    bill = useBillDetailStore.getState();
    expect(bill.expenseItems['2027-01']).toBeUndefined();
    expect(bill.incomeItems['2027-01']).toHaveLength(1);
    monthly = useMonthlyStore.getState().records.find((r) => r.yearMonth === '2027-01');
    expect(monthly!.totalExpense).toBe(478);
    expect(monthly!.income).toBe(5000);

    // 再导入仅表头：明细库为空壳（hasOverride:true）；两月汇总全部保留。
    message = await importFinanceFile(yimuSampleCsv('yimu-header-only.csv', []));
    expect(message).toContain('已导入');
    bill = useBillDetailStore.getState();
    expect(bill.expenseItems['2027-01']).toBeUndefined();
    expect(bill.expenseItems['2027-02']).toBeUndefined();
    expect(bill.hasOverride).toBe(true);
    monthly = useMonthlyStore.getState().records.find((r) => r.yearMonth === '2027-01');
    expect(monthly!.totalExpense).toBe(478);
    monthly = useMonthlyStore.getState().records.find((r) => r.yearMonth === '2027-02');
    expect(monthly!.totalExpense).toBe(165);
  });
});