import { createClient, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeTursoSchema } from './_tursoSchema.js';

// TEA-14558 正式候选（军师终审阻点 3）隔离验证：未接回原网页真源的能力——
// 独立记录表（bonlife:records:v1:*）的查询、预览、提交、取消、回读在服务端统一关闭
// （FORBIDDEN），旧预览在提交/取消/回读处拦截且零写入（预览状态不变、独立表不变）；
// bills·transaction 查询保留只读接回（接回语义见 _bonLifeYimuReadonly/_bonLifeBillsSource），
// Orche/done 等既有能力不受影响（见 _bonLifeAgent 测试）。仅本地内存合成库，
// 不接真实调度、外部服务或生产，无真实外部写入。

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));

const APPUIN = '3330000001';
const WX_UIN = '1000000000000000101';
const DATE = '2027-01-04';
const ACCOUNT_ID = 'a1'.repeat(16);
const BINDING_ID = '11111111-2222-4333-8444-555555555555';
const OLD_PREVIEW_ID = '44444444-5555-4666-7777-888888888888';

// 以下查询未接入原始数据源。fit.project 与 bills.transaction 只读。
const CLOSED_TYPES: Array<[string, string]> = [
  ['log', 'record'],
  ['well', 'body'], ['well', 'symptom'], ['well', 'care'], ['well', 'cycle'],
  ['bills', 'budget'], ['bills', 'balance'], ['bills', 'asset'], ['bills', 'wish'], ['bills', 'trip'],
  ['clothes', 'item'], ['clothes', 'outfit'],
];

let client: Client;

