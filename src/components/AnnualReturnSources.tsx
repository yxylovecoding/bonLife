import { useEffect, useState } from 'react';
import { apiFetch } from '../utils/authClient';
import { ANNUAL_RETURN_SOURCES_URL, annualReturnDifference, parseAnnualReturnRows, validateAnnualReturnInput, type AnnualReturnSource } from '../utils/annualReturnSources';
import { formatCurrency } from './CurrencyDisplay';

function SignedAmount({ amount }: { amount: number }) {
  return <span style={{ color: amount >= 0 ? '#ea4335' : '#0d9488', fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
    {amount >= 0 ? '+' : '-'}¥{formatCurrency(amount)}</span>;
}

const inputStyle = { border: '1px solid #dadce0', borderRadius: 8, padding: 8, fontSize: 12, minWidth: 0, width: '100%' };

export default function AnnualReturnSources({ year, currentYear, ledgerTotal }: {
  year: number;
  currentYear: number;
  ledgerTotal: number | null;
}) {
  const [sources, setSources] = useState<AnnualReturnSource[] | null>(null);
  const [draft, setDraft] = useState<{ source: string; total: string; text: string; editing?: boolean } | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setSources(null);
    setError('');
    apiFetch(ANNUAL_RETURN_SOURCES_URL, { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error('年度来源读取失败');
        const data = await response.json() as { sources: AnnualReturnSource[] };
        if (!Array.isArray(data.sources)) throw new Error('年度来源读取失败');
        if (!cancelled) setSources(data.sources);
      })
      .catch((err: unknown) => { if (!cancelled) setError(err instanceof Error ? err.message : '年度来源读取失败'); });
    return () => { cancelled = true; };
  }, [reload]);

  const annualSources = (sources ?? []).filter(source => source.year === year);
  const difference = annualReturnDifference(ledgerTotal, annualSources);

  const save = async () => {
    if (!draft || saving || sources === null) return;
    setError('');
    try {
      if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(draft.total.trim())) throw new Error('请输入来源年度总收益');
      const input = validateAnnualReturnInput({
        year, source: draft.source, expectedTotal: Number(draft.total),
        rows: parseAnnualReturnRows(draft.text),
      }, currentYear);
      setSaving(true);
      const response = await apiFetch(ANNUAL_RETURN_SOURCES_URL, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      const result = await response.json().catch(() => null) as { sources?: AnnualReturnSource[]; error?: string } | null;
      if (!response.ok || !Array.isArray(result?.sources)) throw new Error(result?.error || '保存结果未确认，请刷新核对');
      setSources(result.sources);
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败，请刷新核对');
    } finally {
      setSaving(false);
    }
  };

  return <section aria-label={`${year}年年度对账`} style={{ marginBottom: 16, background: '#f8f9fa', padding: 10, borderRadius: 10, fontSize: 12 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <strong>年度来源对账</strong>
      <button type="button" className="investment-tags-switch" disabled={sources === null || saving}
        onClick={() => { setError(''); setDraft({ source: '', total: '', text: '' }); }}>+ 导入来源</button>
    </div>
    {sources === null && !error && <div style={{ paddingTop: 8, color: '#5f6368' }}>加载中…</div>}
    {sources !== null && annualSources.length === 0 && <div style={{ paddingTop: 8, color: '#5f6368' }}>尚未录入年度来源</div>}
    {annualSources.map(source => <details key={source.source} style={{ marginTop: 8, borderTop: '1px solid #e8eaed', paddingTop: 8 }}>
      <summary style={{ cursor: 'pointer' }}>
        <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 5, width: 'calc(100% - 1.5em)', justifyContent: 'space-between' }}>
          <span>{source.source} · {source.rows.length}项</span><SignedAmount amount={source.expectedTotal} />
        </span>
      </summary>
      <div style={{ margin: '8px 0 4px' }}>
        <button type="button" className="investment-tags-switch" disabled={saving} onClick={() => {
          setError('');
          setDraft({ source: source.source, total: String(source.expectedTotal), editing: true, text: source.rows.map(row => [row.name, row.category, row.profit.toFixed(2)].join('\t')).join('\n') });
        }}>更正明细</button>
      </div>
      {source.rows.map(row => <div key={row.name} style={{ padding: '6px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
        <div style={{ overflowWrap: 'anywhere' }}>{row.name}<div style={{ color: '#5f6368', fontSize: 11 }}>{row.category}</div></div>
        <span style={{ whiteSpace: 'nowrap' }}><SignedAmount amount={row.profit} /></span>
      </div>)}
    </details>)}
    {difference !== null && <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid #e8eaed', paddingTop: 8, marginTop: 8, gap: 8 }}>
      <span>账本与已录入来源差额</span><SignedAmount amount={difference} />
    </div>}
    {annualSources.length > 0 && <div style={{ color: '#5f6368', marginTop: 4 }}>仅供年度核对，不重复计入账本收益</div>}
    {draft && <div className="annual-return-source-editor" style={{ display: 'grid', gap: 8, marginTop: 12 }}>
      <label>来源<input style={inputStyle} value={draft.source} disabled={saving || draft.editing} onChange={e => setDraft({ ...draft, source: e.target.value })} /></label>
      <label>来源年度总收益（CNY）<input style={inputStyle} inputMode="decimal" value={draft.total} disabled={saving} onChange={e => setDraft({ ...draft, total: e.target.value })} /></label>
      <label>年度收益明细（每行：标的名称、品类、收益；制表符分隔）
        <textarea style={inputStyle} rows={7} value={draft.text} disabled={saving} onChange={e => setDraft({ ...draft, text: e.target.value })} />
      </label>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
        <button type="button" className="investment-tags-switch" disabled={saving} onClick={() => { setDraft(null); setError(''); }}>取消</button>
        <button type="button" className="investment-tags-switch" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存年度来源'}</button>
      </div>
    </div>}
    {error && <div role="alert" style={{ color: '#b3261e', marginTop: 8 }}>
      {error} {sources === null && <button type="button" className="investment-tags-switch" onClick={() => setReload(value => value + 1)}>重试</button>}
    </div>}
  </section>;
}
