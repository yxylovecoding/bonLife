import type { InvestKey, RebalanceResult } from '../models/types';
import type { HolidayDataByYear } from '../utils/holidays';

export type RecurringInvestments = Partial<Record<InvestKey, number>>;

export function calcRemainingRecurringInvestments(
  today: Date,
  holidays: HolidayDataByYear = {},
): RecurringInvestments {
  const year = today.getFullYear();
  const month = today.getMonth();
  const cursor = new Date(year, month, today.getDate());
  let days = 0;
  for (; cursor.getMonth() === month; cursor.setDate(cursor.getDate() + 1)) {
    const weekday = cursor.getDay();
    const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
    // 基金周末不申购，调休上班也不增加定投次数。
    if (weekday !== 0 && weekday !== 6 && !holidays[year]?.[key]?.isOffDay) days++;
  }
  return { us: days * 20, asia: days * 20 };
}

export function actualRecurringInvestments(
  suggested: RebalanceResult,
  caps: RecurringInvestments,
): RecurringInvestments {
  const actual: RecurringInvestments = {};
  for (const key of Object.keys(suggested) as InvestKey[]) {
    const cap = Math.max(caps[key] ?? 0, 0);
    if (suggested[key] > 0 && cap > 0) actual[key] = Math.min(suggested[key], cap);
  }
  return actual;
}

export function deductRecurringInvestments(
  suggested: RebalanceResult,
  caps: RecurringInvestments,
): RebalanceResult {
  const result = { ...suggested };
  for (const key of Object.keys(result) as InvestKey[]) {
    const cap = Math.max(caps[key] ?? 0, 0);
    // 定投只吃掉本类需加，且不超过上限；赎回建议不受影响。
    if (result[key] > 0 && cap > 0) result[key] = Math.max(result[key] - cap, 0);
  }
  return result;
}
