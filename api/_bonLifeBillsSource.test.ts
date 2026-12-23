import { createClient, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeTursoSchema } from './_tursoSchema.js';

// 双向对账（TEA-14558 一木只读范围）：网页原流程已把 18 元早餐存进网页原账本
// （bill-details / monthly-records），小工具 bills/transaction 查询读同一份账本——
// 同一账号、同一天，工具查询必须查到这笔早餐（此前读独立表查不到＝读错数据源对照）。
// 不往小工具独立表（bonlife:records:v1:bills:transaction）预填；一木样例的导入流程
// 验证见 src/utils/yimuImportReadonlyFlow.test.ts。

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));

const APPUIN = '3330000001';
const WX_UIN = '1000000000000000101';
const DATE = '2027-01-04';
const YEAR_MONTH = '2027-01';

let client: Client;

// 网页原账本里一笔 18 元早餐（与网页财务导入落库结构一致：date/category/subcategory/amount/account/tags/note）。
const BREAKFAST_ITEM = {
  date: `${DATE} 08:00:00`, category: '餐饮', subcategory: '早餐', amount: 18, account: '', tags: '', note: '',
};
const WEB_BILL_DETAILS = {
  tagStats: {},
  aggregates: { [YEAR_MONTH]: { income: 0, totalExpense: 18, periodicLife: 0, volatileLife: 0, consumption: 0, school: 0 } },
  expenseItems: { [YEAR_MONTH]: [BREAKFAST_ITEM] },
  incomeItems: {},
  hasOverride: true,
};
const WEB_MONTHLY_RECORDS = { records: [{ yearMonth: YEAR_MONTH, totalExpense: 18 }] };

describe('BonBills 原账本双向对账（小工具一端）', () => {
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

  it('网页已把 18 元早餐存进原账本，小工具 bills/transaction 查询读同一份账本，当天查得到', async () => {
    const { bonlifeQuery, toolSubject } = await import('./_bonLifeAgent.js');
    const { wxBindKey } = await import('./_bonfitBind.js');
    const { kv: storageKv } = await import('./_storage.js');
    const { readRecords } = await import('./_bonLifeRecords.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');

    const subject = toolSubject(APPUIN, WX_UIN)!;
    expect(subject).toBeTruthy();
    const accountId = 'b2'.repeat(16);
    await storageKv.set(wxBindKey(subject), {
      bindingId: '22222222-3333-4444-8555-666666666666', bonAccountId: accountId, status: 'active',
      boundAt: '2027-01-01T00:00:00.000Z', revokedAt: null, tool: 'bonlife',
      modules: ['fit', 'well', 'bills', 'clothes', 'log'], writeModules: ['fit', 'well', 'bills', 'clothes', 'log'],
      authVersion: 1, accountLabel: '合成账号',
    });

    // 模拟网页原流程经 api/sync.ts 落库后的云端状态：bill-details 与 monthly-records 里已有这笔早餐。
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await accountKv.set('bill-details', WEB_BILL_DETAILS);
      await accountKv.set('monthly-records', WEB_MONTHLY_RECORDS);
    });

    // 小工具一端：同一账号、同一天的 bills/transaction 查询。
    const res = await bonlifeQuery(subject, { module: 'bills', resource: 'transaction', date: DATE, timezone: 'Asia/Shanghai' });
    expect(res.status).toBe(200);
    const toolRecords = (res.body as { data: { records: Array<Record<string, string>> } }).data.records;

    // 对照：小工具独立表确实为空（未预填、不使用），网页原账本里确有这笔早餐。
    const toolTable = await runAccountRequest(() => {
      authorizeAccountScope(accountId);
      return readRecords(accountId, 'bills', 'transaction');
    });
    const webDetails = await runAccountRequest(() => {
      authorizeAccountScope(accountId);
      return accountKv.get<typeof WEB_BILL_DETAILS>('bill-details');
    });
    const webMonthly = await runAccountRequest(() => {
      authorizeAccountScope(accountId);
      return accountKv.get<typeof WEB_MONTHLY_RECORDS>('monthly-records');
    });

    // eslint-disable-next-line no-console
    console.info('BILLS_SOURCE_PACKET ' + JSON.stringify({
      date: DATE,
      webSaved: {
        billDetailsExpenseItems: webDetails?.expenseItems?.[YEAR_MONTH] ?? null,
        monthlyTotalExpense: webMonthly?.records?.[0]?.totalExpense ?? null,
      },
      toolQueryRecords: toolRecords,
      toolSeparateTableCount: toolTable.length,
    }));

    // 网页一端：原账本里确有这笔 18 元早餐（明细 + 月支出）。
    expect(webDetails?.expenseItems?.[YEAR_MONTH]).toHaveLength(1);
    expect(webDetails?.expenseItems?.[YEAR_MONTH]?.[0]).toMatchObject(BREAKFAST_ITEM);
    expect(webMonthly?.records?.[0]?.totalExpense).toBe(18);

    // 小工具一端：读同一份账本——当天查到这笔早餐，金额/分类/方向与网页一致。
    expect(toolTable).toHaveLength(0);
    expect(toolRecords).toHaveLength(1);
    expect(toolRecords[0]).toMatchObject({
      date: DATE, title: '早餐', direction: '支出', amount: '18', category: '餐饮',
    });
    expect(toolRecords[0].id).toMatch(/^blx[0-9a-f]{20}$/);
  });
});