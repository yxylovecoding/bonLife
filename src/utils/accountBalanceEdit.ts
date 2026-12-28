import type { AccountSnapshot, AutoAccountBalanceKey } from '../models/types';

const AUTO_ACCOUNT_KEYS = new Set<AutoAccountBalanceKey>([
  'credit', 'livingBank', 'incomeBank', 'investCnyBank', 'investUsdBank',
]);

function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function withUpdatedAccounts(current: AccountSnapshot, accounts: Partial<AccountSnapshot['accounts']>, now = new Date(), date = localDateKey(now)): AccountSnapshot {
  const editedAt = now.toISOString();
  const today = date;
  const nextSync = { ...(current.accountBalanceSync ?? {}) };
  const accountsChanged = Object.entries(accounts).some(([rawKey, value]) => (
    current.accounts[rawKey as keyof AccountSnapshot['accounts']] !== value
  ));
  for (const [rawKey, value] of Object.entries(accounts)) {
    const key = rawKey as keyof AccountSnapshot['accounts'];
    if (!AUTO_ACCOUNT_KEYS.has(key as AutoAccountBalanceKey) || current.accounts[key] === value) continue;
    const autoKey = key as AutoAccountBalanceKey;
    const previous = nextSync[autoKey];
    const throughDate = previous?.throughDate && previous.throughDate > today ? previous.throughDate : today;
    nextSync[autoKey] = {
      editedAt,
      throughDate,
      transactionIdsOnDate: previous?.throughDate === throughDate ? previous.transactionIdsOnDate : [],
      syncedAt: previous?.syncedAt,
    };
  }
  return {
    ...current,
    date: today,
    accounts: { ...current.accounts, ...accounts },
    accountBalanceUpdatedAt: accountsChanged ? editedAt : current.accountBalanceUpdatedAt,
    accountBalanceSync: nextSync,
  };
}

