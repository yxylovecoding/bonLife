import type { InvestPositionItem, MonthlyRecord } from '../models/types';
import { canonicalInvestmentSymbol, isPrefixedFundSymbol } from './investmentInstrument';
import { isLegacySummaryName, type InvestItemReturns } from './investReturnDetails';

export function instrumentTagKey(item: Pick<InvestPositionItem, 'symbol' | 'quoteSource' | 'id'>) {
  const symbol = canonicalInvestmentSymbol(item.symbol);
  if (!symbol) return 'item:' + item.id;
  const source = item.quoteSource || (isPrefixedFundSymbol(item.symbol) || /^\d{6}$/.test(symbol) ? 'eastmoney-fund' : 'yahoo');
  return source + ':' + symbol;
}

type TagMember = { key: string; name: string; cents: number };
export type TagGroup = { label: string; cents: number; members: TagMember[] };

// Item IDs can change across month boundaries. First merge contributions by security,
// then place each security in exactly one bucket. Historical totals may predate itemization.
export function groupedReturns(records: readonly MonthlyRecord[], items: InvestItemReturns,
  tags: Record<string, string>, total: number | null, through: string): TagGroup[] {
  const keys = new Map<string, string>();
  for (const record of [...records].sort((a, b) => a.yearMonth.localeCompare(b.yearMonth))) {
    if (record.yearMonth > through) continue;
    for (const group of Object.values(record.investPositionItems ?? {})) {
      for (const item of group ?? []) keys.set(item.id, instrumentTagKey(item));
    }
  }
  const combined = new Map<string, TagMember>();
  let allocated = 0;
  for (const item of Object.values(items).flat()) {
    const key = keys.get(item.id) ?? 'item:' + item.id;
    const cents = Math.round(item.value * 100);
    combined.set(key, { key, name: item.name, cents: (combined.get(key)?.cents ?? 0) + cents });
    allocated += cents;
  }
  const groups = new Map<string, TagGroup>();
  const add = (label: string, member: TagMember) => {
    const group = groups.get(label) ?? { label, cents: 0, members: [] as TagMember[] };
    group.members.push(member);
    group.cents += member.cents;
    groups.set(label, group);
  };
  for (const member of combined.values()) {
    if (member.cents === 0 && isLegacySummaryName(member.name)) continue;
    add(tags[member.key]?.trim() || '未打标签', member);
  }
  if (total !== null && Math.round(total * 100) !== allocated) {
    add('未打标签', { key: 'remainder', name: '未分项收益', cents: Math.round(total * 100) - allocated });
  }
  return [...groups.values()].sort((a, b) => Number(a.label === '未打标签') - Number(b.label === '未打标签')
    || a.label.localeCompare(b.label, 'zh-CN'));
}
