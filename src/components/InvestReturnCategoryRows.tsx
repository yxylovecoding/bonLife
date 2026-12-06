import { useState } from 'react';
import type { InvestPositionGroupKey, AppConfig } from '../models/types';
import { useConfigStore } from '../stores/configStore';
import type { InvestItemReturn, InvestItemReturns } from '../utils/investReturnDetails';
import { suggestedReturnGroupName } from '../utils/investReturnDetails';

type ReturnGroup = NonNullable<NonNullable<AppConfig['investmentReturnGroups']>[InvestPositionGroupKey]>[number];

const EMPTY_RETURN_GROUPS: NonNullable<AppConfig['investmentReturnGroups']> = {};

interface CategoryRow {
  key: string;
  label: string;
  color: string;
  value: number | null;
}

function money(value: number | null) {
  if (value === null || !Number.isFinite(value)) return '—';
  return (value >= 0 ? '+' : '-') + '¥' + Math.abs(value).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function profitColor(value: number | null) {
  return value === null ? '#5f6368' : value >= 0 ? '#ea4335' : '#0d9488';
}

export default function InvestReturnCategoryRows({ rows, itemReturns }: {
  rows: CategoryRow[];
  itemReturns: InvestItemReturns;
}) {
  const groups = useConfigStore((state) => state.config.investmentReturnGroups) ?? EMPTY_RETURN_GROUPS;
  const setConfig = useConfigStore((state) => state.setConfig);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const saveGroups = (category: InvestPositionGroupKey, next: ReturnGroup[]) => {
    setConfig({ investmentReturnGroups: { ...groups, [category]: next } });
  };

  return <div>
    {rows.map((row) => {
      const category = row.key === 'uncategorized' ? 'account' : row.key as InvestPositionGroupKey;
      const items = row.key === 'uncategorized'
        ? [...(itemReturns.account ?? []), ...(itemReturns.aggregate ?? [])]
        : itemReturns[category] ?? [];
      const categoryGroups = row.key === 'uncategorized'
        ? [...(groups.account ?? []), ...(groups.aggregate ?? [])]
        : groups[category] ?? [];
      const categorySelected = selected[row.key] ?? [];
      const groupedIds = new Set(categoryGroups.flatMap((group) => group.itemIds));
      const entries: { key: string; name: string; value: number; members: InvestItemReturn[]; group?: ReturnGroup }[] = [
        ...categoryGroups.map((group) => ({
          key: group.id,
          name: group.name,
          value: Math.round(items.filter((item) => group.itemIds.includes(item.id))
            .reduce((sum, item) => sum + item.value, 0) * 100) / 100,
          members: items.filter((item) => group.itemIds.includes(item.id)),
          group,
        })).filter((entry) => entry.members.length),
        ...items.filter((item) => !groupedIds.has(item.id)).map((item) => ({
          key: item.id, name: item.name, value: item.value, members: [item],
        })),
      ];
      const entryCategory = (entry: { group?: ReturnGroup }) => row.key === 'uncategorized' && entry.group
        ? (groups.account ?? []).some((group) => group.id === entry.group!.id) ? 'account' : 'aggregate'
        : category;
      const isExpanded = expanded.includes(row.key);
      const toggle = () => setExpanded(isExpanded
        ? expanded.filter((key) => key !== row.key)
        : [...expanded, row.key]);
      const merge = () => {
        const chosen = items.filter((item) => categorySelected.includes(item.id));
        if (chosen.length < 2) return;
        const targetCategory = category;
        const targetItems = chosen;
        if (targetItems.length < 2) return;
        const id = crypto.randomUUID();
        const name = suggestedReturnGroupName(targetItems.map((item) => item.name));
        saveGroups(targetCategory, [...(groups[targetCategory] ?? []), { id, name, itemIds: targetItems.map((item) => item.id) }]);
        setSelected({ ...selected, [row.key]: [] });
        setEditing(id);
        setDraft(name);
      };
      return <div key={row.key} style={{ borderBottom: '1px solid #f1f3f4' }}>
        <button type="button" onClick={toggle} aria-expanded={isExpanded} aria-label={(isExpanded ? '收起' : '展开') + row.label}
          style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '11px 2px', border: 0, background: 'none', cursor: 'pointer', textAlign: 'left' }}>
          <span aria-hidden="true" style={{ color: '#5f6368', width: 12, fontSize: 10 }}>{isExpanded ? '▼' : '▶'}</span>
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', backgroundColor: row.color, flexShrink: 0 }} />
          <span style={{ fontSize: 13, color: '#202124' }}>{row.label}</span>
          <span style={{ marginLeft: 'auto', fontSize: 13, fontWeight: 600, color: profitColor(row.value) }}>{money(row.value)}</span>
        </button>
        {isExpanded && <div style={{ padding: '0 2px 10px 24px' }}>
          {entries.length === 0 && <div style={{ padding: '8px 0', fontSize: 12, color: '#5f6368' }}>暂无逐支记录</div>}
          {entries.map((entry) => <div key={entry.key}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 0', fontSize: 12 }}>
              {!entry.group && <input type="checkbox" checked={categorySelected.includes(entry.key)}
                aria-label={'选择' + entry.name}
                onChange={(event) => setSelected({ ...selected, [row.key]: event.target.checked
                  ? [...categorySelected, entry.key] : categorySelected.filter((id) => id !== entry.key) })} />}
              {entry.group && <span aria-hidden="true" style={{ width: 13 }}>▾</span>}
              {editing === entry.key
                ? <input autoFocus aria-label="合并名称" value={draft} onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                    onBlur={() => {
                      if (entry.group && draft.trim()) saveGroups(entryCategory(entry), (groups[entryCategory(entry)] ?? []).map((group) =>
                        group.id === entry.key ? { ...group, name: draft.trim() } : group));
                      setEditing(null);
                    }}
                    style={{ flex: 1, minWidth: 0, fontSize: 12 }} />
                : <span style={{ flex: 1 }}>{entry.name}</span>}
              {entry.group && editing !== entry.key && <button type="button" aria-label={'编辑' + entry.name}
                onClick={() => { setDraft(entry.name); setEditing(entry.key); }}
                style={{ border: 0, background: 'none', color: '#1a73e8', cursor: 'pointer' }}>编辑</button>}
              {entry.group && <button type="button" aria-label={'取消合并' + entry.name}
                onClick={() => saveGroups(entryCategory(entry), (groups[entryCategory(entry)] ?? []).filter((group) => group.id !== entry.key))}
                style={{ border: 0, background: 'none', color: '#5f6368', cursor: 'pointer' }}>拆分</button>}
              <span style={{ color: profitColor(entry.value), fontWeight: 600 }}>{money(entry.value)}</span>
            </div>
            {entry.group && entry.members.map((member) => <div key={member.id}
              style={{ display: 'flex', padding: '5px 0 5px 22px', color: '#5f6368', fontSize: 11 }}>
              <span style={{ flex: 1 }}>{member.name}</span><span>{money(member.value)}</span>
            </div>)}
          </div>)}
          {categorySelected.length >= 2 && <button type="button" onClick={merge}
            style={{ border: 0, background: 'none', color: '#1a73e8', cursor: 'pointer', fontSize: 12 }}>合并所选</button>}
        </div>}
      </div>;
    })}
  </div>;
}
