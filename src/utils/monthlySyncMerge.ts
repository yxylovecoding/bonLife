import { mergeSyncValue, sameSyncValue } from './syncMerge.js';

type Data = Record<string, unknown>;
const object = (value: unknown): Data | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
const rows = (value: unknown): Data[] => {
  const records = object(value)?.records;
  return Array.isArray(records) ? records.filter((row): row is Data => Boolean(object(row)) && typeof row.yearMonth === 'string') : [];
};
const revision = (row: Data) => Number(row.investmentInheritanceRevision) || 0;
export class MonthlySyncConflict extends Error { constructor() { super('另一设备已更新理财月结，本机编辑已保留，请核对并刷新后再保存'); } }
const investmentFields = ['accumulatedProfit', 'manualAccumulatedProfit', 'investTotal', 'investBreakdown', 'investBreakdownProfit',
  'investProfitComponents', 'investBreakdownPastProfit', 'investPastProfitComponents', 'investPositionItems', 'investmentTransactions',
  'importedInvestmentTransactionIds', 'lastInvestmentMailUid', 'investmentEditedAt', 'investmentRolledOverFrom',
  'investmentInheritanceRevision', 'investmentCategoryRepairVersion'];

/** A stale whole-ledger upload must not roll back a month-close or inheritance update.
 * Merge independent edits against the original baseline; preserve newer investment snapshots
 * atomically, rather than field-merging old quantities with newer cost/profit figures. */
export function mergeMonthlySync(base: unknown, local: unknown, cloud: unknown): unknown {
  if (!object(cloud)) return local;
  const localRows = new Map(rows(local).map(row => [row.yearMonth, row]));
  const baseRows = new Map(rows(base).map(row => [row.yearMonth, row]));
  const merged = object(mergeSyncValue(base, local, cloud));
  if (!merged) return cloud;
  const mergedRows = new Map(rows(merged).map(row => [row.yearMonth, row]));
  for (const remote of rows(cloud)) {
    const incoming = localRows.get(remote.yearMonth);
    if (incoming && revision(remote) <= revision(incoming)) continue;
    if (!incoming && !baseRows.has(remote.yearMonth)) { mergedRows.set(remote.yearMonth, remote); continue; }
    if (revision(remote) === 0) continue;
    const original = baseRows.get(remote.yearMonth);
    // Do not silently discard a genuine manual holding edit or imported trade.
    if (incoming && original && ['investmentEditedAt', 'investmentTransactions', 'importedInvestmentTransactionIds'].some(field =>
      !sameSyncValue(incoming[field], original[field]) && !sameSyncValue(incoming[field], remote[field]))) {
      throw new MonthlySyncConflict();
    }
    const result = { ...(mergedRows.get(remote.yearMonth) ?? remote) };
    for (const field of investmentFields) {
      if (Object.prototype.hasOwnProperty.call(remote, field)) result[field] = remote[field];
      else delete result[field];
    }
    mergedRows.set(remote.yearMonth, result);
  }
  return { ...merged, records: [...mergedRows.values()] };
}

export function isStaleLegacyMonthlyUpload(local: unknown, cloud: unknown): boolean {
  const incoming = new Map(rows(local).map(row => [row.yearMonth, row]));
  return rows(cloud).some(row => revision(row) > revision(incoming.get(row.yearMonth) ?? {}));
}