describe('BonLife 五模块独立记录表服务端关闭（正式候选）', () => {
  beforeEach(async () => {
    vi.resetModules();
    client = createClient({ url: 'file::memory:' });
    await initializeTursoSchema(client);
    await client.execute("INSERT INTO storage_meta VALUES ('verified_migration','fixture')");
    mocks.create.mockReset();
    mocks.create.mockReturnValue(client);
    vi.stubEnv('STORAGE_BACKEND', 'turso');
    vi.stubEnv('STORAGE_MAINTENANCE', '');
    vi.stubEnv('TURSO_DATABASE_URL', 'libsql://synthetic.example');
    vi.stubEnv('TURSO_AUTH_TOKEN', 'synthetic-token');
    vi.stubEnv('TURSO_MIGRATION_ID', 'fixture');
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('SYNC_SECRET', 'synthetic-sync-secret');
    vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', '');
    vi.stubEnv('BONFIT_READONLY_SECRET', '');
    vi.stubEnv('BONFIT_READONLY_WX_UIN', '');
    vi.stubEnv('BONFIT_MINITOOL_SECRET', '');
    vi.stubEnv('BONFIT_LEGACY_TOOL_APPUIN', '');
  });

  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); client.close(); });

  async function seedBinding() {
    const { toolSubject } = await import('./_bonLifeAgent.js');
    const { wxBindKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const subject = toolSubject(APPUIN, WX_UIN)!;
    expect(subject).toBeTruthy();
    await storageKv.set(wxBindKey(subject), {
      bindingId: BINDING_ID, bonAccountId: ACCOUNT_ID, status: 'active',
      boundAt: '2027-01-01T00:00:00.000Z', revokedAt: null, tool: 'bonlife',
      modules: ['fit', 'well', 'bills', 'clothes', 'log'], writeModules: ['fit', 'well', 'bills', 'clothes', 'log'],
      authVersion: 1, accountLabel: '合成账号',
    });
    return subject;
  }

  it('复用当前账号项目库，不按运动日期筛选，不开放独立记录表写入', async () => {
    const subject = await seedBinding();
    const { bonlifeQuery, bonlifePreviewAction } = await import('./_bonLifeAgent.js');
    const { authorizeAccountScope, runAccountRequest } = await import('./_accountScope.js');
    const { kv } = await import('./_accountKv.js');
    const { LIFE_SETTINGS_KEY } = await import('./_bonLife.js');
    const seed = (account: string, name: string) => runAccountRequest(async () => {
      authorizeAccountScope(account);
      await kv.hset(LIFE_SETTINGS_KEY, { trainingProjects: { revision: 'r1', projects: [
        { key: name, name, notes: '不返回备注', rotation: false },
      ] } });
    });
    await seed('b2'.repeat(16), '其他账号项目');
    await seed(ACCOUNT_ID, '羽毛球');
    const params = { module: 'fit', resource: 'project', date: DATE, timezone: 'Asia/Shanghai' };
    const response = await bonlifeQuery(subject, params);
    expect(response.status).toBe(200);
    const rows = (response.body as {data: {records: {id: string; title: string; date: string}[]}}).data.records;
    expect(rows).toContainEqual({ id: expect.any(String), date: DATE, title: '羽毛球' });
    expect(JSON.stringify(response.body)).not.toMatch(/其他账号项目|不返回备注/);
    expect((await bonlifeQuery(subject, { ...params, date: '2027-02-02' })).body).toMatchObject({
      data: { completeness: 'complete', records: expect.arrayContaining([
        { id: rows.find(row => row.title === '羽毛球')!.id, date: '2027-02-02', title: '羽毛球' },
      ]) },
    });
    expect((await bonlifeQuery(subject, { ...params, date: '2027-02-31' })).status).toBe(400);
    expect((await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
      ...params, action: 'add', change: { date: DATE, title: '独立记录' },
    })).status).toBe(403);
  });

  async function trainingFixture() {
    const subject = await seedBinding();
    const { bonlifePreviewAction, bonlifeQuery, bonlifeCommit, bonlifeCancel, bonlifeResult } = await import('./_bonLifeAgent.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv } = await import('./_accountKv.js');
    const { LIFE_SETTINGS_KEY, entriesKey, LIFE_TRAINING_ENTRIES_KEY } = await import('./_bonLife.js');
    const { readTrainingDay } = await import('./_bonfitTraining.js');
    const scoped = <T>(work: () => T) => runAccountRequest(() => { authorizeAccountScope(ACCOUNT_ID); return work(); });
    const projects = ['羽毛球', '游泳', '跑步'].map(name => ({ key: name, name, notes: '', rotation: false }));
    await scoped(() => kv.hset(LIFE_SETTINGS_KEY, { trainingProjects: { revision: 'test', projects } }));
    const read = () => scoped(() => readTrainingDay(DATE));
    const seed = (value: unknown) => scoped(() => kv.hset(entriesKey(2027), { ['training:' + DATE]: value }));
    const index = () => scoped(() => kv.hget(LIFE_TRAINING_ENTRIES_KEY, 'training:' + DATE));
    const query = (resource = 'record') => bonlifeQuery(subject, { module: 'fit', resource, ...(resource === 'calendar' ? { start: DATE, end: DATE } : { date: DATE }), timezone: 'Asia/Shanghai' });
    const preview = (change: Record<string, string>, action = 'add', target?: string, resource = 'record') =>
      bonlifePreviewAction(subject, WX_UIN, APPUIN, { module: 'fit', resource, action, target, change: { date: DATE, ...change } });
    const commit = (id: string) => bonlifeCommit(subject, { id });
    const cancel = (id: string) => bonlifeCancel(subject, { id });
    const result = (id: string) => bonlifeResult(subject, { id });
    return { read, query, seed, preview, commit, cancel, result, index, subject };
  }
  const details = (response: { body: unknown }) => {
    expect(response.body).toMatchObject({ ok: true });
    return (response.body as { data: { id: string; records: { id: string }[] } }).data;
  };
  const done = { project: '羽毛球', state: '已完成' };
  it('运动新增只在确认后写网页原表和索引，重复确认不重写，可改可删', async () => {
    const f = await trainingFixture();
    const card = details(await f.preview(done));
    expect(await f.read()).toBeFalsy();
    expect(details(await f.commit(card.id))).toMatchObject({ state: 'completed', result: { readbackVerified: true, record: done } });
    const first = await f.read();
    expect(first?.training).toMatchObject({ projects: ['羽毛球'], completed: true });
    expect(await f.index()).toEqual(first);
    expect(details(await f.commit(card.id))).toMatchObject({ state: 'completed' });
    expect(await f.read()).toEqual(first);
    expect(details(await f.result(card.id))).toMatchObject({ result: { readbackVerified: true, readback: done } });
    expect(details(await f.query('calendar'))).toMatchObject({ records: [ { date: DATE, projects: ['羽毛球'], completed: true } ] });
    const row = details(await f.query()).records[0];
    const edit = details(await f.preview({ ...done, project: '跑步' }, 'update', row.id));
    expect(details(await f.commit(edit.id))).toMatchObject({ state: 'completed' });
    expect((await f.read())?.training?.projects).toEqual(['跑步']);
    expect((await f.preview({}, 'delete', row.id)).status).toBe(409);
    const deletion = details(await f.preview({}, 'delete', details(await f.query()).records[0].id));
    expect(details(await f.commit(deletion.id))).toMatchObject({ state: 'completed', result: { readback: null } });
    expect(details(await f.query()).records).toEqual([]);
  });
  it('运动计划保留时长、说明，日计划不冒充已完成，可单项确认完成', async () => {
    const f = await trainingFixture();
    const fields = { project: '游泳', minutes: '30', text: '自由泳' };
    const card = details(await f.preview(fields, 'add', undefined, 'plan'));
    expect(details(await f.commit(card.id))).toMatchObject({ state: 'completed' });
    expect(details(await f.query('plan'))).toMatchObject({ records: [fields] });
    expect((await f.read())?.training).toMatchObject({ plan: '游泳 · 30 分钟 · 自由泳', completed: false });
    expect((await f.preview(done)).status).toBe(409);
    const edit = details(await f.preview({ project: '游泳', state: '已完成' }, 'update', details(await f.query()).records[0].id));
    expect(details(await f.commit(edit.id))).toMatchObject({ state: 'completed' });
    expect((await f.read())?.training).toMatchObject({ plan: '游泳 · 30 分钟 · 自由泳', completed: true });
  });
  it('运动取消、非库项目、网页抢先保存和重复项目均不覆盖，其他项目和备注保留', async () => {
    const f = await trainingFixture();
    const id = details(await f.preview(done)).id;
    await f.cancel(id);
    expect(details(await f.commit(id))).toMatchObject({ state: 'cancelled' });
    expect(await f.read()).toBeFalsy();
    expect((await f.preview({ ...done, project: '不存在的项目' })).status).toBe(409);
    const stale = details(await f.preview(done));
    const web = { text: '网页备注', revision: 'web', training: { projects: ['跑步'], plan: '跑步 · 轻松', completed: true, effort: 'easy' } };
    await f.seed(web);
    expect(details(await f.commit(stale.id))).toMatchObject({ state: 'conflict' });
    expect(await f.read()).toEqual(web);
    const add = details(await f.preview(done));
    expect(details(await f.commit(add.id))).toMatchObject({ state: 'completed' });
    expect(await f.read()).toMatchObject({ text: '网页备注', training: { projects: ['跑步', '羽毛球'], plan: '跑步 · 轻松\n羽毛球' } });
    expect((await f.preview(done)).status).toBe(409);
  });
  it('运动预览后撤销写权不能提交，换号也不能提交', async () => {
    const f = await trainingFixture();
    const id = details(await f.preview(done)).id;
    const { wxBindKey } = await import('./_bonfitBind.js');
    const { kv } = await import('./_storage.js');
    const key = wxBindKey(f.subject);
    const saved = await kv.get<Record<string, unknown>>(key);
    await kv.set(key, { ...saved, writeModules: [] });
    expect((await f.commit(id)).status).toBe(403);
    await kv.set(key, { ...saved, bindingId: 'new-binding', bonAccountId: 'b2'.repeat(16) });
    expect((await f.commit(id)).status).toBe(403);
    expect(await f.read()).toBeFalsy();
  });

  it('同一天两份预览只有第一份能保存，旧独立卡不能重放', async () => {
    const f = await trainingFixture();
    const first = details(await f.preview(done));
    const other = details(await f.preview({ ...done, project: '游泳' }));
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { kv } = await import('./_storage.js');
    const original = await kv.get<Record<string, unknown>>(bonlifePreviewKey(first.id));
    await kv.set(bonlifePreviewKey(OLD_PREVIEW_ID), { ...original, previewId: OLD_PREVIEW_ID, changes: { resource: 'record' } });
    expect((await f.commit(OLD_PREVIEW_ID)).status).toBe(403);
    expect(details(await f.commit(first.id))).toMatchObject({ state: 'completed' });
    expect(details(await f.commit(other.id))).toMatchObject({ state: 'conflict' });
    expect((await f.read())?.training?.projects).toEqual(['羽毛球']);
  });
  it('休息日不生成虚假完成，不能覆盖已有运动', async () => {
    const f = await trainingFixture();
    const rest = details(await f.preview({ project: '休息日', state: '休息日' }));
    expect(details(await f.commit(rest.id))).toMatchObject({ state: 'completed' });
    expect((await f.read())?.training).toMatchObject({ effort: 'rest', completed: false, projects: [] });
    expect((await f.preview(done)).status).toBe(409);
  });

  it('关闭类别查询一律拒绝 FORBIDDEN；bills·transaction 查询保留只读接回', async () => {
    const subject = await seedBinding();
    const { bonlifeQuery } = await import('./_bonLifeAgent.js');
    for (const [module, resource] of CLOSED_TYPES) {
      const res = await bonlifeQuery(subject, { module, resource, timezone: 'Asia/Shanghai' });
      expect(res.status, `${module}·${resource}`).toBe(403);
      expect((res.body as { error?: { code?: string } }).error?.code, `${module}·${resource}`).toBe('FORBIDDEN');
    }
    // transaction 保留：空账号未导入 → partial 缺两来源（而非 FORBIDDEN）。
    const txn = await bonlifeQuery(subject, { module: 'bills', resource: 'transaction', timezone: 'Asia/Shanghai' });
    expect(txn.status).toBe(200);
    expect((txn.body as { data?: Record<string, unknown> }).data).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details', 'monthly-records'],
    });
  });

  it('关闭类别预览一律拒绝且不产生预览记录；transaction 预览保留一木只读文案', async () => {
    const subject = await seedBinding();
    const { bonlifePreviewAction } = await import('./_bonLifeAgent.js');
    const { kv: storageKv } = await import('./_storage.js');
    // 写入计数：关闭拒绝必须发生在预览记录生成之前（零写入）。
    const counts = { writes: 0 };
    for (const name of ['set', 'eval', 'del', 'incr'] as const) {
      const original = (storageKv as Record<string, (...args: unknown[]) => unknown>)[name];
      (storageKv as Record<string, unknown>)[name] = (...args: unknown[]) => {
        counts.writes += 1;
        return original(...args);
      };
    }
    const res = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
      module: 'log', resource: 'record', action: 'add', date: DATE, timezone: 'Asia/Shanghai',
      change: { date: DATE, title: '晨间记录', text: '六点起床后写记录' },
    });
    expect(res.status).toBe(403);
    expect((res.body as { error?: { code?: string } }).error?.code).toBe('FORBIDDEN');
    expect(counts.writes).toBe(0);
    // transaction 预览：保留一木只读拒绝（INVALID 文案，而非关闭码）。
    const txn = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
      module: 'bills', resource: 'transaction', action: 'add', date: DATE, timezone: 'Asia/Shanghai',
      change: { date: DATE, title: '午餐', direction: '支出', amount: '28.50', category: '餐饮' },
    });
    expect(txn.status).toBe(400);
    expect((txn.body as { error?: { code?: string } }).error?.code).toBe('INVALID');
    expect(((txn.body as { error?: { message?: string } }).error?.message ?? '')).toContain('一木导入');
  });

  it('旧待确认预览：提交/取消/回读全部关闭，零写入且预览状态不变', async () => {
    const subject = await seedBinding();
    const { bonlifeCommit, bonlifeCancel, bonlifeResult } = await import('./_bonLifeAgent.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const { readRecords } = await import('./_bonLifeRecords.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    // 直接植入一条旧 pending 预览（log·record）——模拟关闭前已生成的旧卡。
    const oldPreview = {
      previewId: OLD_PREVIEW_ID, kind: 'action', subject, appuin: APPUIN, wxUin: WX_UIN,
      bonAccountId: ACCOUNT_ID, bindingId: BINDING_ID, authVersion: 1,
      module: 'log', action: 'add', target: { projectId: OLD_PREVIEW_ID, projectName: '日记录' },
      changes: { resource: 'record', recordId: OLD_PREVIEW_ID, baseRevision: '',
        createdAt: '2027-01-03T00:00:00.000Z', date: DATE, fields: { title: '晨间记录', text: '六点起床后写记录' } },
      before: null, after: { id: OLD_PREVIEW_ID, date: DATE, title: '晨间记录', text: '六点起床后写记录' },
      external: { service: 'BonLife', operation: 'add', affects: ['log'] },
      connectionId: '', status: 'pending', createdAt: '2027-01-03T00:00:00.000Z', updatedAt: '2027-01-03T00:00:00.000Z',
      expiresAt: Date.parse('2027-01-04T00:00:00.000Z'), retainUntil: Date.parse('2027-01-11T00:00:00.000Z'),
    };
    await storageKv.set(bonlifePreviewKey(OLD_PREVIEW_ID), oldPreview);
    // 写入计数：业务写入（bonlife:records:v1:*）与预览状态写入分开核对。
    const counts = { business: 0, previewState: 0 };
    const isRecordKey = (value: unknown) => typeof value === 'string' && value.includes('bonlife:records:v1:');
    for (const name of ['set', 'eval', 'del', 'incr'] as const) {
      const original = (storageKv as Record<string, (...args: unknown[]) => unknown>)[name];
      (storageKv as Record<string, unknown>)[name] = (...args: unknown[]) => {
        const key = name === 'eval' ? (args[1] as string[] | undefined)?.[0] : args[0];
        if (isRecordKey(key)) counts.business += 1; else counts.previewState += 1;
        return original(...args);
      };
    }
    // 提交：claim 之前拦截——FORBIDDEN、业务与预览状态均零写入。
    const commit = await bonlifeCommit(subject, { id: OLD_PREVIEW_ID });
    expect(commit.status).toBe(403);
    expect((commit.body as { error?: { code?: string } }).error?.code).toBe('FORBIDDEN');
    expect(counts.business).toBe(0);
    expect(counts.previewState).toBe(0);
    // 预览状态不变（仍 pending，未被 claim）。
    expect((await storageKv.get<Record<string, unknown>>(bonlifePreviewKey(OLD_PREVIEW_ID)))?.status).toBe('pending');
    // 取消：同样拦截，零写入、状态不变。
    counts.business = 0; counts.previewState = 0;
    const cancel = await bonlifeCancel(subject, { id: OLD_PREVIEW_ID });
    expect(cancel.status).toBe(403);
    expect((cancel.body as { error?: { code?: string } }).error?.code).toBe('FORBIDDEN');
    expect(counts.business).toBe(0);
    expect(counts.previewState).toBe(0);
    expect((await storageKv.get<Record<string, unknown>>(bonlifePreviewKey(OLD_PREVIEW_ID)))?.status).toBe('pending');
    // 回读：关闭。
    const result = await bonlifeResult(subject, { id: OLD_PREVIEW_ID });
    expect(result.status).toBe(403);
    expect((result.body as { error?: { code?: string } }).error?.code).toBe('FORBIDDEN');
    // 独立表零写入。
    const rows = await runAccountRequest(() => {
      authorizeAccountScope(ACCOUNT_ID);
      return readRecords(ACCOUNT_ID, 'log', 'record');
    });
    expect(rows).toHaveLength(0);
    // eslint-disable-next-line no-console
    console.info('BONLIFE_CLOSURE_PACKET ' + JSON.stringify({
      closedTypes: CLOSED_TYPES.map(([module, resource]) => `${module}.${resource}`),
      transactionQueryRetained: true,
      oldPreview: { commit: 'FORBIDDEN', cancel: 'FORBIDDEN', result: 'FORBIDDEN',
        businessWrites: counts.business, previewStateWrites: counts.previewState, statusStill: 'pending' },
    }));
  });

  // 心情（well·mood）按 TEA-14557 fd932284 接入网页原数据：查询不再关闭；增改清空经 SAVE_WELL
  // 写 bonlife:entries:v1:${年} 哈希 mood:日期 字段（写一次回执＋逐版本核对），回读核实 text 与版本。
  // 仅本地内存合成库，无真实外部写入。
  it('心情接入网页原数据：查询非关闭、增改清空经 SAVE_WELL 只写一次、回读核实', async () => {
    const subject = await seedBinding();
    const { bonlifeQuery, bonlifePreviewAction, bonlifeCommit, bonlifeResult, bonlifeCancel } = await import('./_bonLifeAgent.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { entriesKey } = await import('./_bonLife.js');
    const date = '2027-01-04';
    const year = Number(date.slice(0, 4));
    const readMood = () => runAccountRequest(() => {
      authorizeAccountScope(ACCOUNT_ID);
      return accountKv.hget<{ text: string; revision: string }>(entriesKey(year), `mood:${date}`);
    });
    // 业务写入计数：心情写入只经 SAVE_WELL（accountKv.eval → rawKv.eval，首键为账号前缀后的
    // bonlife:entries:v1:${年}）；claim/finish/clear 等 eval 首键非此，不计入。预览仅写预览记录。
    const counts = { wellEval: 0 };
    const { kv: storageKv } = await import('./_storage.js');
    const originalEval = (storageKv as Record<string, (...args: unknown[]) => unknown>).eval;
    (storageKv as Record<string, unknown>).eval = (...args: unknown[]) => {
      const firstKey = Array.isArray(args[1]) ? String(args[1][0] ?? '') : '';
      if (firstKey.includes('bonlife:entries')) counts.wellEval += 1;
      return originalEval(...args);
    };
    try {
      // 查询：未关闭，空账号该日 0 条（completeness complete）。
      const q0 = await bonlifeQuery(subject, { module: 'well', resource: 'mood', date, timezone: 'Asia/Shanghai' });
      expect(q0.status).toBe(200);
      expect((q0.body as { data: { completeness: string; records: unknown[] } }).data).toMatchObject({
        completeness: 'complete', records: [],
      });
      expect(await readMood()).toBeNull();

      // 新增：预览零业务写入 → 确认只写一次 → 查询 1 条。
      const addPreview = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'add', date, timezone: 'Asia/Shanghai',
        change: { date, text: '平静' },
      });
      expect(addPreview.status).toBe(200);
      const addId = (addPreview.body as { data: { id: string } }).data.id;
      expect(counts.wellEval).toBe(0); // 预览零业务写入。
      const addCommit = await bonlifeCommit(subject, { id: addId });
      expect(addCommit.body).toMatchObject({ ok: true, data: { state: 'completed' } });
      expect(counts.wellEval).toBe(1); // 确认经 SAVE_WELL 写一次。
      const stored1 = await readMood();
      expect(stored1).toMatchObject({ text: '平静' });
      expect(stored1!.revision).toBeTruthy();
      const q1 = await bonlifeQuery(subject, { module: 'well', resource: 'mood', date, timezone: 'Asia/Shanghai' });
      expect((q1.body as { data: { records: Array<{ id: string; date: string; text: string }> } }).data.records)
        .toEqual([{ id: date, date, text: '平静' }]);
      // 重复确认：原子 claim 后非 pending，不再执行 SAVE_WELL（只写一次）。
      const evalsBefore = counts.wellEval;
      const addRepeat = await bonlifeCommit(subject, { id: addId });
      expect(addRepeat.body).toMatchObject({ ok: true });
      expect(counts.wellEval).toBe(evalsBefore);
      // 回读核实：text 与版本一致。
      const addResult = await bonlifeResult(subject, { id: addId });
      expect((addResult.body as { data: { result?: { readbackVerified?: boolean } } }).data.result)
        .toMatchObject({ readbackVerified: true });

      // 修改：预览取版本基线 → 确认写新值 → 查询更新。
      const updPreview = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'update', target: date, date, timezone: 'Asia/Shanghai',
        change: { date, text: '愉悦' },
      });
      expect(updPreview.status).toBe(200);
      const updId = (updPreview.body as { data: { id: string } }).data.id;
      expect((updPreview.body as { data: { before: { text: string } | null } }).data.before).toMatchObject({ text: '平静' });
      const updCommit = await bonlifeCommit(subject, { id: updId });
      expect(updCommit.body).toMatchObject({ ok: true, data: { state: 'completed' } });
      expect(await readMood()).toMatchObject({ text: '愉悦' });

      // 清空（delete）：经 SAVE_WELL 置空 text、保留字段与新版本；昨日/他日不受影响。
      const delPreview = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'delete', target: date, date, timezone: 'Asia/Shanghai',
        change: { date },
      });
      expect(delPreview.status).toBe(200);
      const delId = (delPreview.body as { data: { id: string } }).data.id;
      const delCommit = await bonlifeCommit(subject, { id: delId });
      expect(delCommit.body).toMatchObject({ ok: true, data: { state: 'completed' } });
      const storedDel = await readMood();
      expect(storedDel).toMatchObject({ text: '' });
      expect(storedDel!.revision).toBeTruthy();

      // 取消：预览后取消，零业务写入、字段不变。
      const cancelPreview = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'add', date: '2027-01-05', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-05', text: '取消测试' },
      });
      expect(cancelPreview.status).toBe(200);
      const cancelId = (cancelPreview.body as { data: { id: string } }).data.id;
      const evalsBeforeCancel = counts.wellEval;
      const cancelled = await bonlifeCancel(subject, { id: cancelId });
      expect(cancelled.body).toMatchObject({ ok: true, data: { state: 'cancelled' } });
      expect(counts.wellEval).toBe(evalsBeforeCancel); // 取消零业务写入。
      expect(await runAccountRequest(() => {
        authorizeAccountScope(ACCOUNT_ID);
        return accountKv.hget(entriesKey(2027), 'mood:2027-01-05');
      })).toBeNull();
    } finally {
      (storageKv as Record<string, unknown>).eval = originalEval;
    }
    // eslint-disable-next-line no-console
    console.info('BONLIFE_MOOD_PACKET ' + JSON.stringify({ wellEval: counts.wellEval }));
  });

  // 心情跨端 R1：清空再新增沿用空值当前版本（不再 REVISION_CONFLICT）、已有非空拒绝新增（保护原内容）、
  // 清空对外核实成功返回 record/readback=null、写后丢回包原号只读恢复不补写。仅本地内存合成库。
  it('心情 R1：清空再新增、非空保护、清空回执置空、丢回包原号只读恢复', async () => {
    const subject = await seedBinding();
    const { bonlifeQuery, bonlifePreviewAction, bonlifeCommit, bonlifeResult } = await import('./_bonLifeAgent.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { kv: storageKv } = await import('./_storage.js');
    const { entriesKey } = await import('./_bonLife.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const counts = { wellEval: 0 };
    const originalEval = (storageKv as Record<string, (...args: unknown[]) => unknown>).eval;
    (storageKv as Record<string, unknown>).eval = (...args: unknown[]) => {
      const firstKey = Array.isArray(args[1]) ? String(args[1][0] ?? '') : '';
      if (firstKey.includes('bonlife:entries')) counts.wellEval += 1;
      return originalEval(...args);
    };
    const previewId = (res: { body: unknown }) => (res.body as { data: { id: string } }).data.id;
    try {
      // 先新增再清空（delete）：清空对外核实成功返回 record/readback=null。
      const add = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'add', date: '2027-01-04', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-04', text: '初始' },
      });
      expect(add.status).toBe(200);
      // R1·两路回执（commit 路）：回显外层操作号与内层 recordId/record/readbackVerified。
      const addCommit = await bonlifeCommit(subject, { id: previewId(add) });
      expect((addCommit.body as { data: { id?: string; state: string; result?: { recordId?: string; record?: { text: string } | null; readbackVerified?: boolean } } }).data)
        .toMatchObject({ id: previewId(add), state: 'completed',
          result: { recordId: '2027-01-04', record: { text: '初始' }, readbackVerified: true } });
      const del = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'delete', target: '2027-01-04', date: '2027-01-04',
        timezone: 'Asia/Shanghai', change: { date: '2027-01-04' },
      });
      expect(del.status).toBe(200);
      const delCommit = await bonlifeCommit(subject, { id: previewId(del) });
      expect((delCommit.body as { data: { result?: { record?: unknown; readback?: unknown; readbackVerified?: boolean } } }).data.result)
        .toMatchObject({ record: null, readback: null, readbackVerified: true });
      // 清空再新增：同日再新增须沿用空值当前版本，成功（不再 REVISION_CONFLICT）。
      const readd = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'add', date: '2027-01-04', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-04', text: '再新增' },
      });
      expect(readd.status).toBe(200);
      expect((await bonlifeCommit(subject, { id: previewId(readd) })).body)
        .toMatchObject({ ok: true, data: { state: 'completed' } });
      const q = await bonlifeQuery(subject, { module: 'well', resource: 'mood', date: '2027-01-04', timezone: 'Asia/Shanghai' });
      expect((q.body as { data: { records: Array<{ id: string; date: string; text: string }> } }).data.records)
        .toEqual([{ id: '2027-01-04', date: '2027-01-04', text: '再新增' }]);
      // 已有非空心情时拒绝新增（保护原内容，应改用修改或先清空）。
      const dup = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'add', date: '2027-01-04', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-04', text: '覆盖' },
      });
      expect(dup.status).toBe(400);
      // 丢回包恢复：新增 2027-01-06 后模拟 SAVE_WELL 已落库但响应丢失（预览置 uncertain、挂待查号）。
      const lost = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'mood', action: 'add', date: '2027-01-06', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-06', text: '丢包' },
      });
      const lostId = previewId(lost);
      const lostRec = await storageKv.get<Record<string, unknown>>(bonlifePreviewKey(lostId));
      const lostMutation = (lostRec!.changes as { mutationId: string }).mutationId;
      await runAccountRequest(() => {
        authorizeAccountScope(ACCOUNT_ID);
        return accountKv.hset(entriesKey(2027), { 'mood:2027-01-06': JSON.stringify({ text: '丢包', revision: lostMutation }) });
      });
      lostRec!.status = 'uncertain';
      lostRec!.result = { code: 'PENDING_VERIFY', mutationId: lostMutation };
      await storageKv.set(bonlifePreviewKey(lostId), lostRec);
      const evalsBefore = counts.wellEval;
      const recovered = await bonlifeResult(subject, { id: lostId });
      expect((recovered.body as { data: { state: string; result?: { readbackVerified?: boolean; record?: { text: string } | null } } }).data)
        .toMatchObject({ state: 'completed', result: { readbackVerified: true, record: { text: '丢包' } } });
      expect(counts.wellEval).toBe(evalsBefore); // 恢复只读核对，不补写。
      const recovered2 = await bonlifeResult(subject, { id: lostId });
      expect((recovered2.body as { data: { state: string } }).data.state).toBe('completed');
      expect(counts.wellEval).toBe(evalsBefore);
    } finally {
      (storageKv as Record<string, unknown>).eval = originalEval;
    }
    // eslint-disable-next-line no-console
    console.info('BONLIFE_MOOD_R1_PACKET ' + JSON.stringify({ wellEval: counts.wellEval }));
  });

  // 眼睛新增（well·eyes，对齐前端 d888a3b0、队长 01a2a580 纠正）：经 SAVE_WELL 写网页原数据
  // entries 哈希 eyes:日期 字段＋症状索引，保留其他分区与共享妆容；隔离双账号核本人确认一次、他号零写。
  it('眼睛新增经 SAVE_WELL 写症状索引、保留其他分区与共享妆容、双账号隔离', async () => {
    const subject = await seedBinding();
    const { bonlifeQuery, bonlifePreviewAction, bonlifeCommit, bonlifeResult } = await import('./_bonLifeAgent.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { entriesKey } = await import('./_bonLife.js');
    const date = '2027-01-04';
    const year = Number(date.slice(0, 4));
    const readField = (field: string) => runAccountRequest(() => {
      authorizeAccountScope(ACCOUNT_ID);
      return accountKv.hget<{ text: string; revision: string }>(entriesKey(year), field);
    });
    // 预置：同日已有心情与共享妆容，核眼睛写入不触及它们。
    await runAccountRequest(() => {
      authorizeAccountScope(ACCOUNT_ID);
      return accountKv.hset(entriesKey(year), {
        [`mood:${date}`]: JSON.stringify({ text: '原有心情', revision: 'mood-rev-1' }),
        [`makeup:${date}`]: JSON.stringify({ text: '', revision: 'makeup-rev-1', makeup: { face: true, eyes: false, revision: 'makeup-rev-1' } }),
      });
    });
    const counts = { wellEval: 0 };
    const { kv: storageKv } = await import('./_storage.js');
    const originalEval = (storageKv as Record<string, (...args: unknown[]) => unknown>).eval;
    (storageKv as Record<string, unknown>).eval = (...args: unknown[]) => {
      const firstKey = Array.isArray(args[1]) ? String(args[1][0] ?? '') : '';
      if (firstKey.includes('bonlife:entries')) counts.wellEval += 1;
      return originalEval(...args);
    };
    try {
      // 预览「今天眼睛有点干」：目标回「眼睛」、before=null、零业务写入。
      const pv = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'eyes', action: 'add', date, timezone: 'Asia/Shanghai',
        change: { date, text: '今天眼睛有点干' },
      });
      expect(pv.status).toBe(200);
      expect((pv.body as { data: { target: string; resource: string; module: string; before: unknown } }).data)
        .toMatchObject({ target: '眼睛', resource: 'eyes', module: 'well', before: null });
      expect(counts.wellEval).toBe(0);
      // 确认：经 SAVE_WELL 写一次→entries 哈希 eyes 字段＋症状索引同步；心情与共享妆容保留。
      const cm = await bonlifeCommit(subject, { id: (pv.body as { data: { id: string } }).data.id });
      expect((cm.body as { data: { state: string; result?: { record?: { text: string } | null; readbackVerified?: boolean } } }).data)
        .toMatchObject({ state: 'completed', result: { record: { text: '今天眼睛有点干' }, readbackVerified: true } });
      expect(counts.wellEval).toBe(1);
      const eyesField = await readField(`eyes:${date}`);
      expect(eyesField).toMatchObject({ text: '今天眼睛有点干' });
      // 症状索引同步（eyes 写入 LIFE_SYMPTOM_ENTRIES_KEY）。
      const symptomIndexed = await runAccountRequest(() => {
        authorizeAccountScope(ACCOUNT_ID);
        return accountKv.hget<{ text: string }>('bonlife:symptom-entries:v1', `eyes:${date}`);
      });
      expect(symptomIndexed).toMatchObject({ text: '今天眼睛有点干' });
      // 其他分区与共享妆容保留（未被眼睛写入触及）。
      expect(await readField(`mood:${date}`)).toMatchObject({ text: '原有心情', revision: 'mood-rev-1' });
      expect(await readField(`makeup:${date}`)).toMatchObject({ revision: 'makeup-rev-1' });
      // 查询：该日眼睛 1 条。
      const q = await bonlifeQuery(subject, { module: 'well', resource: 'eyes', date, timezone: 'Asia/Shanghai' });
      expect((q.body as { data: { records: Array<{ id: string; text: string }> } }).data.records)
        .toEqual([{ id: date, date, text: '今天眼睛有点干' }]);
      // 回读核实。
      const rs = await bonlifeResult(subject, { id: (pv.body as { data: { id: string } }).data.id });
      expect((rs.body as { data: { result?: { readbackVerified?: boolean } } }).data.result).toMatchObject({ readbackVerified: true });
      // 隔离双账号：他号（ACCOUNT_ID 之外）查不到本号眼睛（账号隔离 KV）。
      const otherId = 'b2'.repeat(16);
      const otherSeen = await runAccountRequest(() => {
        authorizeAccountScope(otherId);
        return accountKv.hget(entriesKey(year), `eyes:${date}`);
      });
      expect(otherSeen).toBeNull();
    } finally {
      (storageKv as Record<string, unknown>).eval = originalEval;
    }
    // eslint-disable-next-line no-console
    console.info('BONLIFE_EYES_PACKET ' + JSON.stringify({ wellEval: counts.wellEval }));
  });

  // 眼睛 R1（军师 d27b698→294ffd8 首审修正）：①commit/result/同日冲突回包统一回显已核实的原号、模块、动作；
  // ②SAVE_WELL 已落库但丢回包——原号 result 只读原日眼睛一次、核实为真、清号、累计写 1，绝不补写。
  it('眼睛 R1：原号回显与冲突回包带号、丢回包原号只读恢复不补写', async () => {
    const subject = await seedBinding();
    const { bonlifePreviewAction, bonlifeCommit, bonlifeResult } = await import('./_bonLifeAgent.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { kv: storageKv } = await import('./_storage.js');
    const { entriesKey } = await import('./_bonLife.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const counts = { wellEval: 0 };
    const originalEval = (storageKv as Record<string, (...args: unknown[]) => unknown>).eval;
    (storageKv as Record<string, unknown>).eval = (...args: unknown[]) => {
      const firstKey = Array.isArray(args[1]) ? String(args[1][0] ?? '') : '';
      if (firstKey.includes('bonlife:entries')) counts.wellEval += 1;
      return originalEval(...args);
    };
    const pid = (res: { body: unknown }) => (res.body as { data: { id: string } }).data.id;
    try {
      // ① commit 与 result 回显外层原号；result 内层 recordId/resource/readbackVerified。
      const pv = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'eyes', action: 'add', date: '2027-01-04', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-04', text: '眼睛干' },
      });
      const id1 = pid(pv);
      const cm = await bonlifeCommit(subject, { id: id1 });
      expect((cm.body as { data: { id?: string; state: string } }).data).toMatchObject({ id: id1, state: 'completed' });
      const rs = await bonlifeResult(subject, { id: id1 });
      expect((rs.body as { data: { id?: string; state: string; result?: { recordId?: string; resource?: string; readbackVerified?: boolean } } }).data)
        .toMatchObject({ id: id1, state: 'completed', result: { recordId: '2027-01-04', resource: 'eyes', readbackVerified: true } });
      // ① 同日两份预览先后确认：后者拒写，冲突回包带原号/模块/动作（错号仍拒）。
      const pvA = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'eyes', action: 'add', date: '2027-01-05', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-05', text: '第一份' },
      });
      const pvB = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'eyes', action: 'add', date: '2027-01-05', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-05', text: '第二份' },
      });
      await bonlifeCommit(subject, { id: pid(pvA) });
      const conflict = await bonlifeCommit(subject, { id: pid(pvB) });
      expect((conflict.body as { data: { id?: string; state: string; module?: string; action?: string; result?: { code?: string } } }).data)
        .toMatchObject({ id: pid(pvB), state: 'conflict', module: 'well', action: 'add', result: { code: 'REVISION_CONFLICT' } });
      // ② 丢回包恢复：模拟 SAVE_WELL 已落库但响应丢失（预览置 uncertain、挂待查号由 commit 真实路径完成），
      // 原号 result 只读原日眼睛一次→completed、核实真、清号，累计写 1（恢复不再写）。
      const lost = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'well', resource: 'eyes', action: 'add', date: '2027-01-06', timezone: 'Asia/Shanghai',
        change: { date: '2027-01-06', text: '丢包眼' },
      });
      const lostId = pid(lost);
      const lostRec = await storageKv.get<Record<string, unknown>>(bonlifePreviewKey(lostId));
      const lostMutation = (lostRec!.changes as { mutationId: string }).mutationId;
      await runAccountRequest(() => {
        authorizeAccountScope(ACCOUNT_ID);
        return accountKv.hset(entriesKey(2027), { 'eyes:2027-01-06': JSON.stringify({ text: '丢包眼', revision: lostMutation }) });
      });
      lostRec!.status = 'uncertain';
      lostRec!.result = { code: 'PENDING_VERIFY', mutationId: lostMutation };
      await storageKv.set(bonlifePreviewKey(lostId), lostRec);
      const evalsBefore = counts.wellEval;
      const recovered = await bonlifeResult(subject, { id: lostId });
      expect((recovered.body as { data: { id?: string; state: string; result?: { readbackVerified?: boolean; record?: { text: string } | null } } }).data)
        .toMatchObject({ id: lostId, state: 'completed', result: { readbackVerified: true, record: { text: '丢包眼' } } });
      expect(counts.wellEval).toBe(evalsBefore); // 恢复只读核对，不补写。
      const recovered2 = await bonlifeResult(subject, { id: lostId });
      expect((recovered2.body as { data: { state: string } }).data.state).toBe('completed');
      expect(counts.wellEval).toBe(evalsBefore);
    } finally {
      (storageKv as Record<string, unknown>).eval = originalEval;
    }
    // eslint-disable-next-line no-console
    console.info('BONLIFE_EYES_R1_PACKET ' + JSON.stringify({ wellEval: counts.wellEval }));
  });
});