import { createHash } from 'node:crypto';
import { kv as accountKv } from './_accountKv.js';
import { authorizeAccountScope, runAccountRequest } from './_accountScope.js';

// 收支查询读网页原账本（TEA-14558 一木只读范围）：收支流水由一木经网页原导入流程落账，
// 网页、小工具与 PA 查询同一份数据。本模块与网页 api/sync 同键同格式只读取数：
// 'bill-details'（expenseItems/incomeItems 按月数组）与 'monthly-records'。
// 小工具与 PA 不提供收支新增、修改、删除——本模块不含任何写入脚本或确认入口。

export const LEDGER_BILL_KEY = 'bill-details';
export const LEDGER_MONTHLY_KEY = 'monthly-records';

export interface LedgerItem {
  date: string; category: string; subcategory: string;
  amount: number; account: string; tags: string; note: string;
}
export interface LedgerRecord {
  id: string; date: string; title: string; direction: string;
  amount: string; category: string;
}
export interface LedgerState {
  bill: Record<string, unknown> | null;
  monthly: Record<string, unknown> | null;
  billJson: string;
  monthlyJson: string;
}

const DIRECTION_EXPENSE = '支出';
const DIRECTION_INCOME = '收入';
const YM_RE = /^\d{4}-\d{2}/;

function sourceObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function rawMonthArray(bill: Record<string, unknown> | null, arrayKey: string, ym: string): unknown[] {
  const months = sourceObject(bill?.[arrayKey]);
  const value = months[ym];
  return Array.isArray(value) ? value : [];
}

function validItem(value: unknown): LedgerItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (typeof item.date !== 'string' || !YM_RE.test(item.date)) return null;
  if (typeof item.amount !== 'number' || !Number.isFinite(item.amount)) return null;
  return {
    date: item.date,
    category: typeof item.category === 'string' ? item.category : '',
    subcategory: typeof item.subcategory === 'string' ? item.subcategory : '',
    amount: item.amount,
    account: typeof item.account === 'string' ? item.account : '',
    tags: typeof item.tags === 'string' ? item.tags : '',
    note: typeof item.note === 'string' ? item.note : '',
  };
}

// 只保留可记录使用的条目（日期与金额有效）；损坏条目跳过，不影响其余记录。
function monthItems(bill: Record<string, unknown> | null, direction: string, ym: string): LedgerItem[] {
  const arrayKey = direction === DIRECTION_EXPENSE ? 'expenseItems' : 'incomeItems';
  return rawMonthArray(bill, arrayKey, ym).map(validItem)
    .filter((item): item is LedgerItem => item !== null);
}

function contentKey(item: LedgerItem): string {
  return `${item.date}|${item.amount}|${item.category}|${item.subcategory}|${item.note}`;
}

