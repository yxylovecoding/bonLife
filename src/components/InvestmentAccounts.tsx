import { useId, useState } from 'react';
import type { InvestmentAccountBalance, InvestPositionItem } from '../models/types';
import { useConfigStore } from '../stores/configStore';
import { accountNames, accountTotals } from '../utils/investmentAccounts';
import { instrumentTagKey } from '../utils/investmentTags';
import type { InvestPositionDraft } from '../utils/investPositionDrafts';
import './investmentAccounts.css';

type Row = { account: string; shares: string; costPrice: string };
type Props = {
  item: InvestPositionItem | InvestPositionDraft;
  onUpdate: (patch: Partial<InvestPositionDraft>) => void;
  currency: string;
};

const asRow = (item: Props['item'] | InvestmentAccountBalance): Row => ({
  account: 'account' in item ? item.account : '',
  shares: String(item.shares ?? ''), costPrice: String(item.costPrice ?? ''),
});

function InvestmentTag({ item }: Pick<Props, 'item'>) {
  const tags = useConfigStore(s => s.config.investmentTags);
  const id = useId();
  const key = instrumentTagKey(item);
  const value = tags?.[key] ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const save = (raw: string) => {
    const tag = raw.trim();
    setDraft(null);
    if (tag === value) return;
    const { config, setConfig } = useConfigStore.getState();
    const next = { ...config.investmentTags };
    if (tag) next[key] = tag;
    else delete next[key];
    setConfig({ investmentTags: next });
  };
  return <label className="investment-tag">标签
    <input list={id} placeholder="选择或输入一个标签" value={draft ?? value} maxLength={40}
      onChange={e => setDraft(e.target.value)} onBlur={e => save(e.currentTarget.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
        if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); }
      }} />
    <datalist id={id}>{[...new Set(Object.values(tags ?? {}))].sort().map(tag => <option key={tag} value={tag} />)}</datalist>
    {value && <button type="button" onClick={() => save('')}>清除</button>}
  </label>;
}

export default function InvestmentAccounts({ item, onUpdate, currency }: Props) {
  const id = useId();
  const [editing, setEditing] = useState<{ rows: Row[]; initial: string } | null>(null);
  const [error, setError] = useState('');
  const rows = item.accounts ?? [];
  const signature = JSON.stringify([item.id, item.symbol, item.accounts, item.shares, item.costPrice]);
  if (!item.symbol.trim()) return null;
  const start = () => {
    setEditing({ rows: rows.length ? rows.map(asRow) : [asRow(item)], initial: signature });
    setError('');
  };
  const change = (next: Row[]) => {
    setError('');
    setEditing({ rows: next, initial: editing!.initial });
  };
  const save = () => {
    if (!editing) return;
    if (editing.initial !== signature) return setError('持仓已变化，请取消后重新编辑');
    if (editing.rows.some(r => !r.shares.trim() || !r.costPrice.trim())) return setError('请填写份额和成本价');
    try {
      const totals = accountTotals(editing.rows.map(r => ({
        account: r.account.trim(), shares: Number(r.shares), costPrice: Number(r.costPrice),
      })));
      onUpdate({ ...totals, shares: String(totals.shares), costPrice: String(totals.costPrice) });
      setEditing(null);
    } catch (e) { setError((e as Error).message); }
  };
  return <div className="investment-accounts">
    <InvestmentTag key={instrumentTagKey(item)} item={item} />
    <div className="investment-accounts-title">
      <b>持仓账户</b>
      {!editing && <button type="button" onClick={start}>{rows.length ? '编辑账户' : '按账户记录'}</button>}
    </div>
    {(rows.length > 0 || editing) && <div className="investment-account-line">
      <span>账户</span><span>份额</span><span>成本价 {currency}</span>
    </div>}
    {!editing && rows.map(row => <div className="investment-account-line" key={row.account}>
      <b>{row.account}</b><span>{row.shares}</span><span>{row.costPrice}</span>
    </div>)}
    {editing && <>
      <datalist id={id}>{accountNames.map(name => <option key={name} value={name} />)}</datalist>
      {editing.rows.map((row, index) => <div className="investment-account-line" key={index}>
        {(['account', 'shares', 'costPrice'] as const).map((field, i) =>
          <input key={field} aria-label={['账户', '份额', '成本价'][i] + (index + 1)}
            list={i === 0 ? id : undefined} type={i === 0 ? 'text' : 'number'} min={0} step="any"
            value={row[field]} onChange={e => change(editing.rows.map((r, n) => n === index ? { ...r, [field]: e.target.value } : r))} />)}
        {editing.rows.length > 1 && <button type="button" aria-label={'移除账户' + (index + 1)}
          onClick={() => change(editing.rows.filter((_, n) => n !== index))}>×</button>}
      </div>)}
      {error && <div role="alert">{error}</div>}
      <div className="investment-accounts-title">
        <button type="button" onClick={() => change([...editing.rows, { account: '', shares: '', costPrice: '' }])}>＋ 添加账户</button>
        <div><button type="button" onClick={() => setEditing(null)}>取消</button>
        <button type="button" onClick={save}>保存账户</button></div>
      </div>
    </>}
  </div>;
}
