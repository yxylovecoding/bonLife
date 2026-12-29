import type { InvestKey, InvestPositionGroupKey, MonthlyRecord } from '../models/types';
import { getCategoryProfit } from './investRecords';
import { summarizeInvestPositionItems, type InvestPositionSummary } from './investPositionItems';
import { hasInvestmentEndingState } from './investmentRollover';

export const RETURN_CATEGORY_KEYS: readonly InvestKey[] = [
  'us', 'asia', 'eu', 'a', 'longBond', 'usBond', 'gold',
];

export type CategoryProfits = Record<InvestKey, number | null>;

export interface PeriodProfits {
  total: number | null;
  byCategory: CategoryProfits;
  uncategorized: number | null;
}

export interface InvestItemReturn {
  id: string;
  name: string;
  value: number;
}

export type InvestItemReturns = Partial<Record<InvestPositionGroupKey, InvestItemReturn[]>>;

// 旧汇总在结转后可能换了编号，仍沿用迁移时的名称。
export function isLegacySummaryName(name: string): boolean {
  return /^原(?:未分类收益|理财总额|(?:美股|欧股|亚股|A股|长债|美债|黄金)(?:汇总|历史))$/.test(name.trim());
}

export interface InvestReturnCalendar {
  allTime: PeriodProfits;
  byMonth: Record<string, PeriodProfits>;
  byYear: Record<string, PeriodProfits>;
  earliestYear: number;
  currentYear: number;
  asOfMonth: string;
}

export function suggestedReturnGroupName(names: string[]): string {
  const first = names[0]?.trim() ?? '';
  if (names.length < 2) return first;
  for (let length = first.length; length >= 2; length -= 1) {
    for (let start = 0; start + length <= first.length; start += 1) {
      const common = first.slice(start, start + length).replace(/^[\s\-_·（(【\[]+|[\s\-_·）)】\]]+$/gu, '').trim();
      if (common.length >= 2 && names.slice(1).every((name) => name.includes(common))) return common;
    }
  }
  return first;
}
const roundMoney = (value: number) => Math.round(value * 100) / 100;

function emptyPeriod(): PeriodProfits {
  return {
    total: null,
    byCategory: { us: null, eu: null, asia: null, a: null, longBond: null, usBond: null, gold: null },
    uncategorized: null,
  };
}

function uncategorizedProfit(total: number | null, byCategory: CategoryProfits): number | null {
  if (total === null) return null;
  const categorized = RETURN_CATEGORY_KEYS.reduce((sum, key) => sum + (byCategory[key] ?? 0), 0);
  return roundMoney(total - categorized);
}

function cumulativeProfits(record: MonthlyRecord, currentSummary?: InvestPositionSummary): PeriodProfits {
  const result = emptyPeriod();
  const items = record.investPositionItems;
  const summary = items === undefined ? undefined : currentSummary ?? summarizeInvestPositionItems(items);
  for (const key of RETURN_CATEGORY_KEYS) {
    const value = summary
      ? (items?.[key]?.length ? summary.holdingProfitByCategory[key] + summary.historicalProfitByCategory[key] : null)
      : getCategoryProfit(record, key);
    if (value === null || !Number.isFinite(value)) continue;
    result.byCategory[key] = roundMoney(value);
  }
  const total = summary?.totalProfitCny ?? record.accumulatedProfit;
  result.total = Number.isFinite(total) ? roundMoney(total) : null;
  result.uncategorized = uncategorizedProfit(result.total, result.byCategory);
  return result;
}

function difference(current: number | null, previous: number | null): number | null {
  return current !== null && previous !== null ? roundMoney(current - previous) : null;
}

function monthDifference(
  current: PeriodProfits,
  previous: PeriodProfits,
  currentItemized: boolean,
  previousItemized: boolean,
): PeriodProfits {
  const result = emptyPeriod();
  result.total = difference(current.total, previous.total);
  for (const key of RETURN_CATEGORY_KEYS) {
    const currentValue = current.byCategory[key];
    const previousValue = previous.byCategory[key];
    if (currentValue === null && previousValue === null) continue;
    result.byCategory[key] = difference(
      currentValue ?? (currentItemized ? 0 : null),
      previousValue ?? (previousItemized ? 0 : null),
    );
  }
  result.uncategorized = uncategorizedProfit(result.total, result.byCategory);
  return result;
}

function addProfit(total: number | null, value: number | null): number | null {
  return value === null ? total : roundMoney((total ?? 0) + value);
}

