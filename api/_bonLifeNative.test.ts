import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient,type Client } from '@libsql/client';
import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import { initializeTursoSchema } from './_tursoSchema.js';
const mocks=vi.hoisted(()=>({create:vi.fn(),locations:vi.fn(),calendar:vi.fn(),weather:vi.fn()}));
vi.mock('./_calendarWeather.js',async original=>({...await original<any>(),readCalendarLocations:(...args:any[])=>mocks.locations(...args)}));
vi.mock('./_bonClothes.js',async original=>({...await original<any>(),readClothesCalendar:(...args:any[])=>mocks.calendar(...args),readWeather:(...args:any[])=>mocks.weather(...args)}));
vi.mock('@libsql/client/web',()=>({createClient:(...args:unknown[])=>mocks.create(...args)}));
vi.mock('@vercel/kv',()=>({kv:{}}));
let client:Client,dir:string;
beforeEach(async()=>{vi.resetModules();mocks.locations.mockResolvedValue({});mocks.calendar.mockResolvedValue({events:[]});mocks.weather.mockResolvedValue({weather:null,stale:false});dir=mkdtempSync(join(tmpdir(),'bonlife-native-'));client=createClient({url:'file:'+join(dir,'test.db')});await initializeTursoSchema(client);await client.execute("INSERT INTO storage_meta VALUES ('verified_migration','fixture')");mocks.create.mockReturnValue(client);vi.stubEnv('STORAGE_BACKEND','turso');vi.stubEnv('TURSO_DATABASE_URL','libsql://synthetic.example');vi.stubEnv('TURSO_AUTH_TOKEN','synthetic-token');vi.stubEnv('TURSO_MIGRATION_ID','fixture');vi.stubEnv('STORAGE_MAINTENANCE','');vi.stubEnv('VERCEL','1');});
afterEach(()=>{client.close();rmSync(dir,{recursive:true,force:true});vi.unstubAllEnvs();});
async function scoped<T>(fn:(api:any,kv:any)=>Promise<T>,account='a'.repeat(32)){const {runAccountRequest,authorizeAccountScope}=await import('./_accountScope.js');const {kv}=await import('./_accountKv.js');const api=await import('./_bonLifeNative.js');return runAccountRequest(()=>{authorizeAccountScope(account);return fn(api,kv);});}
it('身体指标合并原字段、并发冲突、重复提交仅一次，其他账号不可见',async()=>{await scoped(async(a,k)=>{await k.hset('bonlife:entries:v1:2026',{'body:2026-12-28':{text:'原备注',revision:'old',body:{weight:50,waist:60}}});const v=await a.nativeQuery('well','body','2026-12-28');expect(v.rows[0].values.waist).toBe(60);const e=await a.planNativeEdit('well','body','2026-12-28','update',{weight:'51'},v.rows[0].id);expect(await a.writeNativeEdit(e)).toBe('done');expect(await a.writeNativeEdit(e)).toBe('done');expect(await a.verifyNativeEdit(e)).toBe(true);const stored=await k.hget('bonlife:entries:v1:2026','body:2026-12-28');expect(stored.body).toMatchObject({weight:51,waist:60});expect(stored.text).toBe('原备注');const f=await a.planNativeEdit('well','body','2026-12-28','update',{weight:'52'},v.rows[0].id);await k.hset('bonlife:entries:v1:2026',{'body:2026-12-28':{...stored,text:'网页更新'}});expect(await a.writeNativeEdit(f)).toBe('conflict');});await scoped(async(a)=>expect((await a.nativeQuery('well','body','2026-12-28')).rows).toEqual([]),'b'.repeat(32));});
it('眼睛和心情沿用原保存事务，保留结构化症状；删除清除原记录内容',async()=>{await scoped(async(a,k)=>{const e=await a.planNativeEdit('well','eyes','2026-12-28','add',{text:'眼睛好转','detail.leftEye':'轻微干涩'});expect(await a.writeNativeEdit(e)).toBe('done');expect(await a.verifyNativeEdit(e)).toBe(true);const v=await a.nativeQuery('well','eyes','2026-12-28');expect(v.rows[0].summary).toContain('眼睛好转');const del=await a.planNativeEdit('well','eyes','2026-12-28','delete',{},v.rows[0].id);expect(await a.writeNativeEdit(del)).toBe('done');expect((await a.nativeQuery('well','eyes','2026-12-28')).rows).toHaveLength(0);});});
it('账户盘账使用 current 且保留历史，更新账单导入游标',async()=>{await scoped(async(a,k)=>{await k.set('account-snapshot',{current:{date:'2026-12-01',accounts:{livingBank:100,credit:500},accountBalanceSync:{}},history:[{date:'2026-11-01'}]});const view=await a.nativeQuery('bills','balance','2026-12-28');expect(view.rows).toHaveLength(2);const e=await a.planNativeEdit('bills','balance','2026-12-28','update',{amount:150},'livingBank');expect(await a.writeNativeEdit(e)).toBe('done');const x=await k.get('account-snapshot');expect(x.history).toEqual([{date:'2026-11-01'}]);expect(x.current.accounts).toEqual({livingBank:150,credit:500});expect(x.current.accountBalanceSync.livingBank.throughDate).toMatch(/^20/);expect(x.accounts).toBeUndefined();});});
it('预算调整与心愿只写原 app-config，不改变日历配置，流水永远不可写',async()=>{await scoped(async(a,k)=>{await k.set('app-config',{config:{sentinel:'keep',budgetSwings:[],wishes:[]}});const e=await a.planNativeEdit('bills','budget','2026-12-28','add',{amount:200,direction:'expense',note:'出行'});expect(await a.writeNativeEdit(e)).toBe('done');const v=await a.nativeQuery('bills','budget','2026-12-28');expect(v.rows).toHaveLength(1);expect((await k.get('app-config')).config.sentinel).toBe('keep');await expect(a.planNativeEdit('bills','transaction','2026-12-28','add',{})).rejects.toThrow('仅供查看');});});
it('资产更新保留一木交易历史，删除写回原 possessions',async()=>{await scoped(async(a,k)=>{const original={id:'coat',name:'大衣',kind:'durable',status:'active',createdAt:'2026-01-01',txns:[{id:'yimu-1',amount:100}]};await k.set('possessions',{items:[original],other:'keep'});const e=await a.planNativeEdit('bills','asset','2026-12-28','update',{name:'羊毛大衣'},'coat');expect(await a.writeNativeEdit(e)).toBe('done');expect((await k.get('possessions')).items[0].txns).toEqual(original.txns);expect((await k.get('possessions')).other).toBe('keep');});});
it('化妆与周期使用原条目和设置，不另存一份',async()=>{await scoped(async(a,k)=>{const e=await a.planNativeEdit('well','makeup','2026-12-28','add',{face:'化妆',eyes:'未化妆'});expect(await a.writeNativeEdit(e)).toBe('done');expect((await a.nativeQuery('well','makeup','2026-12-28')).rows[0].summary).toBeTruthy();const cycle=await a.planNativeEdit('well','cycle','2026-12-28','update',{cycleLength:30},'cycle');expect(await a.writeNativeEdit(cycle)).toBe('done');expect((await k.hget('bonlife:settings:v1','cycle')).cycleLength).toBe(30);});});
it('完整绑定链路：预览不写、本人确认一次、重试同号、取消与过期不保存',async()=>{
 const core=await import('./_bonLifeAgent.js'),{kv}=await import('./_storage.js'),{wxBindKey}=await import('./_bonfitBind.js');const app='3330000001',uin='1000000000000000101',subject=core.toolSubject(app,uin)!;
 await kv.set(wxBindKey(subject),{bindingId:'11111111-2222-4333-8444-555555555555',bonAccountId:'a'.repeat(32),status:'active',boundAt:'2026-12-01T00:00:00Z',tool:'bonlife',modules:['well','bills','clothes'],writeModules:['well','bills','clothes'],authVersion:1,accountLabel:'合成账号'});
 const params={module:'well',resource:'workspace',kind:'mood',action:'add',change:{date:'2026-12-28',fields:{text:'心情很好'}}};
 const p=await core.bonlifePreviewAction(subject,uin,app,params);expect(p.status).toBe(200);const data=(p.body as any).data;expect(data.before).toBe(null);
 expect((await scoped(a=>a.nativeQuery('well','mood','2026-12-28'))).rows).toHaveLength(0);
 const result=await core.bonlifeCommit(subject,{id:data.id});expect(result.body).toMatchObject({data:{state:'completed',resource:'workspace',result:{readbackVerified:true}}});
 expect((await core.bonlifeCommit(subject,{id:data.id})).body).toMatchObject({data:{state:'completed'}});
 expect((await scoped(a=>a.nativeQuery('well','mood','2026-12-28'))).rows).toHaveLength(1);
 expect((await core.bonlifeResult(subject,{id:data.id})).body).toMatchObject({data:{result:{readbackVerified:true}}});
 expect((await core.bonlifeStatus(subject,uin)).body).toMatchObject({data:{pendingOperationId:data.id}});
 expect((await core.bonlifeAckResult(subject,{id:data.id})).body).toMatchObject({data:{state:'acked'}});
 expect(JSON.stringify((await core.bonlifeStatus(subject,uin)).body)).not.toContain('pendingOperationId');
 const p2=await core.bonlifePreviewAction(subject,uin,app,{...params,action:'update',target:'mood:2026-12-28',change:{date:'2026-12-28',fields:{text:'取消样本'}}});const id=(p2.body as any).data.id;expect((await core.bonlifeCancel(subject,{id})).status).toBe(200);await core.bonlifeCommit(subject,{id});expect((await scoped(a=>a.nativeQuery('well','mood','2026-12-28'))).rows[0].summary).toBe('心情很好');
});
it('单品照片写原库，未来穿搭仅记方案，预览后衣物变化冲突且零新增',async()=>{await scoped(async(a,k)=>{
 const e=await a.planNativeEdit('clothes','item','2026-12-28','add',{name:'黑鞋',category:'鞋',color:'黑',status:'可穿',thickness:'2',photo:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII='});expect(await a.writeNativeEdit(e)).toBe('done');expect(await a.verifyNativeEdit(e)).toBe(true);
 const items=await a.nativeQuery('clothes','item','2026-12-28');expect(items.rows).toHaveLength(1);const itemId=items.rows[0].id;
 const outfit=await a.planNativeEdit('clothes','outfit','2027-01-10','add',{itemIds:[itemId],kind:'搭配方案',purpose:'休闲',time:'09:00',notes:'未来方案'});expect(await a.writeNativeEdit(outfit)).toBe('done');expect(await a.verifyNativeEdit(outfit)).toBe(true);const records=await a.nativeQuery('clothes','outfit','2027-01-10');expect(records.rows[0].values.kind).toBe('搭配方案');
 const next=await a.planNativeEdit('clothes','outfit','2027-01-10','update',{notes:'新方案'},records.rows[0].id);const {ITEMS_KEY,WEAR_KEY}=await import('./_bonClothes.js');const item=await k.hget(ITEMS_KEY,itemId);await k.hset(ITEMS_KEY,{[itemId]:{...item,status:'收起',revision:'changed-web-123456789'}});expect(await a.writeNativeEdit(next)).toBe('conflict');expect(Object.keys(await k.hgetall(WEAR_KEY))).toHaveLength(1);
 });});

it('按日健康目标必须与日期一致；网页预算的字段顺序不影响编辑',async()=>{await scoped(async(a,k)=>{await k.hset('bonlife:entries:v1:2026',{'body:2026-12-27':{text:'',revision:'same',body:{weight:50}},'body:2026-12-28':{text:'',revision:'same',body:{weight:50}}});await expect(a.planNativeEdit('well','body','2026-12-28','update',{weight:51},'body:2026-12-27')).rejects.toThrow('原记录不存在');await k.set('app-config',{config:{budgetSwings:[{amount:100,note:'原预算',direction:'expense',id:'web-budget',date:'2026-12-28'}]}});const edit=await a.planNativeEdit('bills','budget','2026-12-28','update',{amount:120},'web-budget');expect(await a.writeNativeEdit(edit)).toBe('done');});});

it('穿搭原衣柜单品与冷热体感：预览不写，确认后原记录保留备注和室内脱外套状态',async()=>{await scoped(async(a,k)=>{
 const {ITEMS_KEY,WEAR_KEY}=await import('./_bonClothes.js');
 const specs=[['11111111-1111-4111-8111-111111111111','迪卡侬羽绒服','外套'],['22222222-2222-4222-8222-222222222222','MUJI裤子','下装']];
 for(const [id,name,category]of specs)await k.hset(ITEMS_KEY,{[id]:{id,name,category,color:'黑',status:'可穿',thickness:2,active:false,windproof:false,waterproof:false,photoId:id,revision:'33333333-3333-4333-8333-333333333333'}});
 const notes='今天穿了迪卡侬羽绒服和MUJI裤子，室内脱了羽绒服还是有点热，室外骑车有点冷';
 const edit=await a.planNativeEdit('clothes','outfit','2026-12-28','add',{itemIds:specs.map(x=>x[0]),kind:'实际穿着',purpose:'休闲',notes,indoor:'偏热',outdoor:'偏冷',indoorCoat:'否'});
 expect(edit.after.values).toMatchObject({notes,indoor:'偏热',outdoor:'偏冷',indoorCoat:'否'});
 expect(await k.hgetall(WEAR_KEY)).toBe(null);
 expect(edit.command.body.items[0].indoor).toBe(false);
 expect(await a.writeNativeEdit(edit)).toBe('done');expect(await a.verifyNativeEdit(edit)).toBe(true);
 expect(await a.writeNativeEdit(edit)).toBe('done');
 const original=await k.hget(WEAR_KEY,edit.target);expect(original).toMatchObject({notes,indoor:'偏热',outdoor:'偏冷',indoorCoat:false});expect(original.items[0].indoor).toBe(false);
 expect(Object.keys(await k.hgetall(WEAR_KEY))).toHaveLength(1);
 const query=await a.nativeQuery('clothes','outfit','2026-12-28');expect(query.rows[0].values).toMatchObject({notes,indoor:'偏热',outdoor:'偏冷',indoorCoat:'否'});
 const update=await a.planNativeEdit('clothes','outfit','2026-12-28','update',{notes:'补充备注'},edit.target);expect(update.command.body).toMatchObject({indoor:'偏热',outdoor:'偏冷',indoorCoat:false});expect(update.command.body.items[0].indoor).toBe(false);
 await expect(a.planNativeEdit('clothes','outfit','2026-12-28','add',{itemIds:specs.map(x=>x[0]),kind:'实际穿着',indoor:'有点热'})).rejects.toThrow('选项无效');
 });});

it('资产查询附带原月度持仓盈利，只读、不另建账本且不读取未来月份',async()=>{await scoped(async(a,k)=>{
 const holdings={us:[{id:'fund',name:'合成基金',symbol:'',status:'active',marketValueCny:1000,holdingProfitCny:80,historicalProfitCny:20}]};
 await k.set('monthly-records',{records:[{yearMonth:'2026-12',investPositionItems:holdings},{yearMonth:'2027-01',investPositionItems:{}}]});
 const before=await k.get('monthly-records');
 const v=await a.nativeQuery('bills','asset','2026-12-28');
 expect(v.portfolio.rows[0].title).toBe('美股');expect(v.portfolio.asOf).toContain('2026-12');
 expect(await k.get('monthly-records')).toEqual(before);
 });});

it('持仓专读不载入上千条物品；原资产查询仍保留物品，空持仓不写数据',async()=>{await scoped(async(a,k)=>{
 const items=Array.from({length:1287},(_,i)=>({id:'item-'+i,name:'合成物品'+i,kind:'durable',status:'active'}));
 await k.set('possessions',{items});
 await k.set('monthly-records',{records:[{yearMonth:'2026-12',investPositionItems:{us:[{id:'fund',name:'合成基金',symbol:'',status:'active',profitInputMode:'historical',marketValueCny:1000,holdingProfitCny:80,historicalProfitCny:20}]}}]});
 const before=await k.get('monthly-records');
 const v=await a.nativeQuery('bills','asset','2026-12-28',{metric:'portfolio'});
 expect(v.rows).toEqual([]);expect(v.fields).toEqual([]);expect(v.portfolio.rows).toHaveLength(1);
 expect(v.portfolio.rows[0]).toMatchObject({id:'us',title:'美股',marketValue:'1000.00',profit:'100.00'});
 expect((await a.nativeQuery('bills','asset','2026-12-28')).rows).toHaveLength(1287);
 expect(await k.get('monthly-records')).toEqual(before);expect(await k.get('possessions')).toEqual({items});
 await k.set('monthly-records',{records:[]});
 const empty=await a.nativeQuery('bills','asset','2026-12-28',{metric:'portfolio'});
 expect(empty.rows).toEqual([]);expect(empty.portfolio.rows).toEqual([]);expect(empty.portfolio.hint).toContain('还没有');
 });});

it('今日推荐默认休闲出门，手选室内或运动可覆盖',async()=>{await scoped(async(a)=>{
 const date='2026-12-28';
 mocks.calendar.mockResolvedValue({events:[{title:'上课'},{title:'健身房'}]});
 const read=async(params={})=>(await a.nativeQuery('clothes','recommend',date,params)).context;
 expect(await read()).toMatchObject({scene:'有室外',purpose:'休闲',active:false});
 expect(await read({scene:'基本室内',purpose:'运动'})).toMatchObject({scene:'基本室内',purpose:'运动',active:true});
});});

it('衣柜、搭配和替换只用当天城市与未设地址衣物，切换城市立即生效且不改原库',async()=>{await scoped(async(a,k)=>{
 const {ITEMS_KEY}=await import('./_bonClothes.js');
 const gz={name:'广州',latitude:23.12,longitude:113.26,source:'calendar'},bj={name:'北京',latitude:39.9,longitude:116.4,source:'calendar'};
 const base={revision:'rev',color:'白',status:'可穿',thickness:1,active:false,windproof:false,waterproof:false,photoId:'photo'};
 const items=[{...base,id:'guangzhou-top-0001',name:'广州上衣',category:'上衣',storageCity:{...gz,name:'广州市 · 广东 · 中国'}},{...base,id:'beijing-top-00002',name:'北京上衣',category:'上衣',storageCity:bj},{...base,id:'unset-bottom-001',name:'未设地址下装',category:'下装'},{...base,id:'unset-shoes-0001',name:'未设地址鞋',category:'鞋'}];
 await k.hset(ITEMS_KEY,Object.fromEntries(items.map(i=>[i.id,i])));
 const day=(city:any)=>({'2026-12-28':{date:'2026-12-28',locations:[city],unresolved:[],scene:'基本室内',active:false}});
 mocks.locations.mockResolvedValue(day(gz));mocks.weather.mockResolvedValue({weather:{date:'2026-12-28',timezone:'Asia/Shanghai',temperature:24,apparent:24,min:22,max:26,apparentMin:22,precipitation:0,wind:0},stale:false});
 const local=await a.nativeQuery('clothes','item','2026-12-28');expect(local.rows.map((i:any)=>i.id)).toEqual([items[0].id,items[2].id,items[3].id]);expect(mocks.weather).not.toHaveBeenCalled();
 const candidates=await a.nativeQuery('clothes','outfit','2026-12-28');expect(candidates.items.map((i:any)=>i.id)).toEqual(local.rows.map((i:any)=>i.id));
 const rec=await a.nativeQuery('clothes','recommend','2026-12-28');expect(rec.rows.length).toBeGreaterThan(0);expect(rec.items.map((i:any)=>i.id)).toEqual(local.rows.map((i:any)=>i.id));expect(rec.items[0]).toMatchObject({name:items[0].name,subtype:'',revision:local.rows[0].revision});expect(rec.rows.flatMap((r:any)=>r.itemIds)).not.toContain(items[1].id);
 await expect(a.nativeQuery('clothes','recommend','2026-12-28',{itemIds:[items[1].id]})).rejects.toThrow('衣柜已变化');
 const replacement=await a.nativeQuery('clothes','recommend','2026-12-28',{itemIds:[items[0].id],replace:items[0].id,target:items[1].id});expect(replacement.rows).toEqual([]);
 mocks.locations.mockResolvedValue(day(bj));expect((await a.nativeQuery('clothes','item','2026-12-28')).rows.map((i:any)=>i.id)).toEqual([items[1].id,items[2].id,items[3].id]);
 expect(await k.hgetall(ITEMS_KEY)).toEqual(Object.fromEntries(items.map(i=>[i.id,i])));
 mocks.locations.mockResolvedValue({});const unknown=await a.nativeQuery('clothes','item','2026-12-28');expect(unknown.completeness).toBe('partial');expect(unknown.rows.map((i:any)=>i.id)).toEqual([items[2].id,items[3].id]);expect(unknown.hint).toContain('城市');
 });});

it('本地筛选保留历史穿搭引用，但标记为不能用于新增的历史衣物',async()=>{await scoped(async(a,k)=>{
 const {ITEMS_KEY,WEAR_KEY}=await import('./_bonClothes.js');const item={id:'history-coat-001',revision:'rev',name:'外地外套',category:'外套',color:'黄',status:'可穿',thickness:2,active:false,windproof:false,waterproof:false,photoId:'photo',storageCity:{name:'北京',latitude:39.9,longitude:116.4,source:'manual'}};
 await k.hset(ITEMS_KEY,{[item.id]:item});await k.hset(WEAR_KEY,{'wear-history-001':{id:'wear-history-001',revision:'rev',date:'2026-12-28',confirmedAt:'2026-12-28T00:00:00Z',context:{purpose:'休闲'},items:[item]}});
 mocks.locations.mockResolvedValue({'2026-12-28':{locations:[{name:'广州',latitude:23.12,longitude:113.26,source:'calendar'}],unresolved:[]}});
 expect((await a.nativeQuery('clothes','item','2026-12-28')).rows).toEqual([]);const v=await a.nativeQuery('clothes','outfit','2026-12-28');expect(v.rows[0].itemIds).toEqual([item.id]);expect(v.items[0]).toMatchObject({id:item.id,historicalOnly:true});
 });});

it('理财仅按原品类汇总，含历史收益和未分类，金额与总计一致且无单只名称',async()=>{await scoped(async(a,k)=>{
 const fund=(id:string,value:number,profit:number)=>({id,name:'不应展示的基金'+id,symbol:'',status:'active',marketValueCny:value,holdingProfitCny:profit,historicalProfitCny:0,profitInputMode:'historical'});
 await k.set('monthly-records',{records:[{yearMonth:'2026-12',investPositionItems:{us:[fund('a',100,10),fund('b',200,20)],gold:[fund('c',50,5)],account:[{...fund('d',0,0),status:'closed',historicalProfitCny:8}],aggregate:[{...fund('e',40,0),historicalProfitCny:4}]}}]});
 const v=await a.nativeQuery('bills','asset','2026-12-28',{metric:'portfolio'}),p=v.portfolio;expect(p.rows.map((r:any)=>r.title)).toEqual(['美股','黄金','未分类汇总','账户历史收益']);expect(p.rows[0]).toMatchObject({marketValue:'300.00',profit:'30.00'});expect(JSON.stringify(p)).not.toContain('不应展示');expect(p.rows.reduce((n:number,r:any)=>n+Number(r.marketValue),0)).toBe(Number(p.marketValue));expect(p.rows.reduce((n:number,r:any)=>n+Number(r.profit),0)).toBe(Number(p.profit));
 });});
