import { loadWeather, fillWeather } from './weatherLoader';
import { useWardrobe } from './WardrobeFilter';
import { LayerPicker, SelectedLayers } from './LayerPicker';
import { itemLabel, matchesItem, layerValue } from './wardrobe';
import type { WearLayer } from './types';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MAX_OUTFIT_ITEMS, PURPOSES, PURPOSE_LABELS, SENSATIONS, DAY_PERIODS, categoryLabel, wearId, type DayPeriod, type WearFeelings, type PeriodFeeling, type Category, type PairCounts, type ClothesDayContext, type ClothesItem, type Purpose, type Sensation, type WearKind, type WearRecord, type WeatherSnapshot } from './types';
import { ClothesError, clothesRequest, photoUrl, readLocal, writeLocal } from './client';
import { wornIndoors, wearable } from './warmth';
import OutfitWarmth from './OutfitWarmth';
import { blankFeeling, outdoorTemperatureForPeriod, recordFeelings, timePeriod } from './feelings';
import { itemCategories, wearAs } from './pairing';
import { rankRack } from './rack';
import { PickerView } from './ClothesRack';
import { deviceDate, effectiveContext, recommend } from './rules';
import BodySelector, { changeCut, currentCut, toggleRackItem, type CutState } from './BodySelector';
import { replacementChoices, replaceSelectedItem } from './outfitSelection';

