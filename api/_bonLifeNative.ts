import { INVEST_POSITION_KEYS, summarizeInvestPositionItems } from '../src/utils/investPositionItems.js';
import { investMeta } from '../src/data/mockData.js';
import { filterWardrobe } from '../src/clothes/wardrobe.js';
import { createHash, randomUUID } from 'node:crypto';
import { kv } from './_accountKv.js';
import { entriesKey, LIFE_SETTINGS_KEY, LIFE_SYMPTOM_ENTRIES_KEY } from './_bonLife.js';
import { SAVE_WELL } from './_lifeWell.js';
import { EYE_FIELDS, DISCOMFORT_FIELDS, symptomSummary } from '../src/utils/lifeSymptoms.js';
import { SKIN_FIELDS } from '../src/utils/lifeSkin.js';
import { readWellDaySummary } from './_bonLifeWellDay.js';
import { BODY_FIELDS, DEFAULT_CYCLE, parseCycleSettings, parseLifeEdit, type BodyMetric, type LifeEntry } from '../src/utils/bonLife.js';
import { parseWellEdit } from '../src/utils/lifeWell.js';
import { makeupSummary } from '../src/utils/lifeMakeup.js';
import { isCalendarDate } from '../src/utils/outlookCalendar.js';
import { ITEMS_KEY, WEAR_KEY, CONTEXTS_KEY, photoKey, receiptKey, signature, readClothesCalendar, readWeather } from './_bonClothes.js';
import { readR2Photo, r2Photo } from './_clothesR2.js';
import { itemInput, contextInput, photoInput } from './_clothesValidation.js';
import { mutateClothes } from './_bonClothesRoute.js';
import { CATEGORIES, COLORS, SCENES, PURPOSES, SENSATIONS, wearId, type ClothesItem, type WearRecord } from '../src/clothes/types.js';
import { emptyContext, effectiveContext, recommend, replacements, replacePiece } from '../src/clothes/rules.js';
import { linkedClothesContext } from '../src/boncal/clothesContext.js';
import { normalizeItem, wearable } from '../src/clothes/warmth.js';
import { calibrateWardrobe } from '../src/clothes/thermalLearning.js';
import { readCalendarLocations } from './_calendarWeather.js';
import { readTripForecast } from './_clothesTrips.js';
import { ledgerRecordsFromState, ledgerScopeHasGaps } from './_bonLifeLedger.js';
import { bodySeries } from '../src/utils/lifeBody.js';
import { withUpdatedAccounts } from '../src/utils/accountBalanceEdit.js';
import { resolveWishBillSpending } from '../src/utils/wishes.js';
import { detectAllTrips } from '../src/utils/trips.js';
import { normalizeBudgetSwings } from '../src/calculations/budget.js';

export type NativeModule = 'well' | 'clothes' | 'bills';
export interface NativeField { key: string; label: string; type?: string; options?: string[]; unit?: string; min?: number; max?: number; required?: boolean; optionLabels?: string[] }
export interface NativeRow { id: string; date: string; title: string; summary: string; values: Record<string, any>; revision: string; photoId?: string; itemIds?: string[] }
export interface NativeView { module: NativeModule; kind: string; date: string; title: string; fields: NativeField[]; rows: NativeRow[]; completeness: 'complete' | 'partial'; hint?: string; nextCursor?: string; [key: string]: unknown }
export interface NativeEdit { source: 'bonlife-native-v1'; module: NativeModule; kind: string; date: string; operation: string; target: string; mutationId: string; before: NativeRow | null; after: NativeRow | null; command: Record<string, any>; }
const optionLabels:Record<string,string>={income:'收入',expense:'支出',durable:'耐用品',consumable:'消耗品',active:'使用中',retired:'已停用'};
const f = (key: string, label: string, type = 'text', options?: readonly string[], required = false): NativeField => ({ key, label, type, ...(options ? { options: [...options],optionLabels:options.map(x=>optionLabels[x]??x) } : {}), required });
const text = (v: unknown, max = 2000) => { if (typeof v !== 'string' || v.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)) throw Error('内容无效'); return v.trim(); };
const number = (v: unknown, min = 0, max = 1e12) => { const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN; if (!Number.isFinite(n) || n < min || n > max) throw Error('数值无效'); return n; };
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const obj = (v: any): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const revision = (v: unknown) => hash(v ?? null);
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
const emptyView = (module: NativeModule, kind: string, date: string, title: string, fields: NativeField[] = []): NativeView => ({ module, kind, date, title, fields, rows: [], completeness: 'complete' });
const row = (id: string, date: string, title: string, summary: string, values: Record<string, any>, raw: unknown): NativeRow => ({ id, date, title, summary, values, revision: revision(raw) });
export const NATIVE_KINDS: Record<NativeModule, readonly string[]> = { well: ['summary','body','mood','eyes','discomfort','skin','makeup','cycle'], clothes: ['item','outfit','recommend','photo'], bills: ['transaction','budget','balance','asset','wish','trip'] };
export function nativeKind(module: unknown, kind: unknown): module is NativeModule { return typeof module === 'string' && Object.hasOwn(NATIVE_KINDS, module) && typeof kind === 'string' && NATIVE_KINDS[module as NativeModule].includes(kind); }
export function nativeDate(value: unknown): string { if (typeof value !== 'string' || !isCalendarDate(value) || value < '2000-01-01' || value > '2099-12-31') throw Error('日期无效'); return value; }
export const NATIVE_CAS = `
local receipt = redis.call('GET', KEYS[2])
if receipt then return receipt == ARGV[3] and 1 or -1 end
local current
if ARGV[4] == '' then current = redis.call('GET', KEYS[1])
else current = redis.call('HGET', KEYS[1], ARGV[4]) end
if (current or 'null') ~= ARGV[1] then return 0 end
if ARGV[4] == '' then redis.call('SET', KEYS[1], ARGV[2])
elseif ARGV[5] == 'delete' then redis.call('HDEL', KEYS[1], ARGV[4])
else redis.call('HSET', KEYS[1], ARGV[4], ARGV[2]) end
redis.call('SET', KEYS[2], ARGV[3], 'EX', 2592000)
return 1
`;