export function buildInvestReturnCalendar(
  records: readonly MonthlyRecord[],
  asOfDate: string,
  currentSummary?: InvestPositionSummary,
): InvestReturnCalendar {
  const asOfMonth = asOfDate.slice(0, 7);
  const currentYear = Number(asOfDate.slice(0, 4));
  const visible = records
    .filter((record) => /^\d{4}-(0[1-9]|1[0-2])$/.test(record.yearMonth) && record.yearMonth <= asOfMonth
      && hasInvestmentEndingState(record))
    .sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));

  const byMonth: Record<string, PeriodProfits> = {};
  const byYear: Record<string, PeriodProfits> = {};
  let previous: PeriodProfits | undefined;
  let previousItemized = false;
  for (const record of visible) {
    const current = cumulativeProfits(record, record.yearMonth === asOfMonth ? currentSummary : undefined);
    const currentItemized = record.investPositionItems !== undefined;
    // 缺月时沿用最近一份投资记录作为基准。
    const month = previous ? monthDifference(current, previous, currentItemized, previousItemized) : emptyPeriod();
    byMonth[record.yearMonth] = month;

    const year = record.yearMonth.slice(0, 4);
    const annual = byYear[year] ?? emptyPeriod();
    annual.total = addProfit(annual.total, month.total);
    annual.uncategorized = addProfit(annual.uncategorized, month.uncategorized);
    for (const key of RETURN_CATEGORY_KEYS) {
      annual.byCategory[key] = addProfit(annual.byCategory[key], month.byCategory[key]);
    }
    byYear[year] = annual;
    previous = current;
    previousItemized = currentItemized;
  }

  return {
    allTime: previous ?? emptyPeriod(),
    byMonth,
    byYear,
    earliestYear: visible.length ? Number(visible[0].yearMonth.slice(0, 4)) : currentYear,
    currentYear,
    asOfMonth,
  };
}

export function buildInvestItemReturns(
  records: readonly MonthlyRecord[],
  asOfDate: string,
  period: string | null,
  currentSummary?: InvestPositionSummary,
): InvestItemReturns {
  const asOfMonth = asOfDate.slice(0, 7);
  const visible = records.filter((record) => record.yearMonth <= asOfMonth && record.investPositionItems)
    .sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));
  const totals = new Map<string, InvestItemReturn & { category: InvestPositionGroupKey }>();
  let previous = new Map<string, number>();
  let previousItems = new Map<string, { category: InvestPositionGroupKey; id: string; name: string }>();
  for (const [index, record] of visible.entries()) {
    const summary = record.yearMonth === asOfMonth && currentSummary
      ? currentSummary : summarizeInvestPositionItems(record.investPositionItems!);
    const current = new Map<string, number>();
    const currentItems = new Map<string, { category: InvestPositionGroupKey; id: string; name: string }>();
    if (period === null) totals.clear();
    for (const [category, items] of Object.entries(record.investPositionItems!) as [InvestPositionGroupKey, NonNullable<MonthlyRecord['investPositionItems']>[InvestPositionGroupKey]][]) {
      for (const item of items ?? []) {
        const key = category + ':' + item.id;
        current.set(key, summary.metricsById[item.id]?.totalProfitCny ?? 0);
        currentItems.set(key, { category, id: item.id, name: item.name });
        if (period === null || period === record.yearMonth || period === record.yearMonth.slice(0, 4)) {
          const value = period === null
            ? current.get(key)!
            : index ? roundMoney(current.get(key)! - (previous.get(key) ?? 0)) : 0;
          const prior = totals.get(key);
          totals.set(key, { category, id: item.id, name: item.name, value: roundMoney((prior?.value ?? 0) + value) });
        }
      }
    }
    if (index && period !== null && (period === record.yearMonth || period === record.yearMonth.slice(0, 4))) {
      for (const [key, oldValue] of previous) {
        if (current.has(key)) continue;
        const oldItem = previousItems.get(key)!;
        const prior = totals.get(key);
        totals.set(key, { ...oldItem, value: roundMoney((prior?.value ?? 0) - oldValue) });
      }
    }
    previous = current;
    previousItems = currentItems;
  }
  const result: InvestItemReturns = {};
  for (const item of totals.values()) {
    // 旧账每月各有一条汇总。先算完整个期间的差额，再略去抵消为零的占位行。
    if (item.value === 0 && (/^legacy-(?:\d{4}-\d{2}|month)-/.test(item.id) || isLegacySummaryName(item.name))) continue;
    (result[item.category] ??= []).push({ id: item.id, name: item.name, value: item.value });
  }
  return result;
}
