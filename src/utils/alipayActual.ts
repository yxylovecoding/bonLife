import type { AlipayActualFund, AlipayActualOrder, AlipayActualSnapshot, InvestKey, InvestPositionItems } from '../models/types';
import { validConfirmationDate } from './alipayHoldings';
import { canonicalInvestmentSymbol } from './investmentInstrument';
import type { AlipayActualNav } from './alipayActualNav';

type ActualGroupKey = InvestKey | 'japan' | 'unclassified';
const ACTUAL_SECTIONS: { label: string; groups: { key: ActualGroupKey; label: string }[] }[] = [
  { label: '股', groups: [{ key: 'us', label: '美股' }, { key: 'japan', label: '日股' }, { key: 'eu', label: '欧股' }, { key: 'a', label: 'A股' }, { key: 'asia', label: '其他亚股' }] },
  { label: '债', groups: [{ key: 'longBond', label: '长债' }, { key: 'usBond', label: '美债' }] },
  { label: '商', groups: [{ key: 'gold', label: '黄金' }] },
  { label: '待分类', groups: [{ key: 'unclassified', label: '待分类基金' }] },
];

/** Match account categories by exact fund code; ambiguous or missing matches stay visible. */
export function groupAlipayActual(snapshot: AlipayActualSnapshot, items: InvestPositionItems) {
  const categories = new Map<string, Set<InvestKey>>();
  for (const key of ['us', 'eu', 'asia', 'a', 'longBond', 'usBond', 'gold'] as const) {
    for (const item of items[key] ?? []) {
      const symbol = canonicalInvestmentSymbol(item.symbol);
      if (item.quoteSource === 'yahoo' || !/^\d{6}$/.test(symbol)) continue;
      const matches = categories.get(symbol) ?? new Set<InvestKey>();
      matches.add(key);
      categories.set(symbol, matches);
    }
  }
  const fundsByGroup = new Map<ActualGroupKey, AlipayActualFund[]>();
  for (const fund of snapshot.funds) {
    const matches = categories.get(fund.code);
    let key: ActualGroupKey = matches?.size === 1 ? [...matches][0] : 'unclassified';
    if (key === 'asia' && /日经|日本|日股|TOPIX/i.test(fund.name)) key = 'japan';
    fundsByGroup.set(key, [...(fundsByGroup.get(key) ?? []), fund]);
  }
  return ACTUAL_SECTIONS.map((section) => {
    const groups = section.groups.flatMap((group) => {
      const funds = fundsByGroup.get(group.key) ?? [];
      return funds.length ? [{ ...group, funds, totals: summarizeAlipayActual({ ...snapshot, funds, orders: [] }) }] : [];
    });
    return { label: section.label, groups, totals: summarizeAlipayActual({ ...snapshot, funds: groups.flatMap((group) => group.funds), orders: [] }) };
  }).filter((section) => section.groups.length > 0);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('实录格式不正确');
  return value as Record<string, unknown>;
}

function number(value: unknown, label: string, signed = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12 || (!signed && value < 0)) throw new Error(`${label}不正确`);
  return value;
}

function code(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{6}$/.test(value)) throw new Error('基金代码必须为六位数字');
  return value;
}

export class AlipayActualValidationError extends Error {
  constructor(message: string, readonly collection: 'funds' | 'orders', readonly index: number, readonly field: string) {
    super(message);
    this.name = 'AlipayActualValidationError';
  }
}

function rowValidation(collection: 'funds' | 'orders', index: number) {
  const fail = (message: string, field: string): never => { throw new AlipayActualValidationError(message, collection, index, field); };
  const read = <T,>(field: string, action: () => T): T => {
    try { return action(); } catch (cause) { return fail(cause instanceof Error ? cause.message : '数据不正确', field); }
  };
  return { fail, read };
}

