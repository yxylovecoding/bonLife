import { createClient, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeTursoSchema } from './_tursoSchema.js';

// TEA-14558 一木只读范围（服务端一端）：
// 1) 收支查询读网页原账本——用与网页端同一份隔离一木样例（yimuSampleFixture）经原导入
//    解析落库后的状态做双向核对：工具查询与网页明细/分类/月度/年度一致、无重复累计；
//    独立业务表不预填、不使用。
// 2) 写入拒绝——收支增改删预览、旧待确认确认均按现有 INVALID 格式拒绝，且零写入
//    （账本键与独立表字节不变、预览状态不变）。
// 仅隔离内存合成库、合成账号、模拟外部服务；无真实账号、未部署。

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));

const APPUIN = '3330000001';
const WX_UIN = '1000000000000000101';
const DATE = '2027-01-04';

let client: Client;

describe('BonLife 一木只读：查询同账本、写入拒绝零写', () => {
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

  async function setup(accountId: string, bindingId: string) {
    const { toolSubject } = await import('./_bonLifeAgent.js');
    const { wxBindKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const subject = toolSubject(APPUIN, WX_UIN)!;
    await storageKv.set(wxBindKey(subject), {
      bindingId, bonAccountId: accountId, status: 'active',
      boundAt: '2027-01-01T00:00:00.000Z', revokedAt: null, tool: 'bonlife',
      modules: ['fit', 'well', 'bills', 'clothes', 'log'], writeModules: ['fit', 'well', 'bills', 'clothes', 'log'],
      authVersion: 1, accountLabel: '合成账号',
    });
    return subject;
  }

  // 与网页端同一份样例：经原导入解析（parseBillFile）得到网页落库形态，经账号隔离 KV 落账。
  // 网页导入流程本身的验证见 src/utils/yimuImportReadonlyFlow.test.ts（同一份 fixture、同一份期望）。
  async function seedLedgerFromSample(accountId: string) {
    const { parseBillFile } = await import('../src/utils/importBill.js');
    const { yimuSampleCsv, YIMU_CORRECTED_ROWS } = await import('../src/utils/yimuSampleFixture.js');
    const parsed = await parseBillFile(yimuSampleCsv('yimu-corrected.csv', YIMU_CORRECTED_ROWS));
    const { kv: accountKv } = await import('./_accountKv.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const billDetails = {
      tagStats: parsed.tagStats, aggregates: parsed.aggregates,
      expenseItems: parsed.expenseItems, incomeItems: parsed.incomeItems, hasOverride: true,
    };
    const monthlyRecords = {
      records: Object.keys(parsed.aggregates).sort().map((ym) => {
        const agg = parsed.aggregates[ym];
        return { yearMonth: ym, income: agg.income, totalExpense: agg.totalExpense,
          volatileLife: agg.volatileLife, periodicLife: agg.periodicLife, consumption: agg.consumption, school: agg.school };
      }),
    };
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await accountKv.set('bill-details', billDetails);
      await accountKv.set('monthly-records', monthlyRecords);
    });
    return { parsed, billDetails, monthlyRecords };
  }

  const readLedgerKeys = async (accountId: string) => {
    const { kv: accountKv } = await import('./_accountKv.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    return runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      const [bill, monthly] = await Promise.all([
        accountKv.get<unknown>('bill-details'), accountKv.get<unknown>('monthly-records'),
      ]);
      return { bill: JSON.stringify(bill ?? null), monthly: JSON.stringify(monthly ?? null) };
    });
  };
  const readSeparateTable = async (accountId: string) => {
    const { readRecords } = await import('./_bonLifeRecords.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    return runAccountRequest(() => { authorizeAccountScope(accountId); return readRecords(accountId, 'bills', 'transaction'); });
  };

  it('查询同账本：一木样例更正版落库后，工具查询与网页明细/分类/月度一致，独立表不使用', async () => {
    const accountId = 'e1'.repeat(16);
    const subject = await setup(accountId, 'eeeeeeee-2222-4333-8444-555555555551');
    const { billDetails, monthlyRecords } = await seedLedgerFromSample(accountId);
    const { bonlifeQuery } = await import('./_bonLifeAgent.js');
    const { YIMU_EXPECTED_CORRECTED } = await import('../src/utils/yimuSampleFixture.js');

    // 当天查询：早餐 18 与更正后晚餐 52。
    const dayRes = await bonlifeQuery(subject, { module: 'bills', resource: 'transaction', date: DATE, timezone: 'Asia/Shanghai' });
    expect(dayRes.status).toBe(200);
    const dayRecords = (dayRes.body as { data: { records: Array<Record<string, string>> } }).data.records;
    expect(dayRecords).toHaveLength(2);
    const byTitle = Object.fromEntries(dayRecords.map((record) => [record.title, record]));
    expect(byTitle['早餐']).toMatchObject({ date: DATE, direction: '支出', amount: '18', category: '餐饮' });
    expect(byTitle['晚餐']).toMatchObject({ date: DATE, direction: '支出', amount: '52', category: '餐饮' });

    // 全量查询：更正版共 7 条（一月支出 4＋二月支出 2＋收入 1），与网页端期望一致、无重复累计。
    const allRes = await bonlifeQuery(subject, { module: 'bills', resource: 'transaction', timezone: 'Asia/Shanghai' });
    const allRecords = (allRes.body as { data: { records: Array<Record<string, string>> } }).data.records;
    expect(allRecords).toHaveLength(YIMU_EXPECTED_CORRECTED.toolRecordCount);
    const expenseTotal = Math.round(allRecords
      .filter((record) => record.direction === '支出')
      .reduce((sum, record) => sum + Number(record.amount), 0) * 100) / 100;
    const incomeTotal = allRecords
      .filter((record) => record.direction === '收入')
      .reduce((sum, record) => sum + Number(record.amount), 0);
    expect(expenseTotal).toBe(YIMU_EXPECTED_CORRECTED.yearExpense);
    expect(incomeTotal).toBe(YIMU_EXPECTED_CORRECTED.yearIncome);

    // 独立业务表不使用：不预填、查询不经它。
    expect(await readSeparateTable(accountId)).toHaveLength(0);

    // eslint-disable-next-line no-console
    console.info('YIMU_TOOL_PACKET ' + JSON.stringify({
      dateQuery: dayRes.body, allQuery: allRes.body,
      webLedger: { billDetails: { aggregates: billDetails.aggregates, tagStats: billDetails.tagStats }, monthlyRecords },
      separateTableCount: 0,
      expected: YIMU_EXPECTED_CORRECTED,
    }));
  });

  it('写入拒绝：收支增改删预览按现有 INVALID 格式拒绝，且零写入', async () => {
    const accountId = 'e2'.repeat(16);
    const subject = await setup(accountId, 'eeeeeeee-2222-4333-8444-555555555552');
    await seedLedgerFromSample(accountId);
    const { bonlifePreviewAction } = await import('./_bonLifeAgent.js');
    const before = await readLedgerKeys(accountId);
    const packets: Array<Record<string, unknown>> = [];

    const operations = [
      { action: 'add', change: { date: DATE, title: '午餐', direction: '支出', amount: '28.50', category: '餐饮' }, target: undefined },
      { action: 'update', change: { date: DATE, title: '午餐', direction: '支出', amount: '35.00', category: '餐饮' }, target: 'blx00000000000000000000' },
      { action: 'delete', change: { date: DATE }, target: 'blx00000000000000000000' },
    ] as const;
    for (const operation of operations) {
      const res = await bonlifePreviewAction(subject, WX_UIN, APPUIN, {
        module: 'bills', resource: 'transaction', action: operation.action,
        ...(operation.target ? { target: operation.target } : {}), change: operation.change,
      });
      expect(res.status).toBe(400);
      expect((res.body as { ok: boolean; error: { code: string; message?: string } }).ok).toBe(false);
      expect((res.body as { error: { code: string } }).error.code).toBe('INVALID');
      expect((res.body as { error: { message?: string } }).error.message).toContain('一木');
      packets.push({ operation: operation.action, response: res.body });
    }

    // 零写入：账本两把键字节不变，独立表仍空。
    expect(await readLedgerKeys(accountId)).toEqual(before);
    expect(await readSeparateTable(accountId)).toHaveLength(0);

    // eslint-disable-next-line no-console
    console.info('YIMU_REJECT_PACKET ' + JSON.stringify({ preview: packets }));
  });

  it('旧确认拒绝：历史遗留的收支待确认预览按现有格式拒绝，claim 与写入均未发生', async () => {
    const accountId = 'e3'.repeat(16);
    const subject = await setup(accountId, 'eeeeeeee-2222-4333-8444-555555555553');
    await seedLedgerFromSample(accountId);
    const { bonlifeCommit } = await import('./_bonLifeAgent.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const before = await readLedgerKeys(accountId);

    // 模拟旧版遗留的待确认预览（早期通用写入口时代创建，指向独立表编号）。
    const previewId = '11111111-2222-4333-8444-555555555553';
    const nowIso = '2027-01-01T00:00:00.000Z';
    const oldPreview = {
      previewId, kind: 'action', subject, appuin: APPUIN, wxUin: WX_UIN, bonAccountId: accountId,
      bindingId: 'eeeeeeee-2222-4333-8444-555555555553', authVersion: 1,
      module: 'bills', action: 'add', target: { projectId: 'rec-old', projectName: '收支' },
      changes: { resource: 'transaction', recordId: 'rec-old', baseRevision: '', createdAt: nowIso,
        date: DATE, fields: { title: '午餐', direction: '支出', amount: '28.50', category: '餐饮' } },
      before: null, after: { id: 'rec-old', date: DATE, title: '午餐', direction: '支出', amount: '28.50', category: '餐饮' },
      external: { service: 'BonLife', operation: 'add', affects: ['bills'] },
      connectionId: '', status: 'pending', createdAt: nowIso, updatedAt: nowIso,
      expiresAt: Date.now() + 600_000, retainUntil: Date.now() + 7 * 86_400_000,
    };
    await storageKv.set(bonlifePreviewKey(previewId), oldPreview);

    const res = await bonlifeCommit(subject, { id: previewId });
    expect(res.status).toBe(400);
    expect((res.body as { ok: boolean; error: { code: string; message?: string } }).ok).toBe(false);
    expect((res.body as { error: { code: string } }).error.code).toBe('INVALID');
    expect((res.body as { error: { message?: string } }).error.message).toContain('一木');

    // 零写入：预览状态未被 claim（仍 pending）、账本两把键字节不变、独立表仍空。
    const stored = await storageKv.get<{ status: string }>(bonlifePreviewKey(previewId));
    expect(stored?.status).toBe('pending');
    expect(await readLedgerKeys(accountId)).toEqual(before);
    expect(await readSeparateTable(accountId)).toHaveLength(0);

    // eslint-disable-next-line no-console
    console.info('YIMU_OLD_CONFIRM_PACKET ' + JSON.stringify({ oldPreviewCommit: res.body, previewStatusAfter: stored?.status }));
  });

  // ── 首审补正（军师 01a29dc5）：旧流水卡统一拦截 ＋ 查询完整性语义 ──

  const pendingOpKeyFor = (bindingId: string) => `auth:bonlife-pending-op:v1:${bindingId}`;

  it('旧流水卡拦截：pending/done/uncertain 卡的结果、确认、取消一律拒绝，不回传卡片或快照、不写回核实结论', async () => {
    const accountId = 'e4'.repeat(16);
    const bindingId = 'eeeeeeee-2222-4333-8444-555555555554';
    const subject = await setup(accountId, bindingId);
    const { bonlifeCommit, bonlifeCancel, bonlifeResult } = await import('./_bonLifeAgent.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const nowIso = new Date().toISOString();
    const cards = [
      { previewId: '22222222-3333-4333-8444-555555555551', status: 'pending', action: 'add', recordId: 'rec-old-1',
        before: null,
        after: { id: 'rec-old-1', date: DATE, title: '午餐', direction: '支出', amount: '28.50', category: '餐饮' },
        result: undefined as Record<string, unknown> | undefined },
      { previewId: '22222222-3333-4333-8444-555555555552', status: 'done', action: 'delete', recordId: 'rec-old-2',
        before: { id: 'rec-old-2', date: DATE, title: '晚餐', direction: '支出', amount: '10.00', category: '餐饮' },
        after: null,
        result: { recordId: 'rec-old-2', operation: 'delete', module: 'bills', resource: 'transaction', record: null } },
      { previewId: '22222222-3333-4333-8444-555555555553', status: 'uncertain', action: 'add', recordId: 'rec-old-3',
        before: null,
        after: { id: 'rec-old-3', date: DATE, title: '午餐', direction: '支出', amount: '28.50', category: '餐饮' },
        result: { recordId: 'rec-old-3', committedBillNormalized: '{"secret":1}',
          committedMonthlyNormalized: '{"secret":2}', committedLedgerRev: 7 } },
    ];
    const packets: Array<Record<string, unknown>> = [];
    for (const card of cards) {
      await storageKv.set(bonlifePreviewKey(card.previewId), {
        previewId: card.previewId, kind: 'action', subject, appuin: APPUIN, wxUin: WX_UIN,
        bonAccountId: accountId, bindingId, authVersion: 1, module: 'bills', action: card.action,
        target: { projectId: card.recordId, projectName: '收支' },
        changes: { resource: 'transaction', recordId: card.recordId, baseRevision: '', createdAt: nowIso,
          date: DATE, fields: { title: '午餐', direction: '支出', amount: '28.50', category: '餐饮' } },
        before: card.before, after: card.after,
        external: { service: 'BonLife', operation: card.action, affects: ['bills'] },
        connectionId: '', status: card.status, createdAt: nowIso, updatedAt: nowIso,
        expiresAt: Date.now() + 600_000, retainUntil: Date.now() + 7 * 86_400_000,
        ...(card.result ? { result: card.result } : {}),
      });
      // 结果回读：任何状态一律拒绝，不返卡片内容/内部快照/核实结论。
      const resultRes = await bonlifeResult(subject, { id: card.previewId });
      expect(resultRes.status).toBe(400);
      expect((resultRes.body as { error: { code: string; message?: string } }).error.code).toBe('INVALID');
      expect((resultRes.body as { error: { message?: string } }).error.message).toContain('一木');
      const bodyText = JSON.stringify(resultRes.body);
      expect(bodyText).not.toContain('committed');
      expect(bodyText).not.toContain('午餐');
      expect(bodyText).not.toContain('readbackVerified');
      // 确认：一律拒绝（旧待确认在 claim 前；旧非待确认不返历史）。
      const commitRes = await bonlifeCommit(subject, { id: card.previewId });
      expect(commitRes.status).toBe(400);
      expect((commitRes.body as { error: { code: string } }).error.code).toBe('INVALID');
      // 取消：一律拒绝（不回传卡片内容）。
      const cancelRes = await bonlifeCancel(subject, { id: card.previewId });
      expect(cancelRes.status).toBe(400);
      expect((cancelRes.body as { error: { code: string } }).error.code).toBe('INVALID');
      packets.push({ previewId: card.previewId, status: card.status,
        result: resultRes.body, commit: commitRes.body, cancel: cancelRes.body });
    }
    // 零写入零写回：独立表为空；各卡预览记录状态与结果未被上述拒绝改动（删除回执未写回 verified）。
    expect(await readSeparateTable(accountId)).toHaveLength(0);
    for (const card of cards) {
      const stored = await storageKv.get<{ status: string; result?: Record<string, unknown> }>(bonlifePreviewKey(card.previewId));
      expect(stored?.status).toBe(card.status);
      expect(stored?.result?.readbackVerified).toBeUndefined();
    }
    // eslint-disable-next-line no-console
    console.info('YIMU_OLD_CARD_PACKET ' + JSON.stringify(packets));
  });

  it('status 不重挂旧流水卡与关闭类别旧卡；Orche/done 照常重挂', async () => {
    const accountId = 'e5'.repeat(16);
    const bindingId = 'eeeeeeee-2222-4333-8444-555555555555';
    const subject = await setup(accountId, bindingId);
    const { bonlifeStatus } = await import('./_bonLifeAgent.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const nowIso = new Date().toISOString();
    const retainUntil = Date.now() + 7 * 86_400_000;
    const seedMarkedCard = async (previewId: string, module: string, resource: string, status: string) => {
      await storageKv.set(bonlifePreviewKey(previewId), {
        previewId, kind: 'action', subject, appuin: APPUIN, wxUin: WX_UIN, bonAccountId: accountId,
        bindingId, authVersion: 1, module, action: 'add', target: { projectId: previewId, projectName: 'x' },
        changes: { resource, recordId: 'rec-x', date: DATE, fields: {} },
        before: null, after: null, external: {}, connectionId: '', status,
        createdAt: nowIso, updatedAt: nowIso, expiresAt: Date.now() + 600_000, retainUntil,
      });
      await storageKv.set(pendingOpKeyFor(bindingId), { previewId, module, updatedAt: nowIso, retainUntil });
    };
    const pendingOf = async () => {
      const status = await bonlifeStatus(subject, WX_UIN);
      return (status.body as { data: { pendingOperationId?: string; pendingOperationModule?: string } }).data;
    };
    // 旧 bills·transaction uncertain 卡＋待处理标记 → status 不重挂。
    await seedMarkedCard('33333333-4444-4545-8686-979798989891', 'bills', 'transaction', 'uncertain');
    const transactionPending = await pendingOf();
    expect(transactionPending.pendingOperationId).toBeUndefined();
    expect(transactionPending.pendingOperationModule).toBeUndefined();
    // 旧 log·record uncertain 卡（未接回、关闭类别）→ 同样不重挂（无法处理的旧卡不恢复）。
    await seedMarkedCard('33333333-4444-4545-8686-979798989892', 'log', 'record', 'uncertain');
    expect((await pendingOf()).pendingOperationId).toBeUndefined();
    expect((await pendingOf()).pendingOperationModule).toBeUndefined();
    // Orche uncertain 卡 → 照常重挂（既有能力保留）。
    await seedMarkedCard('33333333-4444-4545-8686-979798989893', 'orche', 'replan', 'uncertain');
    expect(await pendingOf()).toMatchObject({
      pendingOperationId: '33333333-4444-4545-8686-979798989893', pendingOperationModule: 'orche',
    });
    // done uncertain 卡 → 照常重挂（既有能力保留）。
    await seedMarkedCard('33333333-4444-4545-8686-979798989894', 'done', 'add', 'uncertain');
    expect(await pendingOf()).toMatchObject({
      pendingOperationId: '33333333-4444-4545-8686-979798989894', pendingOperationModule: 'done',
    });
    // eslint-disable-next-line no-console
    console.info('YIMU_STATUS_REHANG_PACKET ' + JSON.stringify({
      billsTransactionUncertain: '不重挂', logRecordUncertain: '不重挂（关闭类别）',
      orcheUncertain: '照常重挂', doneUncertain: '照常重挂',
    }));
  });

  it('内部字段不随响应外露：未接回类别的旧回执整体关闭，版本令牌与账本快照键无一外露', async () => {
    const accountId = 'e6'.repeat(16);
    const bindingId = 'eeeeeeee-2222-4333-8444-555555555556';
    const subject = await setup(accountId, bindingId);
    const { bonlifeResult } = await import('./_bonLifeAgent.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const nowIso = new Date().toISOString();
    const previewId = '44444444-5555-4646-8787-989898989893';
    await storageKv.set(bonlifePreviewKey(previewId), {
      previewId, kind: 'action', subject, appuin: APPUIN, wxUin: WX_UIN, bonAccountId: accountId,
      bindingId, authVersion: 1, module: 'log', action: 'add',
      target: { projectId: 'rec-log-1', projectName: '日记录' },
      changes: { resource: 'record', recordId: 'rec-log-1', date: DATE, fields: { title: '晨间记录', text: '第一版' } },
      before: null, after: { id: 'rec-log-1', date: DATE, title: '晨间记录', text: '第一版' },
      external: {}, connectionId: '', status: 'done', createdAt: nowIso, updatedAt: nowIso,
      expiresAt: Date.now() + 600_000, retainUntil: Date.now() + 7 * 86_400_000,
      result: { recordId: 'rec-log-1', committedRevision: 'rev-1',
        committedBillNormalized: '{"secret":1}', committedMonthlyNormalized: '{"secret":2}', committedLedgerRev: 9 },
    });
    // TEA-14558 正式候选（军师终审阻点 3）：log·record 未接回原网页真源——旧回执整体
    // 关闭（FORBIDDEN），内部字段（版本令牌、账本快照键、记录内容）随回执一并不可达。
    const res = await bonlifeResult(subject, { id: previewId });
    expect(res.status).toBe(403);
    expect((res.body as { error?: { code?: string } }).error?.code).toBe('FORBIDDEN');
    const bodyText = JSON.stringify(res.body);
    for (const hidden of ['committedRevision', 'committedBillNormalized', 'committedMonthlyNormalized',
      'committedLedgerRev', 'rec-log-1', '晨间记录']) {
      expect(bodyText).not.toContain(hidden);
    }
    // eslint-disable-next-line no-console
    console.info('YIMU_STRIP_PACKET ' + JSON.stringify({ closed: 'FORBIDDEN', hiddenFieldsAbsent: true }));
  });

  it('查询完整性：未导入与来源不全均报 partial 并列出缺失来源，仅「已导入当天无流水」报 complete', async () => {
    const { bonlifeQuery } = await import('./_bonLifeAgent.js');
    const dataOf = <T>(res: { body: unknown }) => (res.body as { data: T }).data;
    // (a) 空库：账本两把键都缺 → 未导入（不得报完整/当天无流水）。
    const subjectA = await setup('e7'.repeat(16), 'eeeeeeee-2222-4333-8444-555555555557');
    const resA = await bonlifeQuery(subjectA, { module: 'bills', resource: 'transaction', date: DATE, timezone: 'Asia/Shanghai' });
    expect(resA.status).toBe(200);
    expect(dataOf<{ completeness: string; missingSources?: string[]; records: unknown[] }>(resA))
      .toMatchObject({ completeness: 'partial', missingSources: ['bill-details', 'monthly-records'], records: [] });
    // (b) 仅有月汇总 478 而缺明细 → 来源不全。
    const accountIdB = 'e8'.repeat(16);
    const subjectB = await setup(accountIdB, 'eeeeeeee-2222-4333-8444-555555555558');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(accountIdB);
      await accountKv.set('monthly-records', {
        records: [{ yearMonth: '2027-01', income: 0, totalExpense: 478, volatileLife: 0, periodicLife: 0, consumption: 0 }],
      });
    });
    const resB = await bonlifeQuery(subjectB, { module: 'bills', resource: 'transaction', date: DATE, timezone: 'Asia/Shanghai' });
    expect(dataOf<{ completeness: string; missingSources?: string[]; records: unknown[] }>(resB))
      .toMatchObject({ completeness: 'partial', missingSources: ['bill-details'], records: [] });
    // (c) 已导入（一木样例更正版）但当天无流水 → 仅此时可报 complete + []。
    const accountIdC = 'e9'.repeat(16);
    const subjectC = await setup(accountIdC, 'eeeeeeee-2222-4333-8444-555555555559');
    await seedLedgerFromSample(accountIdC);
    const resC = await bonlifeQuery(subjectC, { module: 'bills', resource: 'transaction', date: '2027-03-01', timezone: 'Asia/Shanghai' });
    expect(dataOf<{ completeness: string; records: unknown[] }>(resC))
      .toMatchObject({ completeness: 'complete', records: [] });
    // 实包捕获用各步原始回包（绑定按 subject 共用，事后重查会落到最后一步的账号）。
    // eslint-disable-next-line no-console
    console.info('YIMU_COMPLETENESS_PACKET ' + JSON.stringify({
      notImported: resA.body, monthlyOnly: resB.body, importedNoRecordsToday: resC.body,
    }));
  });

  // ── 复审补正（军师 01a29dd5）：同步后反例——网页默认空壳上传不得误报「完整、零条」 ──
  it('同步后四态：空壳/仅汇总报 partial，更正重导入后查无流水日报 complete，存量有效旧数据兼容', async () => {
    const accountId = 'f1'.repeat(16);
    const subject = await setup(accountId, 'ffffffff-2222-4333-8444-555555555551');
    const { bonlifeQuery } = await import('./_bonLifeAgent.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const dataOf = <T>(res: { body: unknown }) => (res.body as { data: T }).data;
    const packets: Array<Record<string, unknown>> = [];
    const queryAt = async (label: string, date: string) => {
      const res = await bonlifeQuery(subject, { module: 'bills', resource: 'transaction', date, timezone: 'Asia/Shanghai' });
      expect(res.status).toBe(200);
      packets.push({ step: label, response: res.body });
      return dataOf<{ completeness: string; missingSources?: string[]; records: unknown[] }>(res);
    };

    // (1) 同步前：两键都缺 → partial（未导入）。
    expect(await queryAt('同步前·两键都缺', DATE)).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details', 'monthly-records'], records: [],
    });
    // (2) 模拟首次网页同步落库的默认空壳（hasOverride:false、空明细、空汇总）→ 仍 partial（未导入），
    //     不得因对象存在报「完整、零条」。
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await accountKv.set('bill-details', { tagStats: {}, aggregates: {}, expenseItems: {}, incomeItems: {}, hasOverride: false });
      await accountKv.set('monthly-records', { records: [] });
    });
    expect(await queryAt('首次同步后·未导入', DATE)).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details', 'monthly-records'], records: [],
    });
    // (3) 保留空明细、补入一月汇总支出 478 → partial（缺明细），汇总有金额而明细缺失＝来源不全。
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await accountKv.set('monthly-records', {
        records: [{ yearMonth: '2027-01', income: 0, totalExpense: 478, volatileLife: 0, periodicLife: 0, consumption: 0 }],
      });
    });
    expect(await queryAt('空明细·一月汇总478', DATE)).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details'], records: [],
    });
    // (4) 一木更正后重复导入（与网页端实包同一样例）→ 另查 1 月 7 日（当天无流水）→ complete + []。
    await seedLedgerFromSample(accountId);
    expect(await queryAt('更正重导入后·查1月7日', '2027-01-07')).toMatchObject({
      completeness: 'complete', records: [],
    });
    // (5) 兼容存量有效旧数据：明细有效但无导入标记、无汇总 → 仍 complete 且记录照常返回。
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await accountKv.set('bill-details', {
        tagStats: {}, aggregates: {}, incomeItems: {},
        expenseItems: { '2027-01': [{ date: `${DATE} 08:00:00`, category: '餐饮', subcategory: '早餐', amount: 18, account: '', tags: '', note: '' }] },
      });
      await accountKv.set('monthly-records', { records: [] });
    });
    expect(await queryAt('存量有效旧数据·无导入标记', DATE)).toMatchObject({ completeness: 'complete' });
    const legacy = await queryAt('存量有效旧数据·记录', DATE);
    expect(legacy.records).toHaveLength(1);
    expect(legacy.records[0]).toMatchObject({ date: DATE, title: '早餐', direction: '支出', amount: '18', category: '餐饮' });

    // eslint-disable-next-line no-console
    console.info('YIMU_SYNC_STATE_PACKET ' + JSON.stringify(packets));
  });

  // ── 复审补正二（军师 01a29ddf）：部分月份再导入——网页保留旧汇总，工具按月份与方向核对 ──
  it('部分月份再导入来源不全：按查询涉及的月份与收支方向核对，partial 缺 bill-details 并保留可读记录', async () => {
    const accountId = 'f2'.repeat(16);
    const subject = await setup(accountId, 'ffffffff-2222-4333-8444-555555555552');
    const { bonlifeQuery } = await import('./_bonLifeAgent.js');
    const { parseBillFile } = await import('../src/utils/importBill.js');
    const {
      yimuSampleCsv, applyYimuImport, YIMU_CORRECTED_ROWS, YIMU_FEB_ONLY_ROWS, YIMU_JAN_INCOME_ONLY_ROWS,
    } = await import('../src/utils/yimuSampleFixture.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const dataOf = <T>(res: { body: unknown }) => (res.body as { data: T }).data;

    const seed = async (state: { billDetails: Record<string, unknown>; monthlyRecords: Record<string, unknown> }) => {
      await runAccountRequest(async () => {
        authorizeAccountScope(accountId);
        await accountKv.set('bill-details', state.billDetails);
        await accountKv.set('monthly-records', state.monthlyRecords);
      });
    };
    const emptyBase = { billDetails: {} as Record<string, unknown>, monthlyRecords: { records: [] as unknown[] } };
    // 基底：更正版全量落库（与网页端实包同一样例；落库语义由网页端原流程测试对照）。
    const full = applyYimuImport(emptyBase, await parseBillFile(yimuSampleCsv('yimu-corrected.csv', YIMU_CORRECTED_ROWS)));
    const packets: Array<Record<string, unknown>> = [];
    const queryAt = async (label: string, date?: string) => {
      const res = await bonlifeQuery(subject, {
        module: 'bills', resource: 'transaction',
        ...(date ? { date } : {}), timezone: 'Asia/Shanghai',
      });
      expect(res.status).toBe(200);
      packets.push({ step: label, response: res.body });
      return dataOf<{ completeness: string; missingSources?: string[]; records: Array<Record<string, string>> }>(res);
    };

    // (1) 再导入仅 2 月两笔：网页保留一月汇总（支出 478/收入 5000），明细库被整份替换为仅二月。
    const febOnly = applyYimuImport(full, await parseBillFile(yimuSampleCsv('yimu-feb-only.csv', YIMU_FEB_ONLY_ROWS)));
    await seed(febOnly);
    expect(await queryAt('仅2月再导入·查1月4日', DATE)).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details'], records: [],
    });
    const febAll = await queryAt('仅2月再导入·查全部');
    expect(febAll).toMatchObject({ completeness: 'partial', missingSources: ['bill-details'] });
    expect(febAll.records).toHaveLength(2); // 保留可读记录：二月地铁＋礼物

    // (2) 再导入仅 1 月工资：明细库只剩 1 条收入，一月支出汇总 478 保留（文件金额 0 回退原值）。
    const janIncome = applyYimuImport(full, await parseBillFile(yimuSampleCsv('yimu-jan-income.csv', YIMU_JAN_INCOME_ONLY_ROWS)));
    await seed(janIncome);
    expect(await queryAt('仅1月工资再导入·查1月4日', DATE)).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details'], records: [],
    });
    const janIncomeAll = await queryAt('仅1月工资再导入·查全部');
    expect(janIncomeAll).toMatchObject({ completeness: 'partial', missingSources: ['bill-details'] });
    expect(janIncomeAll.records).toHaveLength(1); // 保留可读记录：工资

    // (3) 再导入仅表头：明细库被替换为空壳（hasOverride:true），两月汇总保留——汇总有金额而明细全缺。
    const headerOnly = applyYimuImport(full, await parseBillFile(yimuSampleCsv('yimu-header-only.csv', [])));
    await seed(headerOnly);
    expect(await queryAt('仅表头再导入·查1月4日', DATE)).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details'], records: [],
    });
    expect(await queryAt('仅表头再导入·查全部')).toMatchObject({
      completeness: 'partial', missingSources: ['bill-details'], records: [],
    });

    // (4) 保留检查：仅导入 2 月后单查 2 月 3 日仍完整；正常全量导入后查 1 月 7 日仍完整且零条。
    await seed(febOnly);
    expect(await queryAt('仅2月再导入·查2月3日', '2027-02-03')).toMatchObject({ completeness: 'complete' });
    await seed(full);
    expect(await queryAt('全量导入·查1月7日', '2027-01-07')).toMatchObject({ completeness: 'complete', records: [] });

    // eslint-disable-next-line no-console
    console.info('YIMU_PARTIAL_IMPORT_PACKET ' + JSON.stringify(packets));
  });
});