export async function nativeQuery(module: NativeModule, kind: string, date: string, params: Record<string, any> = {}): Promise<NativeView> {
  if (!nativeKind(module, kind)) throw Error('分类无效'); nativeDate(date);
  if (module === 'well') return queryWell(kind, date, params);
  if (module === 'clothes') return queryClothes(kind, date, params);
  return queryBills(kind, date, params);
}
async function wellEntries(date: string, start?: string) {
  const years = [...new Set([date.slice(0,4), start?.slice(0,4)].filter(Boolean))];
  const sources = await Promise.all(years.map(y => kv.hgetall<Record<string, LifeEntry>>(entriesKey(Number(y)))));
  return Object.assign({}, ...sources) as Record<string, LifeEntry>;
}
async function queryWell(kind: string, date: string, params: Record<string, any>) {
  const start = params.start ? nativeDate(params.start) : kind==='body' ? date.slice(0,7)+'-01' : date;
  if (start > date || Date.parse(date) - Date.parse(start) > 366 * 86400000) throw Error('日期范围无效');
  const [entries, settings] = await Promise.all([wellEntries(date, start), kv.hgetall<Record<string, any>>(LIFE_SETTINGS_KEY)]);
  const titles: Record<string,string> = { summary:'健康日览', body:'身体指标', mood:'心情', eyes:'眼睛', discomfort:'身体症状', skin:'皮肤护理', makeup:'化妆', cycle:'周期设置' };
  const view = emptyView('well',kind,date,titles[kind]);
  if (kind === 'summary') {const source=await readWellDaySummary(date,today());view.rows=source.records.map(x=>row(x.id,date,x.title,x.summary,{},null));return view;}
  if (kind === 'cycle') {
    const c = settings?.cycle ?? DEFAULT_CYCLE;
    view.fields = [f('lastPeriodStart','最近开始日期','date'),f('cycleLength','周期天数','number'),f('periodLength','经期天数','number')];
    view.rows=[row('cycle',date,'周期设置',`${c.cycleLength} 天 · 经期 ${c.periodLength} 天`,{lastPeriodStart:c.lastPeriodStart,cycleLength:c.cycleLength,periodLength:c.periodLength},c)]; return view;
  }
  if (kind === 'body') view.fields=Object.entries(BODY_FIELDS).map(([key,d])=>({ ...f(key,d.label,'number'),unit:d.unit,min:'min' in d ? d.min : 0,max:d.max }));
  else if (kind === 'makeup') view.fields=[f('face','面部化妆','select',['未记录','未化妆','化妆']),f('eyes','眼部化妆','select',['未记录','未化妆','化妆'])];
  else {view.fields=[f('text','记录内容','textarea')];const details=kind==='eyes'?EYE_FIELDS:kind==='discomfort'?DISCOMFORT_FIELDS:kind==='skin'?SKIN_FIELDS:{};view.fields.push(...Object.entries(details).map(([k,label])=>f('detail.'+k,String(label),'text')));}
  const nativeKindName=kind==='makeup'?'makeup':kind;
  for (const [key,entry] of Object.entries(entries)) {
    if (!key.startsWith(nativeKindName+':')) continue;
    const d=key.slice(nativeKindName.length+1); if(d<start || d>date)continue;
    if(kind==='body') { if(!Object.keys(entry.body??{}).length && !entry.text)continue; const values={...entry.body};const summary=Object.entries(values).map(([k,v])=>`${BODY_FIELDS[k as BodyMetric]?.label??k} ${v} ${BODY_FIELDS[k as BodyMetric]?.unit??''}`).join(' · ');view.rows.push(row(key,d,'身体指标',summary,values,entry)); }
    else if(kind==='makeup') { const m=entry.makeup; if(m && (m.face!==null||m.eyes!==null))view.rows.push(row(key,d,'化妆',makeupSummary(m).join(' · '),{face:m.face===null?'未记录':m.face?'化妆':'未化妆',eyes:m.eyes===null?'未记录':m.eyes?'化妆':'未化妆'},entry)); }
    else if(entry.text || Object.keys(obj(entry[kind as keyof LifeEntry])).length) view.rows.push(row(key,d,titles[kind],[entry.text,...(kind==='eyes'||kind==='discomfort'?symptomSummary(kind,entry[kind]):[])].filter(Boolean).join(' · '),{text:entry.text||'',...Object.fromEntries(Object.entries(obj(entry[kind as keyof LifeEntry])).filter(([,v])=>typeof v==='string').map(([k,v])=>['detail.'+k,v]))},entry));
  }
  view.rows.sort((a,b)=>b.date.localeCompare(a.date));if(kind==='body'){const metric=Object.hasOwn(BODY_FIELDS,params.metric)?params.metric as BodyMetric:'weight';const years=[...new Set([start.slice(0,4),date.slice(0,4)])];view.trend={metric,label:BODY_FIELDS[metric].label,unit:BODY_FIELDS[metric].unit,points:years.flatMap(y=>bodySeries(entries,metric,Number(y))).filter(x=>x.date>=start&&x.date<=date)};}return view;
}
async function wardrobe(date: string) {
  const [stored,wears] = await Promise.all([kv.hgetall<Record<string,ClothesItem>>(ITEMS_KEY),kv.hgetall<Record<string,WearRecord>>(WEAR_KEY)]);
  const original=Object.values(stored??{}).filter(x=>!x.deleted).map(normalizeItem),records=Object.values(wears??{});
  return { original, items:calibrateWardrobe(original,records,today()).items,records };
}
async function clothesLocationContext(date:string, params:Record<string,any>) {
  const [saved,locations]=await Promise.all([kv.hget<any>(CONTEXTS_KEY,date),readCalendarLocations(date,date)]);
  let context=linkedClothesContext(saved??emptyContext(date,'Asia/Shanghai'),locations[date]);
  if(params.city){const choices=locations[date]?.locations.filter(x=>x.name.includes(String(params.city)))??[];if(choices.length!==1)throw Error('请从当天日历城市中选择唯一地点');context={...context,location:choices[0]};}
  return {context,cities:locations[date]?.locations.map(x=>x.name)??[]};
}
async function clothesContext(date:string, params:Record<string,any>, location:Awaited<ReturnType<typeof clothesLocationContext>>) {
  const {context:located,cities}=location,calendar=await readClothesCalendar(date,'Asia/Shanghai');
  let context=effectiveContext({...located,purpose:params.purpose??located.purpose??'休闲',...(params.scene&&SCENES.includes(params.scene)?{scene:params.scene}:{}),...(typeof params.active==='boolean'?{active:params.active}:{})},calendar);
  let weather=null,warning='';
  if(!context.location)warning='请先确定当天的城市';
  else try { if(date>today()){const r=await readTripForecast(context.location,date,date,context.timezone);weather=r.days[date]??null;if(r.stale||r.error)warning=r.error||'天气使用上次结果';}else{const r=await readWeather(context.location,date,context.timezone);weather=r.weather; if(r.stale)warning='天气使用上次结果';}} catch{warning='暂时读不到天气，仍可手动选择衣物';}
  return {context,weather,warning,cities};
}
async function queryClothes(kind:string,date:string,params:Record<string,any>) {
  const view=emptyView('clothes',kind,date,kind==='item'?'我的衣柜':kind==='recommend'?'穿搭建议':'当天穿搭');
  if(kind==='photo') {
    const id=text(params.target,80);if(!/^[a-zA-Z0-9-]{16,80}$/.test(id))throw Error('照片标识无效');
    const items=await kv.hgetall<Record<string,ClothesItem>>(ITEMS_KEY);
    if(!Object.values(items??{}).some(x=>!x.deleted&&x.photoId===id))throw Error('照片已不可用');
    const raw=await kv.get<string>(photoKey(id));if(!raw)throw Error('照片不存在');const ref=r2Photo(raw);
    view.photo=ref?`data:${ref.mime};base64,${(await readR2Photo(ref)).toString('base64')}`:raw;return view;
  }
  const {original,items,records}=await wardrobe(date);
  const location=await clothesLocationContext(date,params),locationContext=location.context;
  const local=(list:ClothesItem[])=>filterWardrobe(list,locationContext.location,locationContext.location?'local':'unset');
  const localOriginal=local(original);
  if(kind==='item'||kind==='outfit'){
    view.context=locationContext;
    if(!locationContext.location){view.completeness='partial';view.hint='请先确定当天城市，仅显示未设置地址的衣物';}
  }
  if(kind==='item') {
    view.fields=[f('name','名称','text',undefined,true),f('category','分类','select',CATEGORIES,true),f('color','颜色','select',COLORS,true),f('status','状态','select',['可穿','待洗','收起','已丢弃'],true),f('thickness','厚度','select',['1','2','3']),f('active','适合运动','select',['否','是']),f('windproof','防风','select',['否','是']),f('waterproof','防水','select',['否','是'])];
    view.rows=localOriginal.map(i=>({...row(i.id,date,i.nickname||i.name,`${i.category} · ${i.color} · ${i.status}`,{name:i.name,category:i.category,color:i.color,status:i.status,thickness:String(i.thickness),active:i.active?'是':'否',windproof:i.windproof?'是':'否',waterproof:i.waterproof?'是':'否'},i),photoId:i.photoId}));return view;
  }
  view.fields=[f('purpose','用途','select',PURPOSES,true),f('kind','记录类型','select',['搭配方案','实际穿着'],true),f('time','时间','time'),f('notes','备注','textarea'),f('scene','场景','select',SCENES),f('active','运动场景','select',['否','是']),f('indoor','室内体感','select',['未记录',...SENSATIONS]),f('outdoor','室外体感','select',['未记录',...SENSATIONS]),f('indoorCoat','室内穿外套','select',['是','否'])];
  if(kind==='outfit') {
    view.rows=records.filter(x=>x.date===date).map(x=>({...row(wearId(x),date,x.kind==='styled'?'搭配方案':'实际穿着',x.items.map(i=>i.nickname||i.name).join('、'),{purpose:x.purpose??x.context.purpose??'休闲',kind:x.kind==='styled'?'搭配方案':'实际穿着',time:x.time??'08:00',notes:x.notes??'',indoor:x.indoor??'未记录',outdoor:x.outdoor??'未记录',...(x.indoorCoat===undefined?{}:{indoorCoat:x.indoorCoat?'是':'否'})},x),itemIds:x.items.map(i=>i.id)}));
    const localIds=new Set(localOriginal.map(i=>i.id)),recordIds=new Set(records.filter(x=>x.date===date).flatMap(x=>x.items.map(i=>i.id)));
    view.items=original.filter(i=>localIds.has(i.id)||recordIds.has(i.id)).map(i=>({id:i.id,title:i.nickname||i.name,name:i.name,subtype:i.subtype??'',revision:revision(i),category:i.category,color:i.color,status:i.status,photoId:i.photoId,historicalOnly:!localIds.has(i.id)}));return view;
  }
  const {context,weather,warning,cities}=await clothesContext(date,params,location);
  view.context=context;view.weather=weather;view.hint=warning;view.cities=cities;
  if(warning || !context.scene || context.active===null) {view.completeness='partial';view.hint=warning||'请先选择当天的室内外活动场景';}
  const requested=Array.isArray(params.itemIds)?params.itemIds:[];
  const available=filterWardrobe(items,context.location,context.location?'local':'unset');
  const fixed=requested.map(id=>available.find(i=>i.id===id)).filter((x):x is ClothesItem=>!!x);
  if(fixed.length!==requested.length)throw Error('衣柜已变化，请重新选择');
  const clean=available.filter(i=>i.status==='可穿');
  let outfits=recommend(clean,context,weather,records,undefined,{fixedItems:fixed}).slice(0,6);
  if(params.replace && fixed.length){const previous=fixed.find(i=>i.id===params.replace);if(!previous)throw Error('请先选中要替换的单品');const outfit={items:fixed,missing:[],key:'selected'};const options=replacements(previous,outfit,clean,context,weather).filter(i=>!params.target||i.id===params.target);outfits=options.map(next=>replacePiece(outfit,previous.id,next,clean,context,weather)).slice(0,12);}
  view.rows=outfits.map((x,i)=>({...row('suggestion-'+i,date,'搭配 '+(i+1),x.items.map(p=>p.nickname||p.name).join('、'),{purpose:context.purpose??'休闲',kind:'搭配方案',time:'08:00',notes:'',scene:context.scene??'',active:context.active?'是':'否'},x),itemIds:x.items.map(p=>p.id)}));
  view.items=filterWardrobe(original,context.location,context.location?'local':'unset').map(i=>({id:i.id,title:i.nickname||i.name,name:i.name,subtype:i.subtype??'',revision:revision(i),category:i.category,color:i.color,status:i.status,photoId:i.photoId}));
  return view;
}
async function queryBills(kind:string,date:string,params:Record<string,any>) {
  const titles:Record<string,string>={transaction:'一木收支',budget:'预算调整',balance:'账户盘账',asset:'资产与物品',wish:'心愿',trip:'出行费用'};
  const view=emptyView('bills',kind,date,titles[kind]);
  if(kind==='asset') {
    const stored=await kv.get<any>('monthly-records');
    const records=Array.isArray(stored?.records)?stored.records:[];
    const record=records.filter((r:any)=>typeof r.yearMonth==='string'&&/^20\d{2}-[01]\d$/.test(r.yearMonth)&&r.yearMonth<=date.slice(0,7)&&r.investPositionItems&&typeof r.investPositionItems==='object').sort((a:any,b:any)=>b.yearMonth.localeCompare(a.yearMonth))[0];
    if(record){
      const summary=summarizeInvestPositionItems(record.investPositionItems);
      const money=(v:number)=>Number.isFinite(v)?v.toFixed(2):'—';
      const rows:Array<{id:string;title:string;marketValue:string;profit:string}>=INVEST_POSITION_KEYS.filter(key=>record.investPositionItems[key]?.length).map(key=>({id:key,title:investMeta[key].label,marketValue:money(summary.marketValueByCategory[key]),profit:money(summary.holdingProfitByCategory[key]+summary.historicalProfitByCategory[key])}));
      if(record.investPositionItems.aggregate?.length)rows.push({id:'aggregate',title:'未分类汇总',marketValue:money(summary.aggregateMarketValueCny),profit:money(summary.aggregateProfitCny)});
      if(summary.accountHistoricalProfitCny)rows.push({id:'account',title:'账户历史收益',marketValue:'0.00',profit:money(summary.accountHistoricalProfitCny)});
      view.portfolio={marketValue:money(summary.totalMarketValueCny),profit:money(summary.totalProfitCny),asOf:record.yearMonth+' · 最新已保存持仓',rows};
    }else view.portfolio={rows:[],marketValue:'—',profit:'—',asOf:'',hint:'还没有已保存的投资持仓'};
  }
  if(kind==='asset'&&params.metric==='portfolio')return view;
  if(kind==='transaction') {
    const start=params.start?nativeDate(params.start):date.slice(0,7)+'-01';if(start>date||Date.parse(date)-Date.parse(start)>366*86400000)throw Error('日期范围无效');
    const [bill,monthly]=await Promise.all([kv.get<any>('bill-details'),kv.get<any>('monthly-records')]);
    const state={bill,monthly,billJson:JSON.stringify(bill??null),monthlyJson:JSON.stringify(monthly??null)};const months=[...new Set(Array.from({length:Math.floor((Date.parse(date)-Date.parse(start))/86400000)+1},(_,i)=>new Date(Date.parse(start)+i*86400000).toISOString().slice(0,7)))];
    const all=ledgerRecordsFromState(state).filter(x=>x.date>=start&&x.date<=date);
    const cents=(s:string)=>Math.round(Number(s)*100);const expense=all.filter(x=>x.direction==='支出').reduce((n,x)=>n+cents(x.amount),0);const income=all.filter(x=>x.direction==='收入').reduce((n,x)=>n+cents(x.amount),0);
    const categories:Record<string,number>={};for(const x of all)if(x.direction==='支出')categories[x.category]=(categories[x.category]??0)+cents(x.amount);
    view.completeness=ledgerScopeHasGaps(state,months)?'partial':'complete';view.summary={start,end:date,expense:(expense/100).toFixed(2),income:(income/100).toFixed(2),count:all.length,categories:Object.entries(categories).map(([title,n])=>({title,amount:(n/100).toFixed(2)})).sort((a,b)=>Number(b.amount)-Number(a.amount))};
    const offset=Number(params.cursor??0);if(!Number.isSafeInteger(offset)||offset<0||offset>all.length)throw Error('分页无效');
    view.rows=all.slice().sort((a,b)=>b.date.localeCompare(a.date)).slice(offset,offset+30).map(x=>row(x.id,x.date,x.title,`${x.direction} ${x.amount} 元 · ${x.category}`,{},x));if(offset+30<all.length)view.nextCursor=String(offset+30);return view;
  }
  const config=obj(await kv.get('app-config')),data=obj(config.config);
  if(kind==='budget') {view.fields=[f('direction','收支方向','select',['income','expense']),f('amount','金额','number'),f('note','说明','text')];view.rows=normalizeBudgetSwings(data.budgetSwings).map(x=>row(x.id,x.date,x.note||'预算调整',`${x.direction==='income'?'收入':'支出'} ${x.amount} 元`,{direction:x.direction,amount:x.amount,note:x.note},(data.budgetSwings??[]).find((raw:any)=>raw.id===x.id)??x));}
  if(kind==='wish'||kind==='trip') {
    const [bills,calendar,tripSettings]=await Promise.all([kv.get<any>('bill-details'),kv.get<any>('calendar-tags'),kv.get<any>('trip-tags')]);
    const original=Array.isArray(data.wishes)?data.wishes:[];
    const enriched=resolveWishBillSpending(original,detectAllTrips(calendar?.tagMap??{},tripSettings?.tripSplits??{}),tripSettings?.tripTags??{},bills?.expenseItems??{},today());
    view.fields=[f('name','名称','text',undefined,true),f('targetAmount','计划金额','number'),f('savedAmount','已存金额','number'),f('deadline','目标日期','date'),f('isActive','启用','select',['是','否'])];
    if(kind==='trip')view.fields.push(f('plannedTravelDays','计划天数','number'),f('travelTicketAmount','交通预算','number'),f('travelLodgingDailyAmount','每晚住宿预算','number'),{...f('travelLifeCorrectionAmount','生活费修正','number'),min:-1e12});
    view.rows=original.filter((x:any)=>kind!=='trip'||x.linkedTripStartDate||x.linkedTripStartDates?.length).map((x:any)=>{
      const actual=enriched.find(y=>y.id===x.id)?.billSpending;
      return row(x.id,date,x.name,`计划 ${x.targetAmount} 元 · 已存 ${x.savedAmount} 元 · 一木实际 ${actual?.amount??0} 元`,{name:x.name,targetAmount:x.targetAmount,savedAmount:x.savedAmount,deadline:x.deadline??'',isActive:x.isActive?'是':'否',...(kind==='trip'?{plannedTravelDays:x.plannedTravelDays??0,travelTicketAmount:x.travelTicketAmount??0,travelLodgingDailyAmount:x.travelLodgingDailyAmount??0,travelLifeCorrectionAmount:x.travelLifeCorrectionAmount??0}:{})},x);
    });
  }
  if(kind==='asset') {const state=obj(await kv.get('possessions'));view.fields=[f('name','名称','text',undefined,true),f('kind','类型','select',['durable','consumable']),f('status','状态','select',['active','retired']),f('category','分类','text'),f('unit','单位','text')];view.rows=(Array.isArray(state.items)?state.items:[]).map((x:any)=>row(x.id,date,x.name,`${x.kind==='durable'?'耐用品':'消耗品'} · ${x.status==='active'?'使用中':'已停用'}`,{name:x.name,kind:x.kind,status:x.status,category:x.category??'',unit:x.unit??''},x));}
  if(kind==='balance') {const state=obj(await kv.get('account-snapshot')),snap=obj(state.current??state);view.fields=[{...f('amount','余额','number'),min:-1e12}];view.rows=Object.entries(obj(snap.accounts)).map(([key,value])=>row(key,snap.date??date,accountNames[key]??key,String(value),{amount:value},value));}
  return view;
}
const accountNames:Record<string,string>={credit:'信用卡总待还',creditMonthly:'信用卡本月待还',savingsCard:'储蓄卡',incomeBank:'收入账户',livingBank:'生活账户',campusCard:'校园卡',consumptionBank:'消费账户',wishJar:'心愿罐',investCnyBank:'人民币理财账户',usdLivingBank:'美元生活账户',usdConsumptionBank:'美元消费账户',usdWishJar:'美元心愿罐',investUsdBank:'美元理财账户'};

