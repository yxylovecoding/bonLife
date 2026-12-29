import WardrobeMove from './WardrobeMove';
import { linkedClothesContext } from './calendarContext';
import { isCalendarDate } from '../utils/outlookCalendar';
import { useCallback, useEffect, useMemo, useState } from 'react';
import LoginPage from '../pages/LoginPage';
import { invalidateAccountRequests, requestSession, restoreSession } from '../utils/authClient';
import type { ClothesData, ClothesDayContext, ClothesItem, WearRecord } from './types';
import { CATEGORIES, categoryLabel, wearId } from './types';
import ClothesRack from './ClothesRack';
import { rankRack } from './rack';
import { loadWeather, matchesDay } from './weatherLoader';
import type { PairCounts, WeatherSnapshot } from './types';
import { deviceDate, emptyContext, totalWearCounts, effectiveContext, recommend } from './rules';
import { addTripDays } from './tripRules';
import { ClothesError, clothesRequest, photoUrl, readLocal, writeLocal } from './client';
import ItemEditor, { newItem, readItemDraft, type ItemDraft } from './ItemEditor';
import { itemCategories, outfitPairCounts, updatePairCounts } from './pairing';
import { itemWarmth, normalizeItem } from './warmth';
import { useWardrobe } from './WardrobeFilter';
import { itemLabel, matchesItem } from './wardrobe';
import { cityLabel } from '../utils/sceneCities';
import Today from './Today';
import SavedOutfits from './SavedOutfits';
import PhotoOptimizer from './PhotoOptimizer';
import WearEditor, { readWearDraftAt, readWearDraft, wearDraftKey, type WearDraft } from './WearEditor';
import InstallApp from '../components/InstallApp';
import { APP_LINKS } from '../utils/apps';
import '../life/life.css';
import './clothes.css';