export interface WearDraft extends CutState {
  notes?: string;
  adopted?: boolean;
  layers?: WearLayer[];
  kind: WearKind; feelings: WearFeelings;
  id: string; revision: string; items: ClothesItem[]; purpose: Purpose | ''; indoor: Sensation | null;
  outdoor: Sensation | null; time: string; context: ClothesDayContext; weather: WeatherSnapshot | null; mutationId: string;
  indoorCoat: boolean;
  indoorTemperature?: number | null;
}
export const wearDraftKey = (owner: string, date: string) => `bonclothes:wear-draft:${owner}:${date}`;
export function readWearDraft(owner: string, date: string) {
  return readWearDraftAt(`${wearDraftKey(owner, date)}:recommendation`) ?? readWearDraftAt(wearDraftKey(owner, date));
}
export function readWearDraftAt(key: string) {
  const draft = readLocal<WearDraft | null>(key, null);
  return draft?.id && draft.context?.date && Array.isArray(draft.items) ? { ...draft, feelings: draft.feelings ?? recordFeelings({ ...draft, purpose: draft.purpose || undefined, date: draft.context.date, confirmedAt: '' }), kind: draft.kind ?? 'worn', indoorCoat: draft.indoorCoat ?? false } : null;
}
export function createWearDraft(context: ClothesDayContext, weather: WeatherSnapshot | null, items: ClothesItem[] = [], record?: WearRecord): WearDraft {
  return { notes: record?.notes ?? '', indoorTemperature: record?.indoorTemperature !== undefined ? record.indoorTemperature : (record ? record.context.indoorTemperature : context.indoorTemperature) ?? null, feelings: record ? recordFeelings(record) : {}, kind: record ? record.kind ?? 'worn' : context.date > deviceDate(new Date(), context.timezone) ? 'styled' : 'worn', id: record ? wearId(record) : crypto.randomUUID(), revision: record?.revision ?? '', items: record?.items ?? items, layers: record?.layers ?? [],
    purpose: record?.purpose ?? context.purpose ?? '', indoor: record?.indoor ?? null, outdoor: record?.outdoor ?? null, indoorCoat: record?.indoorCoat ?? false,
    time: record?.time ?? new Date().toTimeString().slice(0, 5), context: record?.context ?? context,
    weather: record ? record.weather : weather, mutationId: crypto.randomUUID() };
}
export default function WearEditor({ records, wearCounts, recent, temperatures, initial, storageKey, items, pairCounts, onSaved, onClose, onExpired, onRefresh }: {
  records: WearRecord[]; wearCounts?: Record<string, number>; recent: WearLayer[]; temperatures: Record<string, number>;
  initial: WearDraft; storageKey: string; items: ClothesItem[]; pairCounts: PairCounts; onSaved: (record: WearRecord) => void;
  onClose: () => void; onExpired: () => void; onRefresh: () => void;
}) {
  const [draft, setDraft] = useState(initial), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [weatherStatus, setWeatherStatus] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState('');
  const [replace, setReplace] = useState<string | null>(null);
  const { filtered, control, scopeKey } = useWardrobe(items, draft.context.location, draft.context.date);
  const layers = draft.layers ?? [];
  const count = draft.items.length + layers.length;
  const pieces = [...draft.items, ...layers.map(layer => ({ ...layer, warmth: layer.warmth ?? layerValue(layer, temperatures) }))];
  const [active, setActive] = useState<Category | '全部' | null>('全部');
  const [period, setPeriod] = useState<DayPeriod>(timePeriod(initial.time));
  const [shownTemperature, setShownTemperature] = useState<'indoor' | 'outdoor' | null>(null);
  const [conflict, setConflict] = useState<{ revision: string } | null>(null);
  const [wardrobeChanged, setWardrobeChanged] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const key = storageKey;
  const styled = draft.kind === 'styled';
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => { writeLocal(key, draft); }, [key, draft]);
  function change(next: Partial<WearDraft>) { setDraft((value) => ({ ...value, ...next, mutationId: crypto.randomUUID() })); setError(''); }
  useEffect(() => {
    const { context, weather } = initial;
    if (weather || context.manualWeather || !context.location) return;
    let active = true;
    setWeatherStatus('loading');
    void loadWeather(context.location, context.date, context.timezone).then(result => {
      if (!active) return;
      setWeatherStatus(result.weather ? 'idle' : 'failed');
      setDraft(current => {
        const next = fillWeather(current, result.weather);
        return next === current ? current : { ...next, mutationId: crypto.randomUUID() };
      });
    }).catch(error => {
      if (!active) return;
      setWeatherStatus('failed');
      if (error instanceof ClothesError && error.status === 401) onExpired();
    });
    return () => { active = false; };
  }, [initial, onExpired, retry]);
  const snapshotTime = draft.weather?.fetchedAt && Number.isFinite(Date.parse(draft.weather.fetchedAt))
    ? new Intl.DateTimeFormat('en-GB', { timeZone: draft.context.timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(draft.weather.fetchedAt)) : null;
  const feeling = draft.feelings[period] ?? { ...blankFeeling(draft.context),
    outdoorTemperature: outdoorTemperatureForPeriod(draft.context, draft.weather, period, snapshotTime) };
  function changeFeeling(next: Partial<PeriodFeeling>) {
    const updated = { ...feeling, ...next };
    change({ feelings: { ...draft.feelings, [period]: updated }, outdoor: updated.outdoor });
  }
  const replaceItem = draft.items.find((item) => item.id === replace);
  const cut = currentCut({ ...draft, layers });
  const selectedItems = draft.items.filter(piece => categoryLabel(piece.category) === active);
  const selectedLayers = layers.filter(piece => categoryLabel(piece.category) === active);
  const otherLayers = layers.filter(piece => categoryLabel(piece.category) !== active);
  const all = active === '全部';
  const candidates = useMemo(() => draft.purpose === '睡觉' ? [] : recommend(filtered,
    effectiveContext({ ...draft.context, purpose: draft.purpose || null }, null), draft.weather, records, wearCounts, { pairCounts }),
    [filtered, draft.context, draft.purpose, draft.weather, records, wearCounts, pairCounts]);
  const choices = useMemo(() => {
    if (!active) return [];
    const matching = (replaceItem ? replacementChoices(replaceItem, draft.items, filtered) : filtered)
      .filter(item => wearable(item) && matchesItem(item, query) && (active === '全部' || itemCategories(item).includes(categoryLabel(active))));
    const sorted = rankRack(matching, candidates, draft.items.filter(piece => piece.id !== replaceItem?.id), pairCounts);
    if (draft.purpose === '睡觉') sorted.sort((a, b) => Number(!!b.item.sleepwear) - Number(!!a.item.sleepwear));
    return sorted.map(entry => entry.item);
  }, [active, replaceItem, draft.items, draft.purpose, filtered, query, candidates, pairCounts]);
  function pick(category: Category | '全部' | null) {
    setActive(category === active ? null : category);
    setQuery(''); setReplace(null);
  }
  const chosen = all ? draft.items : selectedItems;
  function select(item: ClothesItem) {
    if (active === '全部') {
      change(toggleRackItem({ ...draft, layers }, item));
      return;
    }
    if (!active) return;
    if (replaceItem) {
      change({ items: replaceSelectedItem(draft.items, replaceItem, item) });
      setReplace(null);
      return;
    }
    const selected = selectedItems.some(piece => piece.id === item.id);
    change({ items: [...draft.items.filter(piece => piece.id !== item.id), ...(selected ? [] : [wearAs(item, active)])] });
  }
  async function save() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const { value } = await clothesRequest<{ value: WearRecord }>('POST', { action: 'confirm', recordId: draft.id, revision: draft.revision,
        mutationId: draft.mutationId, notes: draft.notes ?? '', indoorTemperature: draft.indoorTemperature === undefined ? draft.context.indoorTemperature ?? null : draft.indoorTemperature, feelings: styled ? {} : draft.feelings, kind: draft.kind, purpose: draft.purpose, indoor: styled ? null : draft.indoor, outdoor: styled ? null : draft.outdoor, time: draft.time, indoorCoat: draft.indoorCoat,
        context: draft.context, weather: draft.weather, layers: layers.map(layer => ({ name: layer.name, category: layer.category, thickness: layer.thickness, indoor: wornIndoors(layer, draft.indoorCoat) })), items: draft.items.map(item => ({ id: item.id, revision: item.revision, category: item.category, indoor: wornIndoors(item, draft.indoorCoat) })) });
      writeLocal(key, null); onSaved(value);
    } catch (cause) {
      if (cause instanceof ClothesError) {
        if (cause.status === 401) onExpired();
        if (cause.status === 409 && !cause.wardrobeChanged) setConflict({ revision: (cause.current as WearRecord | null)?.revision ?? '' });
        if (cause.wardrobeChanged) { setWardrobeChanged(true); onRefresh(); }
      }
      setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="life-dialog clothes-dialog clothes-wear-dialog" aria-labelledby="wear-title" onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}>
    <form className="persistent-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="persistent-form-body">
      <div className="life-editor-heading"><div className="clothes-row"><h2 id="wear-title">{draft.revision ? '编辑穿搭' : '记录穿搭'}</h2><button type="button" className="clothes-save" disabled={busy} aria-label={`当前${styled ? '搭了' : '穿了'}，切换为${styled ? '穿了' : '搭了'}`} onClick={() => change({ kind: styled ? 'worn' : 'styled' })}>{styled ? '搭了' : '穿了'}</button></div><button type="button" disabled={busy} onClick={onClose}>稍后继续</button></div>
      <fieldset disabled={busy}>
        <div className="clothes-row clothes-selected-heading"><h3>{styled ? '我搭了什么' : '我穿了什么'}</h3><button type="button" className="clothes-link" aria-expanded={all} onClick={() => pick('全部')}>模拟衣柜 · 已选 {count} 件</button></div>
        <BodySelector cut={cut} items={draft.items} layers={layers} active={active === '全部' ? null : active} onPick={pick}
          onCut={next => { change(changeCut({ ...draft, layers }, next)); pick(null); }} />
        {active && <section className="clothes-part-panel" aria-label={active + '选衣'} key={active}>
          <div className="clothes-row">
            <strong>{replaceItem ? '替换' + itemLabel(replaceItem) : active}</strong>
            <button type="button" className="clothes-link" onClick={() => pick(null)}>收起</button>
          </div>
          {active !== '全部' && <>
            {selectedItems.map(item => <div className="clothes-layer-row" key={item.id}>
              <button type="button" className="clothes-picked" aria-label={'替换' + itemLabel(item)} aria-pressed={replace === item.id}
                onClick={() => { setReplace(replace === item.id ? null : item.id); setQuery(''); }}>
                <img src={photoUrl(item.photoId)} alt="" /><span>{itemLabel(item)}</span><small>{replace === item.id ? '取消替换' : '替换'}</small>
              </button>
              <button type="button" aria-label={'移除' + itemLabel(item)} onClick={() => {
                change({ items: draft.items.filter(piece => piece.id !== item.id) }); setReplace(null);
              }}>×</button>
            </div>)}
            <SelectedLayers layers={selectedLayers} onChange={next => change({ layers: [...otherLayers, ...next] })} />
            <LayerPicker category={active} recent={recent} onAdd={layer => {
              change({ layers: [...layers, layer], items: draft.items.filter(piece => piece.id !== replace) });
              setReplace(null);
            }} />
          </>}
          <div className="clothes-wardrobe-search">
            {control}
            <input type="search" value={query} aria-label="搜索衣物" placeholder="名称、昵称或分类" onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} />
          </div>
          {choices.length > 0 ? <PickerView key={JSON.stringify([scopeKey, query, replace])} items={choices} selected={chosen}
            action={replaceItem ? '换成' : '选这件'} onChoose={select}>
            <div className="clothes-grid clothes-picker-grid clothes-photo-choices">{choices.map(item => {
              const selected = chosen.some(piece => piece.id === item.id);
              return <button type="button" className="clothes-card" key={item.id} aria-pressed={selected}
                aria-label={`${selected ? '取消选择' : '选择'}${itemLabel(item)}作${all ? item.category : active}`} onClick={() => select(item)}>
                <img loading="lazy" src={photoUrl(item.photoId)} alt="" /><span className="clothes-piece-nickname">{itemLabel(item)}</span>
                {selected && <span className="clothes-choice-mark" aria-hidden="true">✓</span>}
              </button>;
            })}</div>
          </PickerView> : <p className="clothes-muted">暂无符合条件的衣物</p>}
        </section>}
        <OutfitWarmth items={pieces} indoorCoat={draft.indoorCoat} indoorOnly={draft.purpose === '睡觉'} />
        <div className="clothes-fields">
          <label>用途<select required value={draft.purpose} onChange={(e) => change({ purpose: e.target.value as Purpose, ...(e.target.value === '睡觉' ? { outdoor: null } : {}) })}><option value="">请选择</option>{PURPOSES.map((purpose) => <option key={purpose} value={purpose}>{PURPOSE_LABELS[purpose]}</option>)}</select></label>
        </div>
        {count > 0 && <div role="group" aria-label="室内穿着">
          <span className="clothes-label">室内穿着</span>
          <div className="clothes-checks">
            {draft.items.map(item => <label key={item.id}><input type="checkbox" checked={wornIndoors(item, draft.indoorCoat)}
              onChange={e => change({ items: draft.items.map(piece => piece.id === item.id ? { ...piece, indoor: e.target.checked } : piece) })} />{itemLabel(item)}</label>)}
            {layers.map((layer, index) => <label key={index}><input type="checkbox" checked={wornIndoors(layer, draft.indoorCoat)}
              onChange={e => change({ layers: layers.map((piece, i) => i === index ? { ...piece, indoor: e.target.checked } : piece) })} />{layer.name}</label>)}
          </div>
        </div>}
        {weatherStatus === 'loading' && <p className="clothes-muted" role="status">天气加载中…</p>}
        {weatherStatus === 'failed' && <p className="clothes-status" role="status">暂无天气 <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></p>}
        {!styled && <section className="clothes-feelings" aria-label="分时段体感">
          <div className={`clothes-feeling-layout${draft.purpose === '睡觉' ? ' clothes-feeling-layout-indoor' : ''}`}>
            {draft.purpose !== '睡觉' && <div className="clothes-periods" aria-label="体感时段">{DAY_PERIODS.map((value) => <button type="button" key={value} aria-pressed={period === value} onClick={() => setPeriod(value)}>{value}{draft.feelings[value]?.outdoor || draft.feelings[value]?.cycling ? ' ·' : ''}</button>)}</div>}
            <div className="clothes-feeling-controls">
              <label><button type="button" className="clothes-temperature-toggle" aria-expanded={shownTemperature === 'indoor'} onClick={() => setShownTemperature(shownTemperature === 'indoor' ? null : 'indoor')}>🏠 室内体感</button><select value={draft.indoor ?? ''} onChange={(e) => change({ indoor: (e.target.value || null) as Sensation | null })}><option value="">未记录</option>{SENSATIONS.map((value) => <option key={value}>{value}</option>)}</select></label>
              {shownTemperature === 'indoor' && <label className="clothes-temperature-detail">室内温度 °C<input type="number" min={-60} max={60} step={0.5} placeholder="未记录" value={draft.indoorTemperature === undefined ? draft.context.indoorTemperature ?? '' : draft.indoorTemperature ?? ''} onChange={(e) => change({ indoorTemperature: e.target.value === '' ? null : Number(e.target.value) })} /></label>}
              {draft.purpose !== '睡觉' && <>
                <label><button type="button" className="clothes-temperature-toggle" aria-expanded={shownTemperature === 'outdoor'} onClick={() => setShownTemperature(shownTemperature === 'outdoor' ? null : 'outdoor')}>🌤️ 室外体感</button><select value={feeling.outdoor ?? ''} onChange={(e) => changeFeeling({ outdoor: (e.target.value || null) as Sensation | null })}><option value="">未记录</option>{SENSATIONS.map((value) => <option key={value}>{value}</option>)}</select></label>
                {shownTemperature === 'outdoor' && <label className="clothes-temperature-detail">室外温度 °C<input type="text" inputMode="decimal" readOnly placeholder="天气未获取" value={feeling.outdoorTemperature ?? ''} /></label>}
                <label>🛵 骑电动车体感<select value={feeling.cycling ?? ''} onChange={(e) => changeFeeling({ cycling: (e.target.value || null) as Sensation | null })}><option value="">未记录</option>{SENSATIONS.map((value) => <option key={value}>{value}</option>)}</select></label>
              </>}
            </div>
          </div>
        </section>}
        <label className="clothes-full">备注<textarea maxLength={2000} value={draft.notes ?? ''} onChange={e => change({ notes: e.target.value })} /></label>
      </fieldset>
      {count > MAX_OUTFIT_ITEMS && <p className="life-error" role="alert">每套最多 {MAX_OUTFIT_ITEMS} 件</p>}
      {error && <p className="life-error" role="alert">{error}</p>}
      {wardrobeChanged && <button type="button" className="clothes-link" disabled={busy} onClick={() => {
        change({ items: draft.items.flatMap((piece) => { const current = items.find((item) => item.id === piece.id && wearable(item)); return current && itemCategories(current).includes(categoryLabel(piece.category)) ? [{ ...wearAs(current, piece.category), ...(piece.indoor !== undefined ? { indoor: piece.indoor } : {}) }] : []; }) }); setWardrobeChanged(false);
      }}>更新已选衣物</button>}
      {conflict && <div className="life-conflict"><button type="button" disabled={busy} onClick={() => { change({ revision: conflict.revision }); setConflict(null); }}>保留当前编辑</button></div>}
      </div>
      <div className="life-editor-actions"><button type="button" disabled={busy} onClick={() => { writeLocal(key, null); onClose(); }}>放弃</button><button className="life-primary" disabled={busy || !draft.purpose || !count || count > MAX_OUTFIT_ITEMS || !!conflict || wardrobeChanged}>{busy ? '保存中…' : styled ? '保存为一套' : '保存穿搭'}</button></div>
    </form>
  </dialog>;
}