// 记录编号＝内容派生哈希（内容键与网页 assignExpenseIds 同族，另含收支方向与同内容序号）；
// 只用小写字母数字，满足微信端 OpenAPI 的编号校验。
function ledgerRecordId(item: LedgerItem, direction: string, dupIdx: number): string {
  const key = `${contentKey(item)}|${direction}|${dupIdx}`;
  return `blx${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
}

function dupIdxMap(items: LedgerItem[]): number[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const key = contentKey(item);
    const dup = seen.get(key) ?? 0;
    seen.set(key, dup + 1);
    return dup;
  });
}

function mapItem(item: LedgerItem, direction: string, id: string): LedgerRecord {
  return {
    id, date: item.date.slice(0, 10),
    title: item.subcategory || item.note, direction,
    amount: String(item.amount), category: item.category,
  };
}

function withIds(items: LedgerItem[], direction: string): LedgerRecord[] {
  const dups = dupIdxMap(items);
  return items.map((item, index) => mapItem(item, direction, ledgerRecordId(item, direction, dups[index])));
}

export async function readLedgerState(accountId: string): Promise<LedgerState> {
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const [bill, monthly] = await Promise.all([
      accountKv.get<Record<string, unknown>>(LEDGER_BILL_KEY),
      accountKv.get<Record<string, unknown>>(LEDGER_MONTHLY_KEY),
    ]);
    const billObject = bill && typeof bill === 'object' && !Array.isArray(bill) ? bill : null;
    const monthlyObject = monthly && typeof monthly === 'object' && !Array.isArray(monthly) ? monthly : null;
    return {
      bill: billObject,
      monthly: monthlyObject,
      billJson: billObject ? JSON.stringify(billObject) : '',
      monthlyJson: monthlyObject ? JSON.stringify(monthlyObject) : '',
    };
  });
}

// 查询：按月遍历明细并映射为工具记录形态，可按日期过滤；非法条目跳过，不影响其余记录。
// 由已读取的账本状态生成记录（完整性判断与记录生成用同一份数据，避免两次读取不一致）。
export function ledgerRecordsFromState(state: LedgerState, date?: string): LedgerRecord[] {
  const records: LedgerRecord[] = [];
  for (const direction of [DIRECTION_EXPENSE, DIRECTION_INCOME]) {
    const source = sourceObject(state.bill?.[direction === DIRECTION_EXPENSE ? 'expenseItems' : 'incomeItems']);
    for (const ym of Object.keys(source).sort()) {
      if (!YM_RE.test(ym)) continue;
      records.push(...withIds(monthItems(state.bill, direction, ym), direction));
    }
  }
  const filtered = date ? records.filter((record) => record.date === date) : records;
  return filtered.sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1
    : left.id.localeCompare(right.id)));
}

export async function readLedgerRecords(accountId: string, date?: string): Promise<LedgerRecord[]> {
  return ledgerRecordsFromState(await readLedgerState(accountId), date);
}

// 有效明细判定（查询完整性用）：网页默认同步上传的是空壳（hasOverride:false、空明细数组），
// 对象存在不代表已导入；只有明细中确有有效条目（日期与金额有效）才算数据可用。
// 不依赖导入标记，兼容存量有效旧数据（无标记但明细有效同样算完整）。
export function ledgerHasValidDetails(state: LedgerState): boolean {
  for (const direction of [DIRECTION_EXPENSE, DIRECTION_INCOME]) {
    const source = sourceObject(state.bill?.[direction === DIRECTION_EXPENSE ? 'expenseItems' : 'incomeItems']);
    for (const ym of Object.keys(source)) {
      if (!YM_RE.test(ym)) continue;
      if (monthItems(state.bill, direction, ym).length > 0) return true;
    }
  }
  return false;
}

// 月汇总是否有实际金额：有金额而缺明细＝来源不全；全零视同无汇总（默认空态）。
export function ledgerMonthlyHasTotals(state: LedgerState): boolean {
  const records = Array.isArray(state.monthly?.records) ? state.monthly.records : [];
  return records.some((record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
    const entry = record as Record<string, unknown>;
    const income = Number(entry.income);
    const totalExpense = Number(entry.totalExpense);
    return (Number.isFinite(income) && Math.abs(income) > 0.01)
      || (Number.isFinite(totalExpense) && Math.abs(totalExpense) > 0.01);
  });
}

// 查询范围（月份）内的来源缺口：按查询涉及的月份与收支方向逐对核对，
// 「月汇总有金额（支出看 totalExpense、收入看 income）而对应明细为零条」即为缺口。
// months 为 null 时取全部月份＝明细出现的月份与月汇总出现的月份的并集。
// 用其他月份或另一方向的明细不能替本范围判定完整（部分月份再导入后网页保留旧汇总）。
export function ledgerScopeHasGaps(state: LedgerState, months: string[] | null): boolean {
  const monthlyByYm = new Map<string, Record<string, unknown>>();
  const monthlyRecords = Array.isArray(state.monthly?.records) ? state.monthly.records : [];
  for (const record of monthlyRecords) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const entry = record as Record<string, unknown>;
    if (typeof entry.yearMonth === 'string' && YM_RE.test(entry.yearMonth)) monthlyByYm.set(entry.yearMonth, entry);
  }
  let scope: string[];
  if (months) {
    scope = months;
  } else {
    const all = new Set<string>();
    for (const direction of [DIRECTION_EXPENSE, DIRECTION_INCOME]) {
      const source = sourceObject(state.bill?.[direction === DIRECTION_EXPENSE ? 'expenseItems' : 'incomeItems']);
      for (const ym of Object.keys(source)) {
        if (YM_RE.test(ym)) all.add(ym);
      }
    }
    for (const ym of monthlyByYm.keys()) all.add(ym);
    scope = [...all].sort();
  }
  for (const ym of scope) {
    const entry = monthlyByYm.get(ym);
    for (const direction of [DIRECTION_EXPENSE, DIRECTION_INCOME]) {
      if (monthItems(state.bill, direction, ym).length > 0) continue;
      const raw = entry ? (direction === DIRECTION_EXPENSE ? entry.totalExpense : entry.income) : undefined;
      const amount = Number(raw);
      if (Number.isFinite(amount) && Math.abs(amount) > 0.01) return true;
    }
  }
  return false;
}