/** Import observations only: never turn screenshot money into position shares or ledger entries. */
export function parseAlipayActual(text: string): AlipayActualSnapshot {
  if (text.length > 1_000_000) throw new Error('实录文件过大');
  const source = object(JSON.parse(text));
  if (typeof source.date !== 'string' || !validConfirmationDate(source.date)) throw new Error('实录日期不正确');
  const date = source.date;
  if (!Array.isArray(source.funds) || !source.funds.length || source.funds.length > 500 || !Array.isArray(source.orders) || source.orders.length > 5000) throw new Error('持仓或交易记录不正确');
  const funds = source.funds.map((raw, index): AlipayActualFund => {
    const fund = object(raw);
    const { fail, read } = rowValidation('funds', index);
    const numeric = (field: string, label: string, signed = false) => read(field, () => number(fund[field], label, signed));
    if (typeof fund.name !== 'string' || !fund.name.trim() || fund.name.length > 100) return fail('基金名称不正确', 'name');
    if (fund.amountKind !== 'total' && fund.amountKind !== 'confirmed') return fail('金额类型不正确', 'amountKind');
    if (fund.pendingOrdersComplete !== undefined && typeof fund.pendingOrdersComplete !== 'boolean') return fail('在途核对状态不正确', 'pendingOrdersComplete');
    if ((fund.nav === undefined) !== (fund.navDate === undefined)
      || (fund.navDate !== undefined && (typeof fund.navDate !== 'string' || !validConfirmationDate(fund.navDate) || fund.navDate > date))) return fail('实录净值日期不正确', fund.nav === undefined ? 'nav' : 'navDate');
    if (fund.nav !== undefined && numeric('nav', '实录净值') <= 0) return fail('实录净值不正确', 'nav');
    const totalAmount = numeric('totalAmount', '金额');
    const held = fund.confirmedAmount === undefined ? undefined : numeric('confirmedAmount', '持有金额');
    const pendingBuy = fund.pendingBuyAmount === undefined ? undefined : numeric('pendingBuyAmount', '待确认金额');
    if ((held !== undefined && held > totalAmount + 0.01) || (fund.amountKind === 'total' && pendingBuy !== undefined && pendingBuy > totalAmount + 0.01)
      || (fund.amountKind === 'total' && held !== undefined && pendingBuy !== undefined && held + pendingBuy > totalAmount + 0.01)) return fail('持有金额或待确认金额超过总金额', held !== undefined && held > totalAmount + 0.01 ? 'confirmedAmount' : 'pendingBuyAmount');
    return {
      code: read('code', () => code(fund.code)), name: fund.name.trim(), amountKind: fund.amountKind,
      totalAmount, holdingProfit: numeric('holdingProfit', '持有收益', true),
      ...(fund.shares === undefined ? {} : { shares: numeric('shares', '份额') }),
      ...(fund.costPrice === undefined ? {} : { costPrice: numeric('costPrice', '成本价') }),
      ...(fund.nav === undefined ? {} : { nav: fund.nav as number, navDate: fund.navDate as string }),
      ...(fund.pendingOrdersComplete === undefined ? {} : { pendingOrdersComplete: fund.pendingOrdersComplete as boolean }),
      ...(fund.confirmedAmount === undefined ? {} : { confirmedAmount: held! }),
      ...(fund.pendingBuyAmount === undefined ? {} : { pendingBuyAmount: pendingBuy! }),
    };
  });
  const codes = new Set(funds.map((fund) => fund.code));
  if (codes.size !== funds.length) throw new Error('同一基金重复，请先核对');
  const orders = source.orders.map((raw, index): AlipayActualOrder => {
    const order = object(raw);
    const { fail, read } = rowValidation('orders', index);
    const symbol = read('code', () => code(order.code));
    if (!codes.has(symbol)) return fail('交易记录缺少对应基金', 'code');
    if (typeof order.id !== 'string' || !order.id.trim() || order.id.length > 200) return fail('交易记录缺少唯一编号', 'orderId');
    if (typeof order.operationAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(order.operationAt)
      || !validConfirmationDate(order.operationAt.slice(0, 10)) || order.operationAt.slice(0, 10) > date) return fail('交易时间不正确', 'operationAt');
    if (order.side !== 'buy' && order.side !== 'sell') return fail('交易方向不正确', 'side');
    if (order.unit !== 'CNY' && order.unit !== 'shares') return fail('交易单位不正确', 'unit');
    if (order.status !== 'pending' && order.status !== 'confirmed' && order.status !== 'cancelled' && order.status !== 'unknown') return fail('交易状态不正确', 'status');
    const details: Partial<AlipayActualOrder> = {};
    for (const field of ['navDate', 'confirmationDate', 'expectedConfirmationDate', 'expectedArrivalDate'] as const) {
      const value = order[field];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !validConfirmationDate(value) || value < order.operationAt.slice(0, 10)
        || (!field.startsWith('expected') && value > date)) return fail(field === 'expectedArrivalDate' ? '预计到账日期不正确' : '净值或确认日期不正确', field);
      details[field] = value;
    }
    for (const field of ['confirmedShares', 'nav', 'fee'] as const) {
      if (order[field] !== undefined) details[field] = read(field, () => number(order[field], '确认数据'));
    }
    return { id: order.id.trim(), code: symbol, operationAt: order.operationAt, side: order.side,
      quantity: read('quantity', () => number(order.quantity, '交易数量')), unit: order.unit, status: order.status, ...details };
  });
  const unique = new Map<string, AlipayActualOrder>();
  for (const order of orders) {
    const prior = unique.get(order.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(order)) throw new Error('同一交易编号的内容冲突，请先核对');
    unique.set(order.id, order);
  }
  return { date, funds, orders: [...unique.values()] };
}

export function summarizeAlipayActual(snapshot: AlipayActualSnapshot) {
  const cents = (values: number[]) => values.reduce((sum, value) => sum + Math.round(value * 100), 0) / 100;
  const pending = snapshot.orders.filter((order) => order.status === 'pending' && order.unit === 'CNY');
  const pendingSells = snapshot.orders.filter((order) => order.status === 'pending' && order.side === 'sell');
  return {
    totalAmount: cents(snapshot.funds.map((fund) => fund.totalAmount)),
    holdingProfit: cents(snapshot.funds.map((fund) => fund.holdingProfit)),
    pendingBuy: cents(snapshot.funds.map((fund) => fund.pendingBuyAmount ?? cents(pending.filter((order) => order.code === fund.code && order.side === 'buy').map((order) => order.quantity)))),
    pendingSell: cents(pending.filter((order) => order.side === 'sell').map((order) => order.quantity)),
    pendingSellCount: pendingSells.length,
    pendingSellAmountUnknown: pendingSells.some((order) => order.unit === 'shares'),
    unknownCount: snapshot.orders.filter((order) => order.status === 'unknown').length,
  };
}

