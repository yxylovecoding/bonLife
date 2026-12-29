import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as configs from '../stores/configStore';
import * as snapshots from '../stores/snapshotStore';
import type { InvestHoldings } from '../models/types';
import ReconcilePage, { resolveReconcileTotalHoldings } from './ReconcilePage';

const holdings = (patch: Partial<InvestHoldings> = {}): InvestHoldings => ({
  us: 0, eu: 0, asia: 0, a: 0, longBond: 0, usBond: 0, gold: 0, ...patch,
});

describe('resolveReconcileTotalHoldings', () => {
  const sourceTotal = holdings({ us: 12206.95, a: 1842.54 });
  const sourcePast = holdings({ us: 5836.81, a: 944.28 });

  it('没有已存持仓时使用账本总金额', () => {
    expect(resolveReconcileTotalHoldings(undefined, undefined, sourceTotal, sourcePast)).toEqual(sourceTotal);
  });

  it('第 3 版直接使用已存总金额', () => {
    const stored = holdings({ us: 10000 });
    expect(resolveReconcileTotalHoldings(stored, 3, sourceTotal, sourcePast)).toBe(stored);
  });

  it('第 2 版的 now 补上暂停部分后成为总金额', () => {
    expect(resolveReconcileTotalHoldings(holdings({ us: 6370.14, a: 898.26 }), 2, sourceTotal, sourcePast)).toMatchObject({
      us: 12206.95,
      a: 1842.54,
    });
  });

  it('更早未标版本的合计保持为总金额', () => {
    const stored = holdings({ us: 12206.95 });
    expect(resolveReconcileTotalHoldings(stored, undefined, sourceTotal, sourcePast)).toBe(stored);
  });
});

describe('对账持仓表', () => {
  it('长债处于首档时，需加栏显示全部理财资金', () => {
    const { DEFAULT_SNAPSHOT, useSnapshotStore } = snapshots;
    const snapshot = vi.spyOn(snapshots, 'useSnapshotStore').mockReturnValue({
      ...useSnapshotStore.getState(),
      current: {
        ...DEFAULT_SNAPSHOT, accounts: { ...DEFAULT_SNAPSHOT.accounts, investCnyBank: 350.25 },
        reconcileInvestHoldings: holdings(), reconcileInvestHoldingsVersion: 3,
      },
    });
    try {
      const html = renderToStaticMarkup(<ReconcilePage />);
      const row = html.split('aria-label="长债总金额"')[1].split('</tr>')[0];
      expect(row).toContain('>+350.25<');
    } finally {
      snapshot.mockRestore();
    }
  });

  it('按已保存的两万元目标展示当前档位、上限和长债需加金额', () => {
    const { DEFAULT_SNAPSHOT, useSnapshotStore } = snapshots;
    const state = configs.useConfigStore.getState();
    const config = vi.spyOn(configs, 'useConfigStore').mockReturnValue({
      ...state, config: { ...state.config, longBondRepayThreshold: 20000 },
    });
    const snapshot = vi.spyOn(snapshots, 'useSnapshotStore').mockReturnValue({
      ...useSnapshotStore.getState(),
      current: {
        ...DEFAULT_SNAPSHOT, accounts: { ...DEFAULT_SNAPSHOT.accounts, investCnyBank: 3000.01 },
        reconcileInvestHoldings: holdings({ longBond: 11000 }), reconcileInvestHoldingsVersion: 3,
      },
    });
    try {
      const html = renderToStaticMarkup(<ReconcilePage />);
      expect(html).toContain('长债本档 50% · 本次补 ¥1,500.01');
      expect(html).toContain('10,000 至不足 ¥15,000');
      expect(html.split('aria-label="长债总金额"')[1].split('</tr>')[0]).toContain('>+1500.01<');
    } finally {
      snapshot.mockRestore();
      config.mockRestore();
    }
  });

  it('只显示可手填的总金额和获取持仓', () => {
    const html = renderToStaticMarkup(<ReconcilePage />);
    expect(html).toContain('补充必要');
    expect(html).not.toContain('长债补足已转');
    const holdings = html.slice(html.indexOf('class="reconcile-holdings"'));

    expect(holdings).toContain('>总金额<');
    expect(holdings).toContain('获取持仓');
    expect(holdings).toContain('aria-label="美股总金额"');
    expect(holdings).not.toContain('>now<');
    expect(holdings.match(/reconcile-holding-total/g)).toHaveLength(7);
    expect(holdings).not.toContain('reconcile-holding-now');
  });
});