export async function planNativeEdit(module: NativeModule, kind: string, date: string, operation: string, input: Record<string, any>, target?: string): Promise<NativeEdit> {
  if(!nativeKind(module,kind)||!['add','update','delete'].includes(operation))throw Error('操作无效');nativeDate(date);
  if((module==='well'&&kind==='summary')||(module==='bills'&&kind==='transaction')||(module==='clothes'&&['photo','recommend'].includes(kind)))throw Error('该分类仅供查看');
  const view=await nativeQuery(module,kind,date);
  const before=operation==='add'?null:view.rows.find(x=>x.id===target && (module!=='well'||kind==='cycle'||x.date===date))??null;
  if(operation!=='add'&&!before)throw Error('原记录不存在，请刷新');
  const allowed=new Set(view.fields.map(x=>x.key));if(module==='clothes'){allowed.add('photo');allowed.add('itemIds');}
  if(Object.keys(input).some(k=>!allowed.has(k)))throw Error('字段无效');
  if(operation!=='delete'&&!Object.keys(input).length)throw Error('请先填写要保存的内容');
  const fields={...input};for(const spec of view.fields){if(!(spec.key in fields))continue;const value=fields[spec.key];if(spec.type==='number'&&value!=='')fields[spec.key]=number(value,spec.min??0,spec.max??1e12);else if(spec.type==='select'){if(!spec.options?.includes(String(value)))throw Error('选项无效');fields[spec.key]=String(value);}else fields[spec.key]=text(value);}
  const mutationId=randomUUID(),edit:NativeEdit={source:'bonlife-native-v1',module,kind,date,operation,target:target??'',mutationId,before,after:null,command:{}};
  if(module==='well') await planWell(edit,fields);
  else if(module==='clothes') await planClothes(edit,fields);
  else await planBills(edit,fields);
  return edit;
}
async function planWell(e:NativeEdit,fields:Record<string,any>) {
  const {kind,date,operation,mutationId}=e;const deleting=operation==='delete';
  if(kind==='cycle') {
    if(operation!=='update')throw Error('请修改现有周期设置');
    const rawCycle=await kv.hget<any>(LIFE_SETTINGS_KEY,'cycle');const current=rawCycle??DEFAULT_CYCLE;
    if(e.before && revision(current)!==e.before.revision)throw Error('周期已变化，请刷新');
    const next=parseCycleSettings({...current,...fields,revision:current.revision});
    next.periodStarts=[...new Set([...(current.periodStarts??[]),current.lastPeriodStart,next.lastPeriodStart].filter(Boolean))].sort();next.revision=mutationId;
    e.command={type:'hash',key:LIFE_SETTINGS_KEY,field:'cycle',expected:rawCycle??null,value:next};
    e.after=row('cycle',date,'周期设置',`${next.cycleLength} 天 · 经期 ${next.periodLength} 天`,{lastPeriodStart:next.lastPeriodStart,cycleLength:next.cycleLength,periodLength:next.periodLength},next);return;
  }
  const key=entriesKey(Number(date.slice(0,4))),field=`${kind}:${date}`,current=await kv.hget<LifeEntry>(key,field),base=current??{text:'',revision:''};
  if(operation==='add'&&current && (current.text || Object.keys(obj(current.body)).length || Object.keys(obj(current[kind as keyof LifeEntry])).some(k=>k!=='revision' && (current[kind as keyof LifeEntry] as any)[k]!=null)))throw Error('当天已有记录，请修改');
  if(e.before && revision(current??null)!==e.before.revision)throw Error('记录已更新，请重新读取');
  if(kind==='body') {
    if(!deleting&&!Object.values(fields).some(x=>x!==''))throw Error('请填写身体指标');
    const body=deleting?{}:{...base.body};for(const [metric,value]of Object.entries(fields)){if(!Object.hasOwn(BODY_FIELDS,metric))throw Error('指标无效');if(value===''){delete body[metric as BodyMetric];continue;}body[metric as BodyMetric]=Number(value);}
    const parsed=parseLifeEdit({kind,date,text:deleting?'':base.text,revision:base.revision,mutationId,body});
    const next={...base,body:parsed.body,text:parsed.text,revision:mutationId};e.command={type:'hash',key,field,expected:current??null,value:next};
    e.after=deleting?null:row(field,date,'身体指标',Object.entries(body).map(([k,v])=>`${BODY_FIELDS[k as BodyMetric].label} ${v} ${BODY_FIELDS[k as BodyMetric].unit}`).join(' · '),body,next);return;
  }
  let raw:any;
  if(kind==='makeup') {
    const old=base.makeup??{face:null,eyes:null,revision:''};const flag=(v:unknown)=>v==='化妆'?true:v==='未化妆'?false:null;
    raw=parseWellEdit({date,mutationId,entries:{},makeup:{...old,face:deleting?null:'face'in fields?flag(fields.face):old.face,eyes:deleting?null:'eyes'in fields?flag(fields.eyes):old.eyes}});
    e.after=deleting?null:row(field,date,'化妆',makeupSummary(raw.makeup).join(' · '),{face:raw.makeup.face===null?'未记录':raw.makeup.face?'化妆':'未化妆',eyes:raw.makeup.eyes===null?'未记录':raw.makeup.eyes?'化妆':'未化妆'},raw.makeup);
  } else {
    const entry={...base,text:deleting?'':String(fields.text??base.text)};
    if(kind!=='mood'){const detail=deleting?{}:{...obj(base[kind as keyof LifeEntry])};for(const [k,v]of Object.entries(fields))if(k.startsWith('detail.'))detail[k.slice(7)]=v;entry[kind as keyof LifeEntry]=detail as never;}
    raw=parseWellEdit({date,mutationId,entries:{[kind]:entry}});
    e.after=deleting?null:row(field,date,e.before?.title??viewTitle(kind),entry.text,{text:entry.text,...Object.fromEntries(Object.entries(obj(entry[kind as keyof LifeEntry])).filter(([,v])=>typeof v==='string').map(([k,v])=>['detail.'+k,v]))},entry);
  }
  e.command={type:'well',edit:raw};
}
const viewTitle=(kind:string)=>({mood:'心情',eyes:'眼睛',discomfort:'身体症状',skin:'皮肤护理'}[kind]??kind);
async function planClothes(e:NativeEdit,fields:Record<string,any>) {
  const {date,kind,operation,mutationId}=e;
  if(kind==='item') {
    const old=e.before?await kv.hget<ClothesItem>(ITEMS_KEY,e.target):null;
    if(e.before && revision(old?normalizeItem(old):null)!==e.before.revision)throw Error('衣物已变化，请刷新');
    if(operation==='delete'){e.command={type:'clothes',body:{action:'delete-item',id:e.target,revision:old?.revision,mutationId}};return;}
    const defaults={id:randomUUID(),revision:'',photoId:'',thickness:2,active:false,windproof:false,waterproof:false,status:'可穿'};
    const next={...defaults,...old,...Object.fromEntries(Object.entries(fields).filter(([k])=>!['photo','active','windproof','waterproof','thickness'].includes(k))),thickness:Number(fields.thickness??old?.thickness??2),active:fields.active===undefined?old?.active??false:fields.active==='是',windproof:fields.windproof===undefined?old?.windproof??false:fields.windproof==='是',waterproof:fields.waterproof===undefined?old?.waterproof??false:fields.waterproof==='是'};
    if(fields.photo){photoInput(fields.photo);next.photoId=mutationId;}if(!next.photoId)throw Error('请选择单品照片');
    const item=itemInput(next);e.target=item.id;e.command={type:'clothes',body:{action:'save-item',item,mutationId,...(fields.photo?{photo:fields.photo}:{})}};
    e.after={...row(item.id,date,item.name,`${item.category} · ${item.color} · ${item.status}`,{...e.before?.values,...Object.fromEntries(Object.entries(fields).filter(([k])=>k!=='photo'))},item),photoId:item.photoId};return;
  }
  const previous=e.before?await kv.hget<WearRecord>(WEAR_KEY,e.target):null;
  if(e.before && revision(previous)!==e.before.revision)throw Error('穿搭已变化，请刷新');
  if(operation==='delete') {
    if(!previous)throw Error('原穿搭已不存在');
    e.command={type:'wear-delete',key:WEAR_KEY,field:e.target,expected:previous,value:null};return;
  }
  const {original}=await wardrobe(date);
  const ids=fields.itemIds??previous?.items.map(x=>x.id)??[];
  if(!Array.isArray(ids)||!ids.length||ids.length>24||new Set(ids).size!==ids.length)throw Error('请选择穿搭单品');
  const selected=ids.map(id=>original.find(i=>i.id===id));if(selected.some(i=>!i||!wearable(i)))throw Error('衣物已不可用，请重新选择');
  const savedContext=await kv.hget<any>(CONTEXTS_KEY,date);
  const context=contextInput({...emptyContext(date,'Asia/Shanghai'),...savedContext,date,purpose:fields.purpose??previous?.purpose??'休闲',scene:fields.scene??previous?.context.scene??savedContext?.scene??null,active:fields.active===undefined?previous?.context.active??savedContext?.active??null:fields.active==='是'});
  const styled=(fields.kind??e.before?.values.kind??(date>today()?'搭配方案':'实际穿着'))==='搭配方案';
  const recordId=previous?e.target:randomUUID();e.target=recordId;
  const feeling=(key:'indoor'|'outdoor')=>fields[key]===undefined?previous?.[key]??null:fields[key]==='未记录'?null:fields[key];
  if(styled&&(['indoor','outdoor'].some(k=>fields[k]!==undefined&&fields[k]!=='未记录')||fields.indoorCoat!==undefined))throw Error('搭配方案不能记录实际体感');
  const indoorCoat=fields.indoorCoat===undefined?previous?.indoorCoat:fields.indoorCoat==='是';
  const body={action:'confirm',mutationId,recordId,revision:previous?.revision??'',context,kind:styled?'styled':'worn',purpose:context.purpose,time:fields.time??previous?.time??'08:00',notes:fields.notes??previous?.notes??'',indoor:feeling('indoor'),outdoor:feeling('outdoor'),...(indoorCoat===undefined?{}:{indoorCoat}),weather:null,items:selected.map(i=>{
    const retained=previous?.items.find(p=>p.id===i!.id)?.indoor;
    const indoor=fields.indoorCoat!==undefined&&i!.category==='外套'?indoorCoat:retained;
    return {id:i!.id,revision:i!.revision,...(indoor===undefined?{}:{indoor})};
  })};
  if(!styled&&date>today())throw Error('未来日期请保存为搭配方案');
  e.command={type:'clothes',body};e.after={...row(recordId,date,styled?'搭配方案':'实际穿着',selected.map(i=>i!.nickname||i!.name).join('、'),{purpose:context.purpose,kind:styled?'搭配方案':'实际穿着',time:body.time,notes:body.notes,indoor:styled?'未记录':body.indoor??'未记录',outdoor:styled?'未记录':body.outdoor??'未记录',...(indoorCoat===undefined?{}:{indoorCoat:indoorCoat?'是':'否'})},body),itemIds:ids};
}
async function planBills(e:NativeEdit,fields:Record<string,any>) {
  const {kind,operation,date}=e,removing=operation==='delete';
  if(kind==='balance') {
    if(operation!=='update'||!Object.hasOwn(accountNames,e.target))throw Error('请选择现有账户修改余额');
    const state=obj(await kv.get('account-snapshot')),snap=obj(state.current??state),value=number(fields.amount,-1e12,1e12);
    if(revision(snap.accounts[e.target])!==e.before?.revision)throw Error('余额已变化，请刷新');
    const next=withUpdatedAccounts(snap as any,{[e.target]:value},new Date(),today());
    e.command={type:'kv',key:'account-snapshot',expected:state,value:state.current?{...state,current:next}:next};e.after=row(e.target,date,accountNames[e.target],String(value),{amount:value},value);return;
  }
  const key=kind==='asset'?'possessions':'app-config',stored=await kv.get<any>(key),state=obj(stored),container=kind==='asset'?state:obj(state.config),prop=kind==='asset'?'items':kind==='budget'?'budgetSwings':'wishes';
  const list=Array.isArray(container[prop])?container[prop]:[],target=e.before?list.find((x:any)=>x.id===e.target):null;
  if(e.before && revision(target)!==e.before.revision)throw Error('记录已变化，请刷新');
  if(e.before&&!target)throw Error('记录已经变化，请刷新');
  let next:any=null;const id=target?.id??randomUUID();
  if(!removing){
    if(kind==='asset'){next={id,createdAt:new Date().toISOString(),txns:[],...target,...fields,...(fields.status==='retired'?{retiredAt:target?.retiredAt??date}:fields.status==='active'?{retiredAt:undefined}:{})};if(!text(next.name,100)||!['durable','consumable'].includes(next.kind)||!['active','retired'].includes(next.status))throw Error('请填写物品名称、类型和状态');}
    else if(kind==='budget'){next={id,date,direction:'expense',amount:0,note:'',...target,...fields};const normalized=normalizeBudgetSwings([next]);if(normalized.length!==1)throw Error('预算调整无效');next=normalized[0];}
    else {next={id,targetAmount:0,savedAmount:0,isActive:true,...target,...fields};next.name=text(next.name,100);if(!next.name)throw Error('请填写名称');next.targetAmount=number(next.targetAmount);next.savedAmount=number(next.savedAmount);next.isActive=typeof next.isActive==='boolean'?next.isActive:next.isActive==='是';if(next.deadline==='')next.deadline=null;else if(next.deadline)nativeDate(next.deadline);if(kind==='trip'&&!target)next.linkedTripStartDate=date;}
  }
  const values=list.filter((x:any)=>x.id!==id);if(next)values.push(next);const updated={...container,[prop]:values,...(kind==='asset'&&removing?{ignoredBillItemIds:[...new Set([...(container.ignoredBillItemIds??[]),...(target?.txns??[]).map((t:any)=>t.billItemId).filter(Boolean)])]}:{})};
  e.target=id;e.command={type:'kv',key,expected:stored??null,value:kind==='asset'?updated:{...state,config:updated}};
  e.after=next?row(id,date,next.name??next.note??'预算调整',kind==='asset'?(next.kind==='durable'?'耐用品':'消耗品'):kind==='budget'?`${next.amount} 元`:`目标 ${next.targetAmount} 元`,{...fields,...(next.name?{name:next.name}:{}),...(kind==='wish'||kind==='trip'?{targetAmount:next.targetAmount,savedAmount:next.savedAmount,isActive:next.isActive?'是':'否',deadline:next.deadline??''}:{})},next):null;
}

