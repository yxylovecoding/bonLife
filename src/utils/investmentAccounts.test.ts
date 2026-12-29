import { describe, expect, it } from 'vitest';
import type { InvestmentTransactionRecord, InvestPositionItem, InvestPositionItems } from '../models/types';
import { accountTotals, applyAccountTrade, replaceAccount } from './investmentAccounts';
import { applyInvestmentTransaction, createInvestmentRolloverRecord, emptyMonthlyRecord } from './investmentRollover';
import { calculateInvestPositionMetric, syncInvestPositionItems } from './investPositionItems';
import { investPositionDraftGroupsFromItems, investPositionItemsFromDraftGroups } from './investPositionDrafts';
import { buildInvestItemReturns } from './investReturnDetails';
import { groupedReturns, instrumentTagKey } from './investmentTags';
import { buildAlipayHoldingPatch, alipayHoldingDraft } from './alipayManualCorrection';

const balances = [
  { account: 'ZA', shares: 1, costPrice: 100 },
  { account: '嘉信', shares: 2.5, costPrice: 80 },
];
const item: InvestPositionItem = {
  id: 'one', name: '美债', symbol: 'TLT', status: 'active', ...accountTotals(balances),
  quoteSource: 'yahoo', lastPrice: 90, lastCurrency: 'USD', lastFxRateToCny: 7,
  historicalProfitCurrency: 'USD', historicalProfitCny: -10, profitInputMode: 'historical',
};
const buy: InvestmentTransactionRecord = {
  id: 'b', side: 'buy', date: '2026-09-01', groupKey: 'usBond', symbol: 'TLT', name: '美债',
  shares: 0.5, price: 100, fee: 2, currency: 'USD', account: 'Schwab',
};
const month = (date: string, position: InvestPositionItem) =>
  syncInvestPositionItems(emptyMonthlyRecord(date), { usBond: [position] });

describe('账户明细共用一个标的', () => {
  it('按份额加权，草稿及次月不丢失账户，已实现收益只计一次', () => {
    const group = investPositionItemsFromDraftGroups(investPositionDraftGroupsFromItems({ usBond: [item] }));
    expect(group.usBond![0].accounts).toEqual(balances);
    expect(group.usBond![0].costPrice).toBeCloseTo(300 / 3.5, 8);
    expect(calculateInvestPositionMetric(group.usBond![0])).toMatchObject({
      holdingProfitCny: 105, historicalProfitCny: -70, totalProfitCny: 35, marketValueCny: 2205,
    });
    const next = createInvestmentRolloverRecord(month('2026-08', item), '2026-09');
    expect(next.investPositionItems!.usBond![0].accounts).toEqual(balances);
  });
  it('替换单个账户或增加新账户均不改其他账户', () => {
    const next = replaceAccount(balances, { account: 'za', shares: 2, costPrice: 91 });
    expect(next.accounts[1]).toEqual(balances[1]);
    expect(next.shares).toBe(4.5);
    expect(replaceAccount(next.accounts, { account: 'IBKR', shares: 0.035, costPrice: 89 }).shares).toBe(4.535);
    expect(() => accountTotals([...balances, { ...balances[0], account: ' za ' }])).toThrow();
    expect(() => accountTotals([{ ...balances[0], shares: -1 }])).toThrow();
    expect(accountTotals([{ ...balances[0], shares: 0 }])).toMatchObject({ shares: 0, costPrice: 0 });
  });
  it('快照前交易保留历史，快照后按账户买卖，可反向撤销导入', () => {
    const items: InvestPositionItems = { usBond: [{ ...item, accountSnapshotAt: '2026-08-31T19:00:00' }] };
    applyInvestmentTransaction(items, { ...buy, date: '2026-08-30' });
    expect(items.usBond![0].shares).toBe(3.5);
    applyInvestmentTransaction(items, buy);
    const after = items.usBond![0];
    expect(after.accounts![1]).toEqual({ account: '嘉信', shares: 3, costPrice: 84 });
    expect(after.costPrice).toBe(88);
    expect(applyAccountTrade(after, buy, true).accounts).toEqual(balances);
    applyInvestmentTransaction(items, { ...buy, side: 'sell', shares: 3 });
    expect(items.usBond![0]).toMatchObject({ shares: 1, costPrice: 100, historicalProfitCny: -10 });
    expect(items.usBond![0].accounts![0]).toEqual(balances[0]);
    expect(() => applyInvestmentTransaction(items, { ...buy, account: undefined })).toThrow('多个持仓账户');
    expect(() => applyInvestmentTransaction(items, { ...buy, side: 'sell' })).toThrow('不足');
  });
  it('支付宝模式不能用总额覆盖多账户明细', () => {
    expect(() => buildAlipayHoldingPatch(item, { ...alipayHoldingDraft(item), amount: '999' })).toThrow('按账户');
  });
});

describe('标签年度汇总', () => {
  it('同代码跨月更换 ID 不重复计数，换标签后仅属新标签', () => {
    const records = [month('2025-12', item), month('2026-01', { ...item, id: 'new', lastPrice: 100 })];
    const returns = buildInvestItemReturns(records, '2026-01-22', '2026');
    const key = instrumentTagKey(item);
    const groups = groupedReturns(records, returns, { [key]: '长债' }, 245, '2026-12');
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ label: '长债', cents: 24500 });
    expect(groups[0].members).toHaveLength(1);
    expect(groupedReturns(records, returns, { [key]: '防守' }, 245, '2026-12')[0].label).toBe('防守');
    expect(groupedReturns(records, returns, {}, 250, '2026-12')[0]).toMatchObject({ label: '未打标签', cents: 25000 });
  });
  it('标签合并后隐藏相抵的旧汇总，保留普通零收益账户', () => {
    const groups = groupedReturns([], {
      asia: [{ id: 'old', name: '原亚股汇总', value: 12 }],
      us: [{ id: 'old', name: '原亚股汇总', value: -12 }],
      account: [{ id: 'cash', name: '活期', value: 0 }],
    }, {}, 0, '2026-12');
    expect(groups[0].members.map(member => member.name)).toEqual(['活期']);
  });
  it('跨品类汇总并保留负收益及未打标签项', () => {
    const record = month('2026-01', item);
    record.investPositionItems!.us = [{ ...item, id: 'two', symbol: 'ABC' }];
    const grouped = groupedReturns([record], { us: [{ id: 'two', name: 'ABC', value: 1.23 }],
      usBond: [{ id: 'one', name: '债', value: -1.24 }] }, { 'yahoo:TLT': '组合', 'yahoo:ABC': '组合' }, -0.01, '2026-12');
    expect(grouped).toHaveLength(1);
    expect(grouped[0].cents).toBe(-1);
  });
});

it('同代码在两个已识别账户发生首笔买入，只建一条合并持仓', () => {
  const items: InvestPositionItems = {};
  applyInvestmentTransaction(items, buy);
  applyInvestmentTransaction(items, { ...buy, id: 'two', account: 'IBKR', price: 90 });
  expect(items.usBond).toHaveLength(1);
  expect(items.usBond![0]).toMatchObject({
    shares: 1, costPrice: 99,
    accounts: [{ account: '嘉信', shares: 0.5, costPrice: 104 }, { account: 'IBKR', shares: 0.5, costPrice: 94 }],
  });
});
