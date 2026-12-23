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

// 关闭面：五模块 17 类记录中除 bills·transaction（只读接回）外的 16 类。
const CLOSED_TYPES: Array<[string, string]> = [
  ['log', 'record'],
  ['fit', 'project'], ['fit', 'record'], ['fit', 'plan'],
  ['well', 'body'], ['well', 'mood'], ['well', 'symptom'], ['well', 'care'], ['well', 'cycle'],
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
});