export function alipayActualCost(fund: AlipayActualFund): number | null {
  return fund.amountKind === 'confirmed' ? Math.round((fund.totalAmount - fund.holdingProfit) * 100) / 100 : null;
}

/** Estimate from the observed balance, recorded in-flight cash and a dated NAV.
 * Ledger positions are comparison evidence only; they cannot supply a different balance's basis.
 */
export function alipayActualBasis(fund: AlipayActualFund, items: InvestPositionItems, orders: AlipayActualOrder[] = [], automaticNav?: AlipayActualNav) {
  const matches = Object.values(items).flatMap((rows) => rows ?? []).filter((item) =>
    item.status !== 'closed' && item.quoteSource !== 'yahoo' && canonicalInvestmentSymbol(item.symbol) === fund.code);
  const match = matches.length === 1 ? matches[0] : undefined;
  const item = match?.accounts?.length
    ? { ...match, shares: undefined, costPrice: undefined, ...match.accounts.find(row => row.account === '支付宝') }
    : match;
  const finite = (value: number | undefined) => value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
  const actualShares = finite(fund.shares);
  const unique = new Map<string, AlipayActualOrder>();
  let conflict = false;
  for (const order of orders.filter((entry) => entry.code === fund.code)) {
    if (unique.has(order.id) && JSON.stringify(unique.get(order.id)) !== JSON.stringify(order)) conflict = true;
    unique.set(order.id, order);
  }
  const relevant = [...unique.values()];
  const pending = relevant.filter((order) => order.status === 'pending');
  const unavailable = conflict || relevant.some((order) => order.status === 'unknown')
    || pending.some((order) => order.unit !== 'CNY');
  const pendingBuy = finite(fund.pendingBuyAmount) ?? pending.filter((order) => order.side === 'buy' && order.unit === 'CNY')
    .reduce((sum, order) => sum + Math.round(order.quantity * 100), 0) / 100;
  const pendingSell = pending.filter((order) => order.side === 'sell' && order.unit === 'CNY')
    .reduce((sum, order) => sum + Math.round(order.quantity * 100), 0) / 100;
  // Missing manual verification is not missing data: use the recorded orders and label the result 推算.
  // Pending buys are already included in Alipay's displayed amount, while pending sells are not deducted until confirmation.
  const amount = finite(fund.confirmedAmount) ?? (fund.amountKind === 'confirmed' ? fund.totalAmount
    : !unavailable ? Math.round((fund.totalAmount - pendingBuy) * 100) / 100 : null);
  const confirmedAmount = amount !== null && amount >= 0 ? amount : null;
  const quote = automaticNav?.code === fund.code ? automaticNav : undefined;
  const nav = finite(fund.nav ?? quote?.nav);
  const navDate = fund.nav !== undefined ? fund.navDate : quote?.date;
  const estimatedShares = confirmedAmount !== null && nav !== null && nav > 0 && navDate
    ? Math.round((confirmedAmount / nav + Number.EPSILON) * 100) / 100 : null;
  // Cent-rounded balances can only give approximate shares; do not discard a useful estimate.
  const shares = actualShares ?? estimatedShares;
  const amountCost = confirmedAmount !== null ? Math.round((confirmedAmount - fund.holdingProfit) * 100) / 100 : null;
  const confirmedCost = amountCost !== null && amountCost >= 0 ? amountCost : null;
  const explicitPrice = finite(fund.costPrice);
  const costPrice = explicitPrice ?? (confirmedCost !== null && shares !== null && shares > 0 ? confirmedCost / shares : null);
  const costTotal = confirmedCost ?? (actualShares !== null && explicitPrice !== null ? Math.round(actualShares * explicitPrice * 100) / 100 : null);
  const currency = (item?.quoteCurrency || item?.lastCurrency || 'CNY').toUpperCase();
  const bookMismatch = (shares !== null && finite(item?.shares) !== null && Math.abs(shares - item!.shares!) > 0.005)
    || (costPrice !== null && finite(item?.costPrice) !== null && ['CNY', 'CNH'].includes(currency) && Math.abs(costPrice - item!.costPrice!) > 0.0001);
  const issue = confirmedAmount === null ? 'amount' : confirmedCost === null ? 'cost' : shares === null ? 'nav' : null;
  return { item, shares, costPrice, costTotal, confirmedAmount, pendingBuy, pendingSell, bookMismatch,
    nav, navDate, navEstimated: fund.nav === undefined, issue,
    needsReview: shares === null || costTotal === null,
    sharesEstimated: actualShares === null && shares !== null, costPriceEstimated: explicitPrice === null };
}
