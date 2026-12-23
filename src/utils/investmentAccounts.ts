import type { InvestmentAccountBalance, InvestmentTransactionRecord, InvestPositionItem } from '../models/types';

const precision = (n: number) => Number(n.toFixed(10));
export const accountNames = ['嘉信', '支付宝', 'ZA', '大象', 'IBKR', '东方财富'];

export function accountKey(name = '') {
  const key = name.normalize('NFKC').trim().replace(/\s+|[\u{1F1E6}-\u{1F1FF}]/gu, '').toLowerCase();
  if (/^(charlesschwab|schwab|嘉信理财)$/.test(key)) return '嘉信';
  if (/^(ib|盈透|盈透证券|interactivebrokers)$/.test(key)) return 'ibkr';
  if (/^(众安|众安银行|zabank)$/.test(key)) return 'za';
  if (/^(大象证券|elephant)$/.test(key)) return '大象';
  return key;
}

export function accountTotals(accounts: InvestmentAccountBalance[]) {
  const seen = new Set<string>();
  let quantity = 0, cost = 0;
  for (const row of accounts) {
    const key = accountKey(row.account);
    if (!key || seen.has(key)) throw new Error('请填写不同的持仓账户');
    if (![row.shares, row.costPrice].every(n => Number.isFinite(n) && n >= 0)) throw new Error('请核对份额和成本价');
    seen.add(key);
    quantity += row.shares;
    cost += row.shares * row.costPrice;
  }
  if (!Number.isFinite(quantity + cost)) throw new Error('份额或成本价超出范围');
  return { accounts, shares: precision(quantity), costPrice: quantity ? precision(cost / quantity) : 0 };
}

export function replaceAccount(rows: InvestmentAccountBalance[], balance: InvestmentAccountBalance) {
  const index = rows.findIndex(row => accountKey(row.account) === accountKey(balance.account));
  return accountTotals(index < 0 ? [...rows, balance] : rows.map((row, i) =>
    i === index ? { ...balance, account: row.account } : row));
}

export function coveredByAccountSnapshot(item: InvestPositionItem, transaction: InvestmentTransactionRecord) {
  if (!item.accountSnapshotAt) return false;
  const stamp = transaction.operationAt || transaction.occurredAt || transaction.date;
  if (stamp.length === 10) return stamp < item.accountSnapshotAt.slice(0, 10);
  return stamp.replace(' ', 'T') <= item.accountSnapshotAt;
}

export function transactionAccount(item: InvestPositionItem, transaction: InvestmentTransactionRecord) {
  const rows = item.accounts!;
  const raw = transaction.account?.trim() || '';
  const key = accountKey(raw);
  const exact = rows.find(row => accountKey(row.account) === key);
  if (exact) return exact;
  // A fund's payment card need not be its custody account.
  const fund = item.quoteSource === 'eastmoney-fund';
  const known = accountNames.find(name => accountKey(name) === key);
  if (fund && (transaction.autoBuy || !known)) {
    const alipay = rows.find(row => row.account === '支付宝');
    if (alipay) return alipay;
  }
  if (!key || key === '无账户' || (fund && !known)) {
    if (rows.length === 1) return rows[0];
    throw new Error(item.symbol + ' 有多个持仓账户，请补充交易账户');
  }
  const account = known || raw;
  return { account, shares: 0, costPrice: 0 };
}

// Buy and reverse-buy use the same absolute cost. A sale only changes the selected account's quantity.
export function applyAccountTrade(item: InvestPositionItem, trade: InvestmentTransactionRecord, reverse = false) {
  const row = transactionAccount(item, trade);
  const isBuy = trade.side === 'buy';
  const direction = reverse ? -1 : 1;
  const shares = precision(row.shares + (isBuy ? 1 : -1) * direction * trade.shares);
  const gross = trade.costFromAmount && trade.amount !== undefined ? trade.amount : trade.shares * trade.price + trade.fee;
  const cost = isBuy && shares > 0 ? (row.shares * row.costPrice + direction * gross) / shares : row.costPrice;
  if (shares < 0 || cost < -0.000001) throw new Error(row.account + ' ' + item.symbol + ' 的份额或成本不足，请核对交易');
  return replaceAccount(item.accounts!, { account: row.account, shares, costPrice: precision(Math.max(0, cost)) });
}