export async function writeNativeEdit(e:NativeEdit):Promise<'done'|'conflict'|'pending'> {
  const c=e.command;
  if(c.type==='clothes') {const out=await mutateClothes(c.body, {requireCurrentItems:true});if(out.status===409)return 'conflict';if(out.status!==200)throw Error(out.body.error??'保存失败');return 'done';}
  if(c.type==='well') {
    const payload=JSON.stringify(c.edit),sig=hash(c.edit);
    const out=await kv.eval<any,any>(SAVE_WELL,[entriesKey(Number(e.date.slice(0,4))),LIFE_SYMPTOM_ENTRIES_KEY,`bonlife:well-mutation:v1:${e.mutationId}`],[e.date,e.mutationId,payload,sig]);return Number(out[0])===1?'done':Number(out[0])===0?'conflict':'pending';
  }
  const args=[JSON.stringify(c.expected??null),JSON.stringify(c.value??null),hash(c),c.type==='kv'?'':c.field,c.value===null?'delete':'save'];
  const write=()=>kv.eval(NATIVE_CAS,[c.key,`bonlife:native-mutation:v1:${e.mutationId}`],args);
  const code=c.key==='app-config'?await (await import('./_bonCal/repository.js')).withCalendarWriteLock(write):await write();
  return Number(code)===1?'done':Number(code)===0?'conflict':'pending';
}
export async function verifyNativeEdit(e:NativeEdit):Promise<boolean> {
  const c=e.command;
  if(c.type==='clothes') {const result=await kv.get<any>(receiptKey(e.mutationId));return !!result&&result.signature===signature(c.body);}
  if(c.type==='well')return await kv.get(`bonlife:well-mutation:v1:${e.mutationId}`)===hash(c.edit);
  return await kv.get(`bonlife:native-mutation:v1:${e.mutationId}`)===hash(c);
}
