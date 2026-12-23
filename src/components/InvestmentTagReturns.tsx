import { useMemo } from 'react';
import type { MonthlyRecord } from '../models/types';
import { useConfigStore } from '../stores/configStore';
import { buildInvestItemReturns, type InvestItemReturns } from '../utils/investReturnDetails';
import { groupedReturns } from '../utils/investmentTags';
import './investmentAccounts.css';

const money = (cents: number) => (cents >= 0 ? '+¥' : '-¥') +
  (Math.abs(cents) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const color = (cents: number) => cents >= 0 ? '#ea4335' : '#0d9488';

export default function InvestmentTagReturns({ records, items, total, through, sort }: {
  records: MonthlyRecord[]; items: InvestItemReturns; total: number | null; through: string; sort?: boolean;
}) {
  const tags = useConfigStore(state => state.config.investmentTags);
  const groups = useMemo(() => {
    const result = groupedReturns(records, items, tags ?? {}, total, through);
    if (sort) result.sort((a, b) => b.cents - a.cents);
    return result;
  }, [records, items, tags, total, through, sort]);
  if (total == null) return <span>暂无收益记录</span>;
  return <section className="investment-tag-returns" aria-label="理财标签收益">
    {groups.map(group => <details key={group.label}>
      <summary>{group.label} · {group.members.length} 项<b style={{ color: color(group.cents) }}>{money(group.cents)}</b></summary>
      {group.members.map(item => <div key={item.key}><span>{item.name}</span>
        <span style={{ color: color(item.cents) }}>{money(item.cents)}</span></div>)}
    </details>)}
  </section>;
}

export function YearInvestmentTags({ records, year, asOf, total }: {
  records: MonthlyRecord[]; year: string; asOf: string; total: number;
}) {
  const items = useMemo(() => buildInvestItemReturns(records, asOf, year), [records, year, asOf]);
  return <details className="investment-tag-returns">
    <summary>理财 · 按标签汇总</summary>
    <InvestmentTagReturns records={records} items={items} total={total} through={year + '-12'} />
  </details>;
}
