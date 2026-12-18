import { useEffect, useState } from 'react';
import { useWardrobe } from './WardrobeFilter';
import CityPicker from './CityPicker';
import { cityChoices, itemLabel, matchesItem } from './wardrobe';
import { cityLabel } from '../utils/sceneCities';
import { sameCity } from '../boncal/daily';
import { ClothesError, clothesRequest, photoUrl } from './client';
import type { ClothesItem, ClothesLocation } from './types';

export default function WardrobeMove({ wardrobe, city, date, size, refreshing, onClose, onMoved, onRefresh, onExpired }: {
  wardrobe: ClothesItem[]; city: ClothesLocation | null; date: string; size: string; refreshing: boolean;
  onClose: () => void; onMoved: (items: ClothesItem[]) => void; onRefresh: () => void; onExpired: () => void;
}) {
  const { filtered, control, scopeKey } = useWardrobe(wardrobe, city, date, true);
  const [query, setQuery] = useState(''), [selected, setSelected] = useState<ClothesItem[]>([]);
  const [target, setTarget] = useState<ClothesLocation | null | undefined>();
  const [picking, setPicking] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [mutationId, setMutationId] = useState(() => crypto.randomUUID());
  const visible = filtered.filter(item => matchesItem(item, query));
  const chosen = selected.filter(item => visible.some(value => value.id === item.id));
  const all = visible.length > 0 && chosen.length === visible.length;
  const cities = cityChoices(wardrobe, city, target);
  function select(items: ClothesItem[]) { setSelected(items); setMutationId(crypto.randomUUID()); setError(''); setMessage(''); }
  useEffect(() => { setSelected([]); setMutationId(crypto.randomUUID()); }, [scopeKey, query]);
  function destination(value: ClothesLocation | null) { setTarget(value); setMutationId(crypto.randomUUID()); setError(''); setMessage(''); }
  async function save() {
    if (busy || refreshing || !chosen.length || target === undefined) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const { value } = await clothesRequest<{ value: { items: ClothesItem[] } }>('POST', { action: 'move-items', mutationId,
        items: chosen.map(({ id, revision }) => ({ id, revision })), storageCity: target });
      onMoved(value.items); setSelected([]); setMutationId(crypto.randomUUID());
      setMessage(`已更新 ${value.items.length} 件 · ${target ? cityLabel(target) : '未标地点'}`);
    } catch (cause) {
      if (cause instanceof ClothesError && cause.status === 401) onExpired();
      if (cause instanceof ClothesError && cause.status === 409) { setSelected([]); setMutationId(crypto.randomUUID()); onRefresh(); }
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally { setBusy(false); }
  }
  return <section aria-label="搬家模式">
    <div className="clothes-row clothes-section-heading"><div className="clothes-row">
      <button type="button" className="clothes-icon-button" title="返回衣柜" aria-label="返回衣柜" disabled={busy} onClick={onClose}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="m12 5-7 7 7 7M5 12h14" /></svg>
      </button><h2>搬家模式</h2></div><span className="clothes-muted">已选 {chosen.length} 件</span></div>
    <fieldset disabled={busy || refreshing} className="clothes-move-fields">
      <div className="clothes-wardrobe-search">{control}<input type="search" aria-label="搜索搬家衣物" placeholder="名称、昵称或分类" value={query} onChange={event => setQuery(event.target.value)} /></div>
      <div className="clothes-row clothes-move-select"><label className="clothes-check"><input type="checkbox" checked={all} onChange={() => select(all ? [] : visible)} />全选筛选结果（{visible.length} 件）</label>
        {chosen.length > 0 && <button type="button" className="clothes-link" onClick={() => select([])}>清空选择</button>}</div>
      <div className={`clothes-grid clothes-wardrobe-grid clothes-size-${size} clothes-move-grid`}>{visible.map(item => {
        const checked = chosen.some(value => value.id === item.id);
        return <button type="button" className="clothes-card" key={item.id} aria-pressed={checked} aria-label={`${checked ? '取消选择' : '选择'}${itemLabel(item)}`}
          onClick={() => select(checked ? chosen.filter(value => value.id !== item.id) : [...chosen, item])}>
          <img loading="lazy" src={photoUrl(item.photoId)} alt="" />{checked && <span className="clothes-move-check" aria-hidden="true">✓</span>}
          <div className="clothes-card-caption"><div><strong>{itemLabel(item)}</strong><span>{item.storageCity ? cityLabel(item.storageCity) : '未标地点'}{item.status === '收起' ? ' · 收起' : ''}</span></div></div>
        </button>;
      })}</div>
      {!visible.length && <p className="clothes-empty">暂无符合条件的衣物</p>}
      <div className="clothes-move-actions">
        <div className="clothes-storage-cities" role="group" aria-label="目标城市"><span>搬到</span>
          <button type="button" className="clothes-link" onClick={() => setPicking(true)}>搜索城市</button>
          {cities.map(value => <button type="button" key={`${value.latitude}:${value.longitude}`} aria-pressed={!!target && sameCity(value, target)} onClick={() => destination(value)}>{cityLabel(value)}</button>)}
          <button type="button" aria-pressed={target === null} onClick={() => destination(null)}>未标地点</button>
        </div>
        <button type="button" className="life-primary" disabled={!chosen.length || target === undefined} onClick={() => void save()}>{busy ? '保存中…' : `修改 ${chosen.length} 件地点`}</button>
        {error && <p className="life-error" role="alert">{error}</p>}{message && <p className="clothes-saved" role="status">{message}</p>}
      </div>
    </fieldset>
    {picking && <CityPicker onClose={() => setPicking(false)} onSelect={value => { destination(value); setPicking(false); }} />}
  </section>;
}
