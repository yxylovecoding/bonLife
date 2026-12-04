import type { InvestKey, MonthlyRecord } from '../models/types';
import { getCategoryProfit } from './investRecords';
import { summarizeInvestPositionItems } from './investPositionItems';

export const RETURN_CATEGORY_KEYS: readonly InvestKey[] = [
  'us', 'asia', 'eu', 'a', 'longBond', 'usBond', 'gold',
];

export type CategoryProfits = Record<InvestKey, number | null>;

export interface PeriodProfits {
  total: number | null;
  byCategory: CategoryProfits;
}

export interface InvestReturnCalendar {
  allTime: PeriodProfits;
  byMonth: Record<string, PeriodProfits>;
  byYear: Record<string, PeriodProfits>;
  earliestYear: number;
  currentYear: number;
  asOfMonth: string;
}

const roundMoney = (value: number) => Math.round(value * 100) / 100;

function emptyProfits(): CategoryProfits {
  return { us: null, eu: null, asia: null, a: null, longBond: null, usBond: null, gold: null };
}

function cumulativeProfits(record: MonthlyRecord): CategoryProfits {
  const result = emptyProfits();
  const items = record.investPositionItems;
  const summary = items === undefined ? null : summarizeInvestPositionItems(items);
  for (const key of RETURN_CATEGORY_KEYS) {
    const hasItems = (items?.[key]?.length ?? 0) > 0;
    const value = summary && hasItems
      ? summary.holdingProfitByCategory[key] + summary.historicalProfitByCategory[key]
      : getCategoryProfit(record, key);
    result[key] = value !== null && Number.isFinite(value) ? roundMoney(value) : null;
  }
  return result;
}

function monthDifference(current: CategoryProfits, previous: CategoryProfits | null): CategoryProfits {
  const result = emptyProfits();
  if (!previous) return result;
  for (const key of RETURN_CATEGORY_KEYS) {
    const currentValue = current[key];
    const previousValue = previous[key];
    result[key] = currentValue !== null && previousValue !== null
      ? roundMoney(currentValue - previousValue)
      : null;
  }
  return result;
}

function categoryTotal(profits: CategoryProfits): number | null {
  let total = 0;
  let hasValue = false;
  for (const key of RETURN_CATEGORY_KEYS) {
    const value = profits[key];
    if (value === null || !Number.isFinite(value)) continue;
    total += value;
    hasValue = true;
  }
  return hasValue ? roundMoney(total) : null;
}

function overallMonthlyProfit(record: MonthlyRecord, previous?: MonthlyRecord): number | null {
  if (!previous || !Number.isFinite(record.accumulatedProfit) || !Number.isFinite(previous.accumulatedProfit)) return null;
  return roundMoney(record.accumulatedProfit - previous.accumulatedProfit);
}

export function buildInvestReturnCalendar(
  records: readonly MonthlyRecord[],
  asOfDate: string,
): InvestReturnCalendar {
  const asOfMonth = asOfDate.slice(0, 7);
  const currentYear = Number(asOfDate.slice(0, 4));
  const visible = records
    .filter((record) => /^\d{4}-\d{2}$/.test(record.yearMonth) && record.yearMonth <= asOfMonth)
    .sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));
  const cumulative = new Map(visible.map((record) => [record.yearMonth, cumulativeProfits(record)]));

  const byMonth: Record<string, PeriodProfits> = {};
  for (let index = 0; index < visible.length; index += 1) {
    const record = visible[index];
    // 以最近一次有记录的月份为基准，缺月不插值也不丢弃这段区间的收益。
    const previous = index > 0 ? visible[index - 1] : undefined;
    const byCategory = monthDifference(
      cumulative.get(record.yearMonth)!,
      previous ? cumulative.get(previous.yearMonth)! : null,
    );
    byMonth[record.yearMonth] = {
      total: categoryTotal(byCategory) ?? overallMonthlyProfit(record, previous),
      byCategory,
    };
  }

  const byYear: Record<string, PeriodProfits> = {};
  for (const record of visible) {
    const year = record.yearMonth.slice(0, 4);
    const month = byMonth[record.yearMonth];
    const yearProfits = byYear[year] ?? { total: null, byCategory: emptyProfits() };
    for (const key of RETURN_CATEGORY_KEYS) {
      const value = month.byCategory[key];
      if (value === null) continue;
      yearProfits.byCategory[key] = roundMoney((yearProfits.byCategory[key] ?? 0) + value);
    }
    if (month.total !== null) yearProfits.total = roundMoney((yearProfits.total ?? 0) + month.total);
    byYear[year] = yearProfits;
  }

  const latest = visible[visible.length - 1];
  const allTimeCategory = latest ? cumulative.get(latest.yearMonth)! : emptyProfits();
  const allTime: PeriodProfits = {
    byCategory: allTimeCategory,
    total: categoryTotal(allTimeCategory)
      ?? (latest && Number.isFinite(latest.accumulatedProfit) ? roundMoney(latest.accumulatedProfit) : null),
  };

  return {
    allTime,
    byMonth,
    byYear,
    earliestYear: latest ? Number(visible[0].yearMonth.slice(0, 4)) : currentYear,
    currentYear,
    asOfMonth,
  };
}