let sessionPromise: ReturnType<typeof restoreSession> | undefined;
export default function BonClothes() {
  const [status, setStatus] = useState<'loading' | 'login' | 'ready' | 'error'>('loading');
  const [owner, setOwner] = useState('');
  const expired = useCallback(() => setStatus('login'), []);
  useEffect(() => {
    let active = true;
    sessionPromise ??= restoreSession();
    void sessionPromise.then((session) => { if (active) { setOwner(session.username || 'legacy'); setStatus(session.authenticated ? 'ready' : 'login'); } })
      .catch(() => { sessionPromise = undefined; if (active) setStatus('error'); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (status !== 'ready') return;
    let active = true;
    const check = () => void requestSession().then((session) => {
      if (active && (!session.authenticated || (session.username || 'legacy') !== owner)) expired();
    }).catch(() => undefined);
    const storage = (event: StorageEvent) => { if (event.key?.endsWith('logout-at') || event.key === 'bonbills-auth-changed-at') check(); };
    window.addEventListener('focus', check); window.addEventListener('storage', storage);
    return () => { active = false; window.removeEventListener('focus', check); window.removeEventListener('storage', storage); };
  }, [status, owner, expired]);
  return <div className="bonlife bonclothes">{status === 'login' ? <><LoginPage title="BonClothes" icon="/bonclothes.svg" /><div className="app-login-install"><InstallApp app="clothes" /></div></> : status === 'ready'
    ? <ClothesApp owner={owner} onExpired={expired} />
    : <main className="life-loading" role="status">{status === 'loading' ? '加载中…' : <>暂时无法连接<button onClick={() => window.location.reload()}>重试</button></>}</main>}</div>;
}

function ClothesApp({ owner, onExpired }: { owner: string; onExpired: () => void }) {
  const [clock, setClock] = useState(() => ({ date: deviceDate(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
  const { date: today, timezone } = clock;
  const [selectedDate, setSelectedDate] = useState<string | null>(() => {
    const requested = new URLSearchParams(window.location.search).get('date');
    return requested && isCalendarDate(requested) ? requested : null;
  });
  const [loadedDate, setLoadedDate] = useState<string | null>(null);
  const date = selectedDate ?? today;
  const tomorrow = date === addTripDays(today, 1), past = date < today;
  const [tab, setTab] = useState<'today' | 'wardrobe' | 'outfits'>('today');
  const [rack, setRack] = useState(false);
  const [size, setSize] = useState(() => readLocal<'small' | 'medium' | 'large'>(`bonclothes:view:${owner}`, 'medium'));
  const [category, setCategory] = useState('全部'), [status, setStatus] = useState('全部状态');
  const [query, setQuery] = useState('');
  const [discarded, setDiscarded] = useState(false), [moving, setMoving] = useState(false);
  const [data, setData] = useState<ClothesData | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0), [editor, setEditor] = useState<ItemDraft | null>(null);
  const refreshData = () => { invalidateAccountRequests(); setRefresh((value) => value + 1); };
  const [todayCity, setTodayCity] = useState<{ date: string; city: ClothesDayContext['location'] } | null>(null);
  const needTodayCity = (!!editor || moving) && date !== today && todayCity?.date !== today;
  useEffect(() => {
    if (!needTodayCity) return;
    const controller = new AbortController();
    void clothesRequest<{ city: ClothesDayContext['location'] }>('GET', { view: 'location', date: today }, controller.signal)
      .then(({ city }) => { if (!controller.signal.aborted) setTodayCity({ date: today, city }); })
      .catch(error => { if (error instanceof ClothesError && error.status === 401) onExpired(); });
    return () => controller.abort();
  }, [needTodayCity, today, onExpired]);
  const [hasDraft, setHasDraft] = useState(() => Boolean(readItemDraft(owner)));
  const [wearEditor, setWearEditor] = useState<{ draft: WearDraft; storageKey: string } | null>(null);
  const [hasWearDraft, setHasWearDraft] = useState(() => Boolean(readWearDraft(owner, date)));
  useEffect(() => { setHasWearDraft(Boolean(readWearDraft(owner, date))); }, [owner, date]);
  function openWear(draft: WearDraft) {
    const resumed = !draft.adopted && !draft.revision ? readWearDraft(owner, draft.context.date) : null;
    const next = resumed ?? draft;
    const storageKey = wearDraftKey(owner, next.context.date) + (next.revision ? `:${next.id}` : next.adopted ? ':recommendation' : '');
    setWearEditor({ draft: draft.adopted ? draft : readWearDraftAt(storageKey) ?? next, storageKey });
  }
  useEffect(() => {
    const tick = () => { const next = { date: deviceDate(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
      setClock((current) => current.date === next.date && current.timezone === next.timezone ? current : next); };
    const timer = window.setInterval(tick, 30000); window.addEventListener('focus', tick);
    return () => { clearInterval(timer); window.removeEventListener('focus', tick); };
  }, []);
  useEffect(() => {
    const abort = new AbortController(); let active = true;
    setLoading(true); setError('');
    void clothesRequest<ClothesData>('GET', { date, timezone }, abort.signal).then((result) => { if (active) { setData(result); setLoadedDate(date); } }).catch((cause) => {
      if (!active) return;
      if (cause instanceof ClothesError && cause.status === 401) onExpired();
      setError(cause instanceof Error ? cause.message : '读取失败，请重试');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; abort.abort(); };
  }, [date, timezone, refresh, onExpired]);
  const context = useMemo(() => {
    const saved = loadedDate === date && data?.context?.date === date ? { ...data.context, timezone } : emptyContext(date, timezone);
    return linkedClothesContext(saved, loadedDate === date ? data?.calendarLocation : undefined);
  }, [data?.context, data?.calendarLocation, loadedDate, date, timezone]);
  const onContext = useCallback((next: ClothesDayContext) => setData((current) => current && (next.date === date ? { ...current, context: next } : current)), [date]);
  const onRecord = useCallback((record: WearRecord) => setData((current) => {
    if (!current) return current;
    const previous = [...current.records, ...(current.outfits ?? [])].find((entry) => wearId(entry) === wearId(record));
    const wearCounts = { ...(current.wearCounts ?? totalWearCounts(current.records)) };
    if (previous && previous.kind !== 'styled') for (const item of previous.items) wearCounts[item.id] = Math.max(0, (wearCounts[item.id] ?? 0) - 1);
    if (record.kind !== 'styled') for (const item of record.items) wearCounts[item.id] = (wearCounts[item.id] ?? 0) + 1;
    let pairCounts = current.pairCounts ?? outfitPairCounts([...current.records, ...(current.outfits ?? [])]);
    if (previous) pairCounts = updatePairCounts(pairCounts, previous.items, -1);
    pairCounts = updatePairCounts(pairCounts, record.items, 1);
    return { ...current, wearCounts, pairCounts,
      records: [...(record.kind === 'styled' ? [] : [record]), ...current.records.filter((entry) => wearId(entry) !== wearId(record))],
      outfits: [...(record.kind === 'styled' ? [record] : []), ...(current.outfits ?? []).filter((entry) => wearId(entry) !== wearId(record))],
    };
  }), []);
  function saved(item: ClothesItem) {
    setData((current) => current && ({ ...current, items: [...current.items.filter((old) => old.id !== item.id), ...(!item.deleted ? [item] : [])] }));
    setEditor(null); setHasDraft(false); refreshData();
  }
  function openItem(item: ClothesItem) {
    const draft = readItemDraft(owner);
    // A saved draft belongs to one item, never to whichever card was clicked.
    if (draft && draft.item.id !== item.id) {
      setError('请先继续编辑并保存或放弃草稿');
      return;
    }
    setEditor(draft ?? { item: { ...item }, photo: '', mutationId: crypto.randomUUID() });
  }
  const wardrobe = useMemo(() => (data?.items ?? []).filter((item) => !item.deleted && (item.status === '已丢弃') === discarded), [data?.items, discarded]);
  const history = useMemo(() => [...(data?.records ?? []), ...(data?.outfits ?? [])], [data?.records, data?.outfits]);
  const pairs = useMemo(() => data?.pairCounts ?? outfitPairCounts(history), [data?.pairCounts, history]);
  const discardedCount = (data?.items ?? []).filter((item) => !item.deleted && item.status === '已丢弃').length;
  const { filtered, control, scopeKey } = useWardrobe(wardrobe, context.location, date, true);
  const items = (discarded ? wardrobe : filtered).filter((item) => (discarded || matchesItem(item, query)) && (category === '全部' || (category === '睡衣' ? item.sleepwear : itemCategories(item).some((role) => role === category))) && (discarded || status === '全部状态' || item.status === status));
  return <main className="life-shell clothes-shell">
    <header className="life-header"><h1><img src="/bonclothes.svg" alt="" width="27" height="27" />BonClothes</h1><div className="life-header-actions"><a href={APP_LINKS.log.url}>BonLog</a><InstallApp app="clothes" /><button onClick={async () => {
      try { await requestSession({ method: 'DELETE' }); localStorage.setItem('bonclothes-logout-at', String(Date.now())); onExpired(); }
      catch { setError('退出失败，请重试'); }
    }}>退出</button></div></header>
    <div className="life-toolbar"><nav className="life-tabs" aria-label="BonClothes"><button aria-pressed={tab === 'today'} onClick={() => setTab('today')}>今日</button><button aria-pressed={tab === 'wardrobe'} onClick={() => setTab('wardrobe')}>衣柜</button><button aria-pressed={tab === 'outfits'} onClick={() => setTab('outfits')}>搭配</button></nav><input className="clothes-date clothes-date-picker" type="date" aria-label="穿搭日期" min="2000-01-01" max="2100-12-31" value={date} onChange={(e) => { if (e.target.value && e.target.validity.valid) setSelectedDate(e.target.value === today ? null : e.target.value); }} /></div>
    {error && <div className="life-error-banner" role="alert">{error}<button onClick={() => refreshData()}>重试</button></div>}
    {!data || loadedDate !== date ? <div className="clothes-empty" role="status">{loading ? '加载中…' : '暂无数据'}</div>
      : tab === 'today' ? <Today key={`${date}:${timezone}`} owner={owner} items={data.items} initial={context} calendarLocation={data.calendarLocation} records={data.records} outfits={data.outfits ?? []} wearCounts={data.wearCounts} pairCounts={data.pairCounts}
        tomorrow={tomorrow} past={past} onReviewDay={setSelectedDate} onToggleDay={() => { setSelectedDate(date === today ? addTripDays(today, 1) : null); }} onContext={onContext} onOpenWear={openWear} hasWearDraft={hasWearDraft} onExpired={onExpired} onRefresh={() => refreshData()} onWardrobe={() => { setTab('wardrobe'); setEditor(readItemDraft(owner) ?? { item: newItem(), photo: '', mutationId: crypto.randomUUID() }); }} />
        : tab === 'outfits' ? <SavedOutfits outfits={data.outfits ?? []} items={data.items} context={context.date === today ? context : { ...emptyContext(today, timezone), location: context.location }} onOpenWear={openWear} hasWearDraft={hasWearDraft} />
        : moving ? <WardrobeMove wardrobe={wardrobe} city={date === today ? context.location : todayCity?.date === today ? todayCity.city : null} date={today} size={size} refreshing={loading}
          onClose={() => setMoving(false)} onRefresh={refreshData} onExpired={onExpired} onMoved={updated => {
            const changes = new Map(updated.map(item => [item.id, item]));
            setData(current => current && ({ ...current, items: current.items.map(item => {
              const next = changes.get(item.id); return next ? { ...item, ...normalizeItem(next), storageCity: next.storageCity } : item;
            }) })); refreshData();
          }} /> : <section aria-label={discarded ? '已丢弃衣物' : '衣柜'}><div className="clothes-wardrobe-toolbar"><div>{discarded && <><button type="button" className="clothes-icon-button" aria-label="返回衣柜" title="返回衣柜" onClick={() => setDiscarded(false)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m12 5-7 7 7 7M5 12h14" /></svg></button><span className="clothes-archive-label">已丢弃{discardedCount > 0 ? ` · ${discardedCount}` : ''}</span></>}<select aria-label="衣物分类" value={category} onChange={(e) => setCategory(e.target.value)}>{['全部', ...CATEGORIES, '睡衣'].map((value) => <option key={value}>{value}</option>)}</select>{!discarded && <select aria-label="衣物状态" value={status} onChange={(e) => setStatus(e.target.value)}>{['全部状态', '可穿', '收起'].map((value) => <option key={value}>{value}</option>)}</select>}</div>{!discarded && <div><button type="button" className="clothes-icon-button" aria-label="搬家模式" title="搬家模式" onClick={() => setMoving(true)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 7 9-4 9 4-9 4-9-4v10l9 4 9-4V7M12 11v10M7 5l10 4" /></svg></button><button type="button" className="clothes-icon-button" aria-label={`查看已丢弃衣物（${discardedCount} 件）`} title={`已丢弃（${discardedCount} 件）`} onClick={() => setDiscarded(true)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6" /></svg></button><button className="life-primary" onClick={() => {
          const draft = readItemDraft(owner); setEditor(draft ?? { item: newItem(), photo: '', mutationId: crypto.randomUUID() });
        }}>{hasDraft ? '继续编辑' : '新增衣物'}</button></div>}</div>
          {!discarded && <div className="clothes-wardrobe-search">{control}<input type="search" aria-label="搜索衣柜" placeholder="名称、昵称或分类" value={query} onChange={e => setQuery(e.target.value)} /></div>}
          {!discarded && <div className="clothes-view" aria-label="衣柜视图"><button type="button" aria-pressed={rack} onClick={() => setRack(!rack)}>模拟衣柜</button><span>图片大小</span>{([['small', '小'], ['medium', '中'], ['large', '大']] as const).map(([value, label]) => <button key={value} aria-pressed={!rack && size === value} onClick={() => { setRack(false); setSize(value); writeLocal(`bonclothes:view:${owner}`, value); }}>{label}</button>)}</div>}
          {discarded ? <div className="clothes-discarded-list">{items.map((item) => <button type="button" key={item.id} className="clothes-row" onClick={() => openItem(item)}><strong>{itemLabel(item)}</strong><span>{categoryLabel(item.category)} · {item.color} <span aria-hidden="true">›</span></span></button>)}</div>
            : rack && items.length ? <WardrobeRack filterKey={JSON.stringify([date, category, status, query, scopeKey])} items={items} wardrobe={filtered}
              context={context} records={history} wearCounts={data.wearCounts} pairs={pairs} onOpen={openItem} />
            : <div className={`clothes-grid clothes-wardrobe-grid clothes-size-${size}`}>{items.map((item) => <button className="clothes-card" key={item.id} onClick={() => openItem(item)}><img loading="lazy" src={photoUrl(item.photoId)} alt={itemLabel(item)} /><div className="clothes-card-caption"><div><strong>{itemLabel(item)}</strong>{item.storageCity && <span>{cityLabel(item.storageCity)}</span>}</div><span>{itemWarmth(item)}°C{item.sleepwear ? ' · 睡衣' : ''}{item.status === '收起' ? ' · 收起' : ''}</span></div></button>)}</div>}
          {!items.length && <div className="clothes-empty">{wardrobe.length ? '暂无符合条件的衣物' : discarded ? '还没有丢弃的衣物' : '添加第一件衣物'}</div>}
        </section>}
    <footer className="clothes-footer"><a href={APP_LINKS.bills.url}>BonBills</a>{tab === 'wardrobe' && <PhotoOptimizer storage={data?.photoStorage} onExpired={onExpired} />}<button disabled={loading} onClick={() => refreshData()}>{loading ? '刷新中…' : '刷新'}</button></footer>
    {editor && <ItemEditor recent={data?.recentLayers ?? []} temperatures={data?.layerWarmth ?? {}} wardrobe={data?.items ?? []} currentCity={date === today ? context.location : todayCity?.date === today ? todayCity.city : null} initial={editor} owner={owner} onClose={() => { setEditor(null); setHasDraft(Boolean(readItemDraft(owner))); }} onSaved={saved} onExpired={onExpired} />}
    {wearEditor && data && <WearEditor records={history} wearCounts={data.wearCounts} recent={data.recentLayers ?? []} temperatures={data.layerWarmth ?? {}} initial={wearEditor.draft} storageKey={wearEditor.storageKey} items={data.items} pairCounts={pairs} onSaved={(record) => {
      onRecord(record); refreshData(); setWearEditor(null); setHasWearDraft(Boolean(readWearDraft(owner, date))); setTab(record.kind === 'styled' ? 'outfits' : 'today');
      if (record.kind !== 'styled') setSelectedDate(record.date === today ? null : record.date);
    }} onClose={() => { setWearEditor(null); setHasWearDraft(Boolean(readWearDraft(owner, date))); }} onExpired={onExpired} onRefresh={() => refreshData()} />}
  </main>;
}

function WardrobeRack({ filterKey, items, wardrobe, context, records, wearCounts, pairs, onOpen }: {
  filterKey: string; items: ClothesItem[]; wardrobe: ClothesItem[]; context: ClothesDayContext; records: WearRecord[];
  wearCounts?: Record<string, number>; pairs: PairCounts; onOpen: (item: ClothesItem) => void;
}) {
  const [weather, setWeather] = useState<WeatherSnapshot | null>(null);
  useEffect(() => {
    if (context.manualWeather || !context.location) return;
    let live = true;
    void loadWeather(context.location, context.date, context.timezone).then(result => {
      if (live && matchesDay(context, result.weather)) setWeather(result.weather);
    }).catch(() => { /* The wardrobe can still be browsed offline. */ });
    return () => { live = false; };
  }, [context]);
  const candidates = useMemo(() => recommend(wardrobe, effectiveContext(context, null), matchesDay(context, weather) ? weather : null, records, wearCounts, { pairCounts: pairs }),
    [wardrobe, context, weather, records, wearCounts, pairs]);
  const ranked = rankRack(items, candidates, [], pairs).map(entry => entry.item);
  return <ClothesRack key={filterKey} items={ranked} action="编辑" onChoose={onOpen} />;
}
