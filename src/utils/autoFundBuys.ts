import { replaceAccount, transactionAccount } from './investmentAccounts';
import type { InvestKey, InvestPositionItem, InvestPositionItems, InvestmentTransactionRecord, MonthlyRecord, PendingInvestmentBuy } from '../models/types';
import { canonicalInvestmentSymbol } from './investmentInstrument';
import { syncInvestPositionItems } from './investPositionItems';
import { applyInvestmentTransaction, cloneInvestPositionItems, investmentApplicationOrder, nextInvestmentApplicationOrder, updatePendingBuyFromTransaction } from './investmentRollover';
import type { PendingFundEstimate } from './pendingFundEstimate';
import { coveredByAlipayCorrection } from './investmentCorrectionBoundary';

const roundShares = (value: number) => Math.round(value * 10_000) / 10_000;
const sameSymbol = (left: string, right: string) => canonicalInvestmentSymbol(left) === canonicalInvestmentSymbol(right);

function monthEnd(yearMonth: string) {
  const [year, month] = yearMonth.split('-').map(Number);
  const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${yearMonth}-${String(day).padStart(2, '0')}`;
}

export function matchesInvestmentOrder(
  transaction: InvestmentTransactionRecord | PendingInvestmentBuy,
  entry: PendingInvestmentBuy | InvestmentTransactionRecord,
  allowAmountChange = false,
) {
  if (('side' in transaction && transaction.side !== 'buy') || !sameSymbol(transaction.symbol, entry.symbol)
    || transaction.currency.toUpperCase() !== entry.currency.toUpperCase()) return false;
  if (('ledgerTransactionId' in entry && entry.ledgerTransactionId === transaction.id)
    || ('ledgerTransactionId' in transaction && transaction.ledgerTransactionId === entry.id)) return true;
  if (transaction.orderId && entry.orderId) return transaction.orderId === entry.orderId;
  if ((entry.id.startsWith('alipay:') || ('notBefore' in entry && entry.notBefore)
    || ('autoBuy' in entry && entry.autoBuy?.alipayAsOf) || ('autoBuy' in transaction && transaction.autoBuy?.alipayAsOf))
    && entry.operationAt === transaction.operationAt && (allowAmountChange
      || (entry.amount !== undefined && transaction.amount !== undefined && Math.abs(entry.amount - transaction.amount) < 0.005))) return true;
  const baseKey = 'baseMatchKey' in entry ? entry.baseMatchKey : entry.pendingBaseMatchKey;
  const matchKey = 'matchKey' in entry ? entry.matchKey : entry.pendingMatchKey;
  const transactionKey = 'matchKey' in transaction ? transaction.matchKey : transaction.pendingMatchKey;
  const transactionBaseKey = 'baseMatchKey' in transaction ? transaction.baseMatchKey : transaction.pendingBaseMatchKey;
  return Boolean((matchKey && transactionKey === matchKey)
    || (allowAmountChange && baseKey && transactionBaseKey === baseKey));
}

export function bookPendingFundBuy(
  record: MonthlyRecord,
  pendingId: string,
  estimate: PendingFundEstimate,
  now = Date.now(),
): MonthlyRecord {
  const items = cloneInvestPositionItems(record.investPositionItems);
  const found = Object.entries(items).flatMap(([groupKey, group]) => (group ?? []).flatMap((item) =>
    (item.pendingBuys ?? []).filter((pending) => pending.id === pendingId).map((pending) => ({ groupKey, item, pending }))));
  if (found.length !== 1) return record;
  const { pending, item, groupKey } = found[0];
  if (coveredByAlipayCorrection(item, pending) || (pending.notBefore && pending.notBefore > new Date(now + 8 * 3_600_000).toISOString().slice(0, 10))) return record;
  if (pending.booking || groupKey === 'account' || groupKey === 'aggregate'
    || !(pending.amount && pending.amount > 0) || !(estimate.shares > 0) || !(estimate.price > 0)) return record;
  const ledger = record.investmentTransactions ?? [];
  const linked = pending.ledgerTransactionId ? ledger.find((transaction) => transaction.id === pending.ledgerTransactionId) : undefined;
  if (pending.ledgerTransactionId && (!linked || linked.side !== 'buy' || !sameSymbol(linked.symbol, pending.symbol))) return record;
  const sameOrders = Object.values(items).flatMap((group) => (group ?? []).flatMap((position) => position.pendingBuys ?? []))
    .filter((candidate) => pending.orderId ? candidate.orderId === pending.orderId : candidate.baseMatchKey === pending.baseMatchKey);
  if (sameOrders.length !== 1) return record;
  const existing = ledger.find((transaction) => transaction !== linked && matchesInvestmentOrder(transaction, pending));
  if (existing?.side === 'buy' && existing.shares > 0) {
    const group = (items[groupKey as InvestKey] ?? []).map((candidate) => candidate.id === item.id ? {
      ...candidate,
      pendingBuys: candidate.pendingBuys?.map((entry) => entry.id === pending.id ? {
        ...entry,
        booking: {
          transactionId: existing.id,
          date: existing.date,
          navDate: existing.autoBuy?.navDate ?? existing.date,
          shares: existing.shares,
          price: existing.price,
          beforeFee: existing.autoBuy?.beforeFee ?? false,
        },
      } : entry),
    } : candidate);
    items[groupKey as InvestKey] = group;
    return {
      ...syncInvestPositionItems(record, items),
      investmentInheritanceRevision: (record.investmentInheritanceRevision ?? 0) + 1,
    };
  }
  if (existing) return record;
  // A confirmation for an earlier month belongs on that month, so the next month's first day stays equal to the previous close.
  if (pending.operationAt.slice(0, 7) < record.yearMonth) return record;
  const effectiveDate = pending.notBefore ?? estimate.navDate;
  let date = effectiveDate < `${record.yearMonth}-01` ? `${record.yearMonth}-01` : effectiveDate;
  if (date.slice(0, 7) > record.yearMonth) date = monthEnd(record.yearMonth);
  if (date.slice(0, 7) !== record.yearMonth) return record;
  const transaction: InvestmentTransactionRecord = {
    ...linked,
    id: linked?.id ?? `auto-invest:${pending.id}`, date, side: 'buy', name: pending.name, symbol: canonicalInvestmentSymbol(pending.symbol),
    groupKey: groupKey as InvestKey, shares: linked?.shares ?? estimate.shares, price: linked?.price ?? estimate.price, fee: linked?.fee ?? pending.fee ?? 0,
    currency: pending.currency, quoteSource: 'eastmoney-fund', amount: pending.amount, costFromAmount: true,
    operationAt: pending.operationAt, occurredAt: pending.operationAt, account: pending.account, orderId: pending.orderId,
    pendingMatchKey: pending.matchKey, pendingBaseMatchKey: pending.baseMatchKey,
    applicationOrder: nextInvestmentApplicationOrder(ledger),
    positionBefore: { shares: item.shares ?? 0, costPrice: item.costPrice ?? 0 },
    autoBuy: {
      pendingId, status: linked ? 'reconciled' : 'estimated', navDate: estimate.navDate, beforeFee: linked ? false : estimate.beforeFee,
      beforeShares: item.shares ?? 0, beforeCostPrice: item.costPrice ?? 0,
      previousTransactionIds: ledger.map((entry) => entry.id),
      ...(linked ? { alipayAsOf: item.alipayCorrection?.date } : {}),
    },
  };
  applyInvestmentTransaction(items, transaction);
  updatePendingBuyFromTransaction(items, transaction);
  return {
    ...syncInvestPositionItems(record, items),
    investmentTransactions: linked ? ledger.map((entry) => entry.id === linked.id ? transaction : entry) : [...ledger, transaction],
    investmentInheritanceRevision: (record.investmentInheritanceRevision ?? 0) + 1,
  };
}

function positionForSymbol(items: InvestPositionItems | undefined, symbol: string) {
  for (const [key, group] of Object.entries(items ?? {})) {
    if (key === 'account' || key === 'aggregate') continue;
    const item = group?.find((candidate) => sameSymbol(candidate.symbol, symbol));
    if (item) return { key: key as InvestKey, item };
  }
  return null;
}

/** Replace the existing booking and replay its later buys/sells to calculate only the correction. */
export function reconcileAutoFundBuy(records: MonthlyRecord[], actual: InvestmentTransactionRecord) {
  const allBookings = records.flatMap((record) => (record.investmentTransactions ?? [])
    .filter((transaction) => transaction.autoBuy)
    .map((transaction) => ({ record, transaction })));
  const exact = allBookings.filter(({ transaction }) => matchesInvestmentOrder(transaction, actual));
  const candidates = exact.length ? exact : allBookings.filter(({ transaction }) => matchesInvestmentOrder(transaction, actual, true));
  if (candidates.length !== 1) return { matched: candidates.length > 0, records, changedMonths: [] as string[] };
  const { record: owner, transaction: booked } = candidates[0];
  const meta = booked.autoBuy!;
  const replacement: InvestmentTransactionRecord = {
    ...actual, id: booked.id, date: booked.date, groupKey: booked.groupKey, costFromAmount: true,
    applicationOrder: booked.applicationOrder, autoBuy: { ...meta, status: 'reconciled' },
    positionBefore: { shares: meta.beforeShares, costPrice: meta.beforeCostPrice },
  };
  const previousIds = new Set(meta.previousTransactionIds);
  const following = records.filter((record) => record.yearMonth >= owner.yearMonth)
    .sort((a, b) => a.yearMonth.localeCompare(b.yearMonth))
    .flatMap((record) => [...(record.investmentTransactions ?? [])].sort(investmentApplicationOrder)
      .filter((transaction) => transaction.id !== booked.id && !previousIds.has(transaction.id)
        && sameSymbol(transaction.symbol, booked.symbol))
      .map((transaction) => ({ month: record.yearMonth, transaction })));
  const oldItems: InvestPositionItems = { [booked.groupKey]: [{
    id: 'replay', name: booked.name, symbol: booked.symbol, quoteCurrency: booked.currency,
    status: 'active', shares: meta.beforeShares, costPrice: meta.beforeCostPrice, historicalProfitCny: 0,
  }] };
  const newItems = cloneInvestPositionItems(oldItems);
  applyInvestmentTransaction(oldItems, booked);
  applyInvestmentTransaction(newItems, replacement);
  const replacements = new Map([[booked.id, replacement]]);
  const changedMonths: string[] = [];
  let cursor = 0;
  const result = new Map(records.map((record) => [record.yearMonth, record]));
  for (const record of [...records].sort((a, b) => a.yearMonth.localeCompare(b.yearMonth))) {
    if (record.yearMonth < owner.yearMonth) continue;
    while (cursor < following.length && following[cursor].month <= record.yearMonth) {
      const transaction = following[cursor++].transaction;
      const before = positionForSymbol(newItems, booked.symbol)!.item;
      const updated = { ...(transaction.autoBuy ? {
        ...transaction, autoBuy: { ...transaction.autoBuy, beforeShares: before.shares ?? 0, beforeCostPrice: before.costPrice ?? 0 },
      } : transaction), positionBefore: { shares: before.shares ?? 0, costPrice: before.costPrice ?? 0 } };
      replacements.set(transaction.id, updated);
      // Simulations use one group even when the position was moved between categories later.
      applyInvestmentTransaction(oldItems, { ...transaction, groupKey: booked.groupKey });
      applyInvestmentTransaction(newItems, { ...updated, groupKey: booked.groupKey });
    }
    const position = positionForSymbol(record.investPositionItems, booked.symbol);
    // A later explicit balance is already authoritative; old estimate revisions must not move it.
    if (position && coveredByAlipayCorrection(position.item, booked)
      && position.item.alipayCorrection?.date !== meta.alipayAsOf) continue;
    const hasBooking = position?.item.pendingBuys?.some((pending) => pending.booking?.transactionId === booked.id);
    if (record.yearMonth !== owner.yearMonth && !hasBooking) continue;
    const items = cloneInvestPositionItems(record.investPositionItems);
    if (position) {
      const oldEnd = positionForSymbol(oldItems, booked.symbol)!.item;
      const newEnd = positionForSymbol(newItems, booked.symbol)!.item;
      const shares = roundShares(Math.max(0, (position.item.shares ?? 0) + (newEnd.shares ?? 0) - (oldEnd.shares ?? 0)));
      const cost = (position.item.shares ?? 0) * (position.item.costPrice ?? 0)
        + (newEnd.shares ?? 0) * (newEnd.costPrice ?? 0) - (oldEnd.shares ?? 0) * (oldEnd.costPrice ?? 0);
      const pendingBuys = (position.item.pendingBuys ?? []).filter((pending) => pending.booking?.transactionId !== booked.id);
      const corrected: InvestPositionItem = {
        ...position.item, shares, costPrice: shares > 0 ? roundShares(Math.max(0, cost) / shares) : position.item.costPrice,
        status: shares > 0 ? position.item.status : 'paused', pendingBuys: pendingBuys.length ? pendingBuys : undefined,
      };
      if (position.item.accounts?.length) {
        const account = transactionAccount(position.item, booked);
        const quantity = roundShares(account.shares + shares - (position.item.shares ?? 0));
        const basis = account.shares * account.costPrice + cost - (position.item.shares ?? 0) * (position.item.costPrice ?? 0);
        Object.assign(corrected, replaceAccount(position.item.accounts, {
          account: account.account, shares: quantity, costPrice: quantity > 0 ? roundShares(basis / quantity) : 0,
        }));
      }
      items[position.key] = items[position.key]?.map((item) => item.id === corrected.id ? corrected : item);
    }
    const next = {
      ...syncInvestPositionItems(record, items),
      investmentTransactions: record.investmentTransactions?.map((transaction) => replacements.get(transaction.id) ?? transaction),
      importedInvestmentTransactionIds: record.yearMonth === owner.yearMonth
        ? [...new Set([...(record.importedInvestmentTransactionIds ?? []), actual.id])]
        : record.importedInvestmentTransactionIds,
    };
    if (JSON.stringify(next) === JSON.stringify(record)) continue;
    result.set(record.yearMonth, { ...next, investmentInheritanceRevision: (record.investmentInheritanceRevision ?? 0) + 1 });
    changedMonths.push(record.yearMonth);
  }
  return { matched: true, records: [...result.values()], changedMonths };
}
