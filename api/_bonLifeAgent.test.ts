import { createHash, randomBytes } from 'node:crypto';
import { createClient, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { initializeTursoSchema } from './_tursoSchema.js';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));

const passwordSalt = '00112233445566778899aabbccddeeff';
const passwordHash = 'a'.repeat(128);
const uinA = '1000000000000000042';
const uinB = '1000000000000000043';
const uinC = '1000000000000000044';
const APP_NEW = '3330000001';
const APP_OTHER = '3330000002';
const APP_LEGACY = '3324729002';
const NOW = new Date('2026-12-21T09:00:00.000Z');
let client: Client;

function account(username: string) {
  return {
    accountId: randomBytes(16).toString('hex'), username, passwordSalt, passwordHash,
    passwordAlgorithm: 'scrypt-v1' as const, createdAt: '2026-09-01T00:00:00.000Z',
  };
}

function version(user: ReturnType<typeof account>) {
  return createHash('sha256').update(JSON.stringify(['account:v3', user.accountId, user.username, user.passwordSalt, user.passwordHash])).digest('hex');
}

function request(method: string, body?: unknown, headers: Record<string, string> = {}, query: Record<string, string> = {}) {
  return {
    method, body, query,
    headers: { host: 'bills.test', origin: 'https://bills.test', 'content-type': 'application/json', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as VercelRequest;
}

function response() {
  const result = { status: 200, body: undefined as unknown, headers: {} as Record<string, string | number | string[]> };
  const res = {
    status(code: number) { result.status = code; return res; },
    json(body: unknown) { result.body = body; return res; },
    setHeader(name: string, value: string | number | readonly string[]) { result.headers[name] = value; return res; },
    end() { return res; },
  };
  return { res: res as unknown as VercelResponse, result };
}

async function call(endpoint: (req: VercelRequest, res: VercelResponse) => Promise<unknown>, req: VercelRequest) {
  const { res, result } = response();
  await endpoint(req, res);
  return result;
}

async function seed(user = account('bon-user')) {
  const storage = await import('./_storage.js');
  const token = randomBytes(32).toString('hex');
  await storage.kv.set(`auth:account:v2:${createHash('sha256').update(user.username).digest('hex')}`, user);
  await storage.kv.set(`auth:session:${createHash('sha256').update(token).digest('hex')}`, {
    kind: 'account', accountId: user.accountId, username: user.username, version: version(user),
    expiresAt: Date.now() + 86_400_000,
  });
  return { user, cookie: `bonbills-session=${token}` };
}

const secretKey = 'bfmt1_' + 'a'.repeat(64);

async function issueSite(cookie: string) {
  const bind = (await import('./_bonfitBindRoute.js')).default;
  const result = await call(bind, request('POST', { action: 'issue-site' }, { cookie }));
  expect(result.status).toBe(200);
  return (result.body as { code: string }).code;
}

// D.1 首审修正：测试签发移到测试替身——生产模块注册表恒空且无注册入口（运行代码
// 不可注册、默认拒绝，任何环境独立加载均无注册手段）；隔离签发只由本文件的 vi.mock
// 替身提供：形状与归属核验复用生产模块真实实现，签发方命中隔离测试方后再按同一
// 口径补完其余核验。替身只在本测试文件的模块图内生效，不进入运行源码与构建产物。
// 仅业务提交和旧授权升级的成功用例模拟签发。首次全站码确认始终使用微信实际报文。
const { ISOLATED_ISSUER } = vi.hoisted(() => ({ ISOLATED_ISSUER: 'isolated-test-issuer' }));

vi.mock('./_personalConfirmation.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./_personalConfirmation.js');
  const shapeValid = actual.proofShapeIsValid as (value: unknown) => boolean;
  const contentHash = actual.previewContentHash as
    (kind: 'bind' | 'action', record: object | null | undefined) => string;
  return {
    ...actual,
    // 替身自含核验（单跳）：形状与快照哈希复用生产模块纯函数，可信签发方仅由
    // 替身提供（生产注册表恒空、无注册入口）；检查次序与生产实现同口径。
    verifyPersonalConfirmation: (value: unknown, ctx: unknown) => {
      if (value === undefined || value === null) return { ok: false, reason: 'ABSENT' };
      if (!shapeValid(value)) return { ok: false, reason: 'MALFORMED' };
      const context = ctx as { action: string; subject: string; previewId: string; kind: 'bind' | 'action'; record: object | null; now: number };
      const proof = value as { issuer: string; action: string; subject: string; previewId: string; contentHash: string; expiresAt: number };
      if (proof.action !== context.action || proof.subject !== context.subject || proof.previewId !== context.previewId) {
        return { ok: false, reason: 'MISMATCH' };
      }
      if (proof.issuer !== ISOLATED_ISSUER) return { ok: false, reason: 'UNTRUSTED_ISSUER' };
      if (!context.record) return { ok: false, reason: 'MISMATCH' };
      const record = context.record as Record<string, unknown>;
      if (record.status !== 'pending') return { ok: false, reason: 'CONSUMED' };
      if (contentHash(context.kind, record) !== proof.contentHash) return { ok: false, reason: 'HASH' };
      const previewExpiry = typeof record.expiresAt === 'number' ? record.expiresAt : Number.NaN;
      if (!(proof.expiresAt > context.now) || !(proof.expiresAt <= previewExpiry)) return { ok: false, reason: 'EXPIRED' };
      return { ok: true };
    },
  };
});

async function isolatedConfirmationFor(action: string, params: Record<string, unknown>, wxUin: string, appuin: string): Promise<Record<string, unknown>> {
  if (action !== 'commit' && action !== 'bindConfirm') return params;
  const id = typeof params.id === 'string' ? params.id
    : typeof params.previewId === 'string' ? params.previewId : '';
  if (!id || 'confirmation' in params) return params;
  const { kv } = await import('./_storage.js');
  const { bonlifePreviewKey } = await import('./_bonfitBind.js');
  const { bindPreviewKey, toolSubject } = await import('./_bonLifeAgent.js');
  const { previewContentHash } = await import('./_personalConfirmation.js');
  const kind = action === 'bindConfirm' ? 'bind' as const : 'action' as const;
  const record = await kv.get<Record<string, unknown>>(
    action === 'bindConfirm' ? bindPreviewKey(id) : bonlifePreviewKey(id));
  if (action === 'bindConfirm' && record?.mode !== 'reuse') return params;
  const expiresAt = record && typeof record.expiresAt === 'number' ? record.expiresAt : Date.now() + 60_000;
  // 预览不存在时仍附结构有效证明：调用按既有 EXPIRED 等拒绝路径退出，
  // 原拒绝语义不变；证明内容与快照一致由业务函数核验点复核。
  return { ...params, confirmation: {
    issuer: ISOLATED_ISSUER, action: action as 'commit' | 'bindConfirm',
    subject: toolSubject(appuin, wxUin) ?? '', previewId: id,
    contentHash: previewContentHash(kind, record ?? {}),
    issuedAt: Date.now(), expiresAt: Math.min(Date.now() + 60_000, expiresAt),
  } };
}

async function callAgent(action: string, params: Record<string, unknown>, options: { wxUin: string; appuin?: string; bodyExtra?: Record<string, unknown>; bodyChange?: Record<string, unknown>; noConfirmation?: boolean }) {
  const auth = (await import('./auth.js')).default;
  const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
  const appuin = options.appuin ?? APP_NEW;
  // noConfirmation 直接对传入的 params 签名，不补测试证明。
  const sentParams = options.noConfirmation ? params
    : await isolatedConfirmationFor(action, params, options.wxUin, appuin);
  const body = { action, appuin, params: sentParams, ...(options.bodyExtra ?? {}) };
  const token = signBonfitIdentity(secretKey, options.wxUin, body, Math.floor(Date.now() / 1000))!;
  const sent = { ...body, ...(options.bodyChange ?? {}) };
  return call(auth, request('POST', sent, { 'x-bonfit-identity': token }, { app: 'bonlife-agent' }));
}

async function bindSite(wxUin: string, cookie: string, appuin = APP_NEW) {
  const code = await issueSite(cookie);
  const preview = await callAgent('bindPreview', { code }, { wxUin, appuin });
  expect(preview.status).toBe(200);
  const id = ((preview.body as { data: { id: string } }).data).id;
  const confirm = await callAgent('bindConfirm', { id }, { wxUin, appuin });
  expect(confirm.status).toBe(200);
  return id;
}

function task(id: string, projectId: string, title: string, extra: Record<string, unknown> = {}) {
  return { id, projectId, title, status: 0, ...extra };
}

interface TickState {
  projects: Array<{ id: string; name: string }>;
  inbox: { project: { id: string; name: string }; tasks: Array<Record<string, unknown>> };
  tasksByProject: Record<string, Array<Record<string, unknown>>>;
  created: Array<Record<string, unknown>>;
  writes: Array<{ method: string; path: string }>;
  // 上游 GET 读计数（军师 R5：逐例读写次数按实测报告）。fail/failAfterWrites 注入的失败
  // 响应在计数前返回，不计入。
  reads: Array<{ method: string; path: string }>;
  fail?: { path: string; status: number; body?: string };
  failWrite?: { taskId: string; status: number };
  failAfterWrites?: { count: number; path: string; status: number; body?: string };
  // 任务写入后的测试钩子（可选）：用于在确认中途模拟外部状态切换。
  onTaskWrite?: (taskId: string) => void | Promise<void>;
  // 单条任务回读前的测试钩子（可选）：在提交阶段首次单条核验的回读返回前触发，
  // 用于注入外部隐藏/删除——核验读到注入后的上游状态。
  onTaskGet?: (taskId: string) => void | Promise<void>;
}

const tickStates = new Map<string, TickState>();

function makeTickState(): TickState {
  return {
    projects: [{ id: 'p1', name: '清单1' }, { id: 'p2', name: '清单2' }],
    inbox: { project: { id: 'inbox', name: '收件箱' }, tasks: [task('U', 'inbox', '未排期待办', { tags: ['验收'] })] },
    tasksByProject: {
      p1: [task('S', 'p1', '今日排期待办', { startDate: '2027-01-04T01:00:00.000+0000', dueDate: '2027-01-04T02:00:00.000+0000' }),
        task('C', 'p1', '已完成待办', { status: 2, completedTime: '2027-01-04T03:00:00.000+0000' })],
      p2: [],
    },
    created: [],
    writes: [],
    reads: [],
  };
}

function findTask(state: TickState, projectId: string, taskId: string) {
  const list = projectId === 'inbox' ? state.inbox.tasks : state.tasksByProject[projectId] ?? [];
  return list.find(item => item.id === taskId);
}

// C.1 补测固化：tasksByProject 条目为 Record<string, unknown>，直接 (item.tags ?? [])
// 的 filter/spread 会产生 TS2339/TS2488——这里把 tags 收窄为 string[] 再操作。
const liveTags = (item: Record<string, unknown>) => (Array.isArray(item.tags) ? item.tags : []) as string[];
const unhideTags = (item: Record<string, unknown>) => {
  item.tags = liveTags(item).filter(tag => tag !== 'hidden' && tag !== 'bon-hidden');
};

function installFetch() {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const token = (init?.headers as Record<string, string>)?.Authorization?.replace('Bearer ', '') ?? '';
    const state = tickStates.get(token);
    if (!state) return new Response('unknown token', { status: 401 });
    const path = url.pathname.replace(/^\/open\/v1/, '');
    if (state.fail && path === state.fail.path) return new Response(state.fail.body ?? 'down', { status: state.fail.status });
    if (state.failAfterWrites && state.writes.length >= state.failAfterWrites.count && path === state.failAfterWrites.path) {
      return new Response(state.failAfterWrites.body ?? 'down', { status: state.failAfterWrites.status });
    }
    const method = init?.method ?? 'GET';
    if (method === 'GET') state.reads.push({ method, path });
    if (method !== 'GET' && !(method === 'POST' && ['/task/filter', '/task/completed', '/preference'].includes(path))) {
      state.writes.push({ method, path });
    }
    if (method === 'GET' && path === '/tag') return Response.json([]);
    if (method === 'GET' && path === '/project') return Response.json(state.projects);
    if (method === 'POST' && path === '/task/filter') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { projectIds?: string[]; status?: number[] };
      const statuses = body.status ?? [];
      const all = [...state.inbox.tasks, ...Object.values(state.tasksByProject).flat()];
      return Response.json(all.filter(item => statuses.includes(Number(item.status ?? 0))
        && (!body.projectIds || body.projectIds.includes(String(item.projectId)))));
    }
    if (method === 'GET' && path === '/project/inbox/data') return Response.json(state.inbox);
    if (method === 'GET' && /^\/project\/[^/]+\/data$/.test(path)) {
      const id = decodeURIComponent(path.split('/')[2]);
      if (id === 'inbox') return Response.json(state.inbox);
      if (!state.projects.some(project => project.id === id)) return new Response('missing', { status: 404 });
      const project = state.projects.find(item => item.id === id)!;
      return Response.json({ project, tasks: state.tasksByProject[id] ?? [] });
    }
    if (method === 'GET' && /^\/project\/[^/]+\/task\/[^/]+$/.test(path)) {
      const [, , projectId, , taskId] = path.split('/').map(decodeURIComponent);
      await state.onTaskGet?.(taskId);
      const found = findTask(state, projectId, taskId);
      return found ? Response.json(found) : new Response('missing', { status: 404 });
    }
    if (method === 'POST' && path === '/task') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const created = { timeZone: 'Asia/Shanghai', isAllDay: false, ...body, id: `new-${state.created.length + 1}`, status: 0 };
      state.created.push(created);
      const projectId = String(body.projectId);
      if (projectId === 'inbox') state.inbox.tasks.push(created);
      else {
        if (!state.projects.some(project => project.id === projectId)) return new Response('missing', { status: 404 });
        (state.tasksByProject[projectId] ??= []).push(created);
      }
      return Response.json(created);
    }
    if (method === 'POST' && path === '/task/completed') return Response.json([]);
    if (method === 'POST' && path === '/preference') return Response.json({ timeZone: 'Asia/Shanghai' });
    if (method === 'POST' && /^\/task\/[^/]+$/.test(path)) {
      const taskId = decodeURIComponent(path.split('/')[2]);
      if (state.failWrite?.taskId === taskId) return new Response('write down', { status: state.failWrite.status });
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      for (const list of [state.inbox.tasks, ...Object.values(state.tasksByProject)]) {
        const index = list.findIndex(item => item.id === taskId);
        if (index >= 0) {
          const next = { ...list[index], ...body, id: taskId };
          list[index] = next;
          await state.onTaskWrite?.(taskId);
          return Response.json(next);
        }
      }
      return new Response('missing', { status: 404 });
    }
    if (method === 'DELETE' && /^\/project\/[^/]+\/task\/[^/]+$/.test(path)) {
      const taskId = decodeURIComponent(path.split('/')[4]);
      for (const list of [state.inbox.tasks, ...Object.values(state.tasksByProject)]) {
        const index = list.findIndex(item => item.id === taskId);
        if (index >= 0) { list.splice(index, 1); return new Response(null, { status: 204 }); }
      }
      return new Response('missing', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  });
}

async function attachConnection(accountId: string, token: string) {
  const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
  const { kv: accountKv } = await import('./_accountKv.js');
  const { encryptTickTickToken, TICKTICK_CONNECTION_KEY } = await import('./_ticktickTrips.js');
  await runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    await accountKv.set(TICKTICK_CONNECTION_KEY, {
      encryptedToken: encryptTickTickToken(token, 'synthetic-sync-secret'),
      projectId: 'p1', templateRootId: 'root', timeZone: 'Asia/Shanghai', connectedAt: '2026-12-01T00:00:00.000Z',
    });
  });
}

beforeEach(async () => {
  vi.resetModules();
  tickStates.clear();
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
  vi.stubEnv('BONFIT_MINITOOL_SECRET', secretKey);
  vi.stubEnv('BONFIT_LEGACY_TOOL_APPUIN', APP_LEGACY);
  vi.stubEnv('RENDER', '');
  installFetch();
});

afterEach(() => {
  client.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('BonLife 全站绑定', () => {
  it('首次绑定只接受微信签名的本工具本人确认，预览不耗码，重复确认不重复绑定', async () => {
    const a = await seed(account('site-d1'));
    const code = await issueSite(a.cookie);
    const preview = await callAgent('bindPreview', { code }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    const { kv } = await import('./_storage.js');
    const { bindPreviewKey, toolSubject } = await import('./_bonLifeAgent.js');
    const bindKey = `auth:wx-bind:v1:mt:${APP_NEW}:${uinA}`;
    const { readSiteBindCode } = await import('./_bonfitBind.js');
    const unbound = await callAgent('status', {}, { wxUin: uinA });
    expect(unbound.body).toMatchObject({ data: { connected: false } });
    // 预览号不是凭据。其他微信、其他工具、篡改过的签名正文或 PA 身份均不能绑定。
    for (const options of [{ wxUin: uinB }, { wxUin: uinA, appuin: APP_OTHER }]) {
      const wrong = await callAgent('bindConfirm', { id }, { ...options, noConfirmation: true });
      expect(wrong.status).toBe(400);
      expect(JSON.stringify(wrong.body)).not.toContain(a.user.accountId);
    }
    const tampered = await callAgent('status', {}, {
      wxUin: uinA, bodyChange: { action: 'bindConfirm', params: { id } },
    });
    expect(tampered.status).toBe(401);
    const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
    const auth = (await import('./auth.js')).default;
    const body = { action: 'bindConfirm', appuin: APP_NEW, params: { id } };
    const agentSecret = randomBytes(32).toString('hex');
    vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', agentSecret);
    const agentToken = signBonfitIdentity(agentSecret, uinA, body, Math.floor(Date.now() / 1000))!;
    const agentCall = await call(auth, request('POST', body, { 'x-bonfit-identity': agentToken }, { app: 'bonlife-agent' }));
    expect(agentCall.status).toBe(401);
    const alias = await callAgent('bindConfirm', { previewId: id }, { wxUin: uinA, noConfirmation: true });
    expect(alias.status).toBe(403);
    expect((alias.body as { error: { code: string } }).error.code).toBe('PERSONAL_CONFIRMATION');
    // 自报同意字段不能替代独立证明；不可信签发方自签证明同样拒绝。
    const selfClaimed = await callAgent('bindConfirm', { id, agreed: true, confirmed: '本人点击' }, { wxUin: uinA, noConfirmation: true });
    expect(selfClaimed.status).toBe(403);
    const { previewContentHash } = await import('./_personalConfirmation.js');
    const forged = {
      issuer: 'rogue-issuer', action: 'bindConfirm' as const,
      subject: toolSubject(APP_NEW, uinA) ?? '', previewId: id,
      contentHash: previewContentHash('bind', {}), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
    };
    const rogue = await callAgent('bindConfirm', { id, confirmation: forged }, { wxUin: uinA });
    expect(rogue.status).toBe(403);
    expect((rogue.body as { error: { code: string } }).error.code).toBe('PERSONAL_CONFIRMATION');
    expect(JSON.stringify(rogue.body)).not.toContain(id);
    // 零授权变化、零预览消费（全站码未消耗——绑定事务未到达）。
    expect(await kv.get(bindKey)).toBeFalsy();
    expect((await kv.get<{ status: string }>(bindPreviewKey(id)))?.status).toBe('pending');
    expect(await readSiteBindCode(code)).toMatchObject({ bonAccountId: a.user.accountId });
    // 与微信 OpenAPI 一致，确认请求只有 id，已验签正文包含动作和小工具身份。
    const confirmed = await callAgent('bindConfirm', { id }, { wxUin: uinA });
    expect(confirmed.status).toBe(200);
    expect(await readSiteBindCode(code)).toBeNull();
    expect((confirmed.body as { data: { connected: boolean } }).data.connected).toBe(true);
    expect(await kv.get(bindKey)).toMatchObject({ status: 'active', bonAccountId: a.user.accountId });
    const repeat = await callAgent('bindConfirm', { id }, { wxUin: uinA });
    expect((repeat.body as { data: { connected: boolean; idempotent?: boolean } }).data)
      .toMatchObject({ connected: true, idempotent: true });
    // 查询不受门禁影响（无需证明）。
    const status = await callAgent('status', {}, { wxUin: uinA });
    expect(status.status).toBe(200);
  });

  it('同一全站码生成两份预览，只能兑换一次，同预览并发确认得到同一绑定', async () => {
    const a = await seed(account('bind-once'));
    const code = await issueSite(a.cookie);
    const first = await callAgent('bindPreview', { code }, { wxUin: uinA });
    const other = await callAgent('bindPreview', { code }, { wxUin: uinB });
    const id = (first.body as { data: { id: string } }).data.id;
    const otherId = (other.body as { data: { id: string } }).data.id;
    const replies = await Promise.all([1, 2].map(() =>
      callAgent('bindConfirm', { id }, { wxUin: uinA, noConfirmation: true })));
    expect(replies.map(r => r.status)).toEqual([200, 200]);
    expect(replies.filter(r => (r.body as { data: { idempotent?: boolean } }).data.idempotent)).toHaveLength(1);
    const second = await callAgent('bindConfirm', { id: otherId }, { wxUin: uinB, noConfirmation: true });
    expect(second.status).toBe(400);
    expect((await callAgent('status', {}, { wxUin: uinB })).body).toMatchObject({ data: { connected: false } });
    expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { connected: true } });
  });

  it('预览不延长全站码有效期，到期时确认不产生绑定', async () => {
    const a = await seed(account('bind-expired'));
    const { issueSiteBindCode, BIND_CODE_TTL_SECONDS } = await import('./_bonfitBind.js');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { code, expiresAt } = await issueSiteBindCode(a.user.accountId, 'b***d', now - BIND_CODE_TTL_SECONDS * 1000 + 5000);
      const preview = await callAgent('bindPreview', { code }, { wxUin: uinA });
      const data = (preview.body as { data: { id: string; expiresAt: number } }).data;
      expect(data.expiresAt).toBe(Date.parse(expiresAt));
      clock.mockReturnValue(data.expiresAt);
      const confirm = await callAgent('bindConfirm', { id: data.id }, { wxUin: uinA, noConfirmation: true });
      expect(confirm.body).toMatchObject({ ok: false, error: { code: 'EXPIRED' } });
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { connected: false } });
    } finally {
      clock.mockRestore();
    }
  });

  it('全站码绑定、重开免码、错工具隔离且旧 BonFit 绑定不变', async () => {
    const a = await seed(account('site-a'));
    const b = await seed(account('site-b'));
    const codeA = await issueSite(a.cookie);
    const previewA = await callAgent('bindPreview', { code: codeA }, { wxUin: uinA });
    expect(previewA.status).toBe(200);
    expect(previewA.body).toMatchObject({ data: {
      account: 's***a', expiresAt: expect.any(Number),
      modules: expect.arrayContaining([expect.objectContaining({ name: 'BonFit', read: true, write: true }),
        expect.objectContaining({ name: 'DoneList', read: true, write: true })]),
    } });
    const previewId = (previewA.body as { data: { id: string } }).data.id;
    const confirmA = await callAgent('bindConfirm', { id: previewId }, { wxUin: uinA });
    expect(confirmA.body).toEqual({ ok: true, data: { connected: true } });
    const reopen = await callAgent('status', {}, { wxUin: uinA });
    expect(reopen.status).toBe(200);
    const statusData = (reopen.body as { data: { scope: string; connected: boolean; account: string; permissions: Record<string, { read: boolean; write: boolean }> } }).data;
    expect(statusData.connected).toBe(true);
    expect(statusData.scope).toMatch(/^bl1_[a-f0-9]{32}$/);
    expect(statusData.account).toBe('s***a');
    expect(statusData.permissions.fit).toEqual({ read: true, write: true });
    expect(statusData.permissions.done).toEqual({ read: true, write: true });
    expect(statusData.permissions.orche).toEqual({ read: true, write: true });
    expect(JSON.stringify(reopen.body)).not.toContain(uinA);
    expect(JSON.stringify(reopen.body)).not.toContain(a.user.accountId);

    const otherTool = await callAgent('status', {}, { wxUin: uinA, appuin: APP_OTHER });
    expect((otherTool.body as { data: { connected: boolean } }).data.connected).toBe(false);
    expect((await callAgent('query', { module: 'done', resource: 'pending' }, { wxUin: uinA, appuin: APP_OTHER })).status).toBe(403);

    const repeat = await callAgent('bindConfirm', { id: previewId }, { wxUin: uinA });
    expect(repeat.status).toBe(200);
    expect((repeat.body as { data: { connected: boolean; idempotent?: boolean } }).data).toMatchObject({ connected: true, idempotent: true });
    const { kv } = await import('./_storage.js');
    expect(await kv.get(`auth:wx-bind:v1:mt:${APP_NEW}:${uinA}`)).toMatchObject({ status: 'active', bonAccountId: a.user.accountId });
    const bindRoute = (await import('./_bonfitBindRoute.js')).default;
    const listed = await call(bindRoute, request('GET', undefined, { cookie: a.cookie }));
    expect(listed.status).toBe(200);
    const listedRows = (listed.body as { bindings: Array<Record<string, unknown>> }).bindings;
    expect(listedRows).toHaveLength(1);
    expect(listedRows[0]).toMatchObject({
      status: 'active', tool: 'bonlife', accountLabel: 's***a', writeModules: expect.arrayContaining(['done', 'orche', 'fit', 'well', 'bills', 'clothes', 'log']),
      modules: expect.arrayContaining(['fit', 'done', 'orche']),
    });
    expect(JSON.stringify(listed.body)).not.toContain(uinA);
    expect(JSON.stringify(listed.body)).not.toContain(a.user.accountId);

    const wrong = await callAgent('bindPreview', { code: codeA }, { wxUin: uinB });
    expect(wrong.status).toBe(400);
    expect((wrong.body as { error: { code: string } }).error.code).toBe('INVALID');
    await bindSite(uinB, b.cookie);
    const bBinding = await kv.get<{ bonAccountId: string }>(`auth:wx-bind:v1:mt:${APP_NEW}:${uinB}`);
    expect(bBinding?.bonAccountId).toBe(b.user.accountId);

    const legacySubject = `mt:${APP_LEGACY}:${uinC}`;
    await kv.set(`auth:wx-bind:v1:${legacySubject}`, {
      bindingId: 'legacy-binding-1', bonAccountId: a.user.accountId, status: 'active',
      boundAt: '2026-12-20T00:00:00.000Z', revokedAt: null,
    });
    const legacyStatus = await callAgent('status', {}, { wxUin: uinC });
    expect(legacyStatus.body).toMatchObject({ data: { connected: false, canReuse: true } });
    const reusePreview = await callAgent('bindPreview', { reuse: true }, { wxUin: uinC });
    expect(reusePreview.status).toBe(200);
    const reuseId = (reusePreview.body as { data: { id: string; mode: string } }).data;
    expect(reuseId.mode).toBe('reuse');
    const upgrade = await callAgent('bindConfirm', { id: reuseId.id }, { wxUin: uinC, noConfirmation: true });
    expect(upgrade.status).toBe(403);
    expect(await kv.get(`auth:wx-bind:v1:mt:${APP_NEW}:${uinC}`)).toBeFalsy();
    const reuseConfirm = await callAgent('bindConfirm', { id: reuseId.id }, { wxUin: uinC });
    expect(reuseConfirm.status).toBe(200);
    expect(await kv.get(`auth:wx-bind:v1:${legacySubject}`)).toMatchObject({ status: 'active', bindingId: 'legacy-binding-1' });
    expect(await kv.get(`auth:wx-bind:v1:mt:${APP_NEW}:${uinC}`)).toMatchObject({ status: 'active', tool: 'bonlife' });
    expect((await callAgent('query', { module: 'done', resource: 'pending' }, { wxUin: uinC, appuin: APP_LEGACY })).status).toBe(403);
  });

  it('撤销提升授权版本并拒绝旧预览，旧码/错字段/伪造身份不能使用', async () => {
    const a = await seed(account('revoke-a'));
    const previewId = await bindSite(uinA, a.cookie);
    const { kv } = await import('./_storage.js');
    const binding = await kv.get<{ bindingId: string }>(`auth:wx-bind:v1:mt:${APP_NEW}:${uinA}`);
    const bind = (await import('./_bonfitBindRoute.js')).default;
    const revoked = await call(bind, request('POST', { action: 'revoke', bindingId: binding!.bindingId }, { cookie: a.cookie }));
    expect(revoked.status).toBe(200);
    const after = await kv.get<{ status: string; authVersion: number }>(`auth:wx-bind:v1:mt:${APP_NEW}:${uinA}`);
    expect(after).toMatchObject({ status: 'revoked', authVersion: 2 });
    const status = await callAgent('status', {}, { wxUin: uinA });
    expect((status.body as { data: { connected: boolean } }).data.connected).toBe(false);
    const oldPreview = await callAgent('bindConfirm', { id: previewId }, { wxUin: uinA });
    expect(oldPreview.status).toBe(400);

    const b = await seed(account('revoke-b'));
    const code = await issueSite(b.cookie);
    const forged = await callAgent('bindPreview', { code }, { wxUin: uinB, bodyChange: { appuin: APP_OTHER } });
    expect(forged.status).toBe(401);
    const extra = await callAgent('bindPreview', { code, wx_uin: uinA }, { wxUin: uinB });
    expect(extra.status).toBe(400);
    const wrongApp = await callAgent('status', {}, { wxUin: uinB, appuin: '0' });
    expect(wrongApp.status).toBe(403);
  });
});

describe('BonLife 查询与来源', () => {
  it('运动和待办按账号隔离；未排期保留、已完成排除；来源失败报未查全', async () => {
    const a = await seed(account('query-a'));
    const b = await seed(account('query-b'));
    await bindSite(uinA, a.cookie);
    await bindSite(uinB, b.cookie);
    const stateA = makeTickState();
    const stateB = makeTickState();
    stateB.inbox.tasks = [task('UB', 'inbox', 'B账号待办')];
    stateB.tasksByProject = { p1: [task('SB', 'p1', 'B账号排期')], p2: [] };
    tickStates.set('token-a', stateA);
    tickStates.set('token-b', stateB);
    await attachConnection(a.user.accountId, 'token-a');
    await attachConnection(b.user.accountId, 'token-b');

    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { LIFE_TRAINING_ENTRIES_KEY } = await import('./_bonLife.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(a.user.accountId);
      await accountKv.hset(LIFE_TRAINING_ENTRIES_KEY, { 'training:2027-01-04': {
        text: '', revision: 'r1', training: { plan: '游泳', projects: ['游泳'], effort: 'normal', completed: true, mode: 'manual' },
      } });
    });
    await runAccountRequest(async () => {
      authorizeAccountScope(b.user.accountId);
      await accountKv.hset(LIFE_TRAINING_ENTRIES_KEY, { 'training:2027-01-04': {
        text: '', revision: 'r1', training: { plan: '跑步', projects: ['跑步'], effort: 'normal', completed: true, mode: 'manual' },
      } });
    });
    const fitA = await callAgent('query', { module: 'fit', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(fitA.status).toBe(200);
    expect(fitA.body).toMatchObject({ ok: true, data: { completeness: 'complete', records: [
      { date: '2027-01-04', projects: ['游泳'], completed: true, rest: false },
    ] } });
    expect(JSON.stringify(fitA.body)).not.toContain('跑步');
    const fitB = await callAgent('query', { module: 'fit', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinB });
    expect(JSON.stringify(fitB.body)).toContain('跑步');
    expect(JSON.stringify(fitB.body)).not.toContain('游泳');

    const doneA = await callAgent('query', { module: 'done', resource: 'pending', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(doneA.status).toBe(200);
    const dataA = (doneA.body as { data: { completeness: string; records: Array<{ id: string; title: string; date: string | null }>; scope: string } }).data;
    expect(dataA.completeness).toBe('complete');
    expect(dataA.records.map(item => item.id).sort()).toEqual(['S', 'U']);
    expect(dataA.records.find(item => item.id === 'U')?.date).toBeNull();
    expect(dataA.records.find(item => item.id === 'S')?.date).toBe('2027-01-04');
    expect(JSON.stringify(doneA.body)).not.toContain('B账号');
    expect(dataA.scope).toBe((await callAgent('status', {}, { wxUin: uinA }) as { body: { data: { scope: string } } }).body.data.scope);
    const doneB = await callAgent('query', { module: 'done', resource: 'pending', timezone: 'Asia/Shanghai' }, { wxUin: uinB });
    expect((doneB.body as { data: { records: Array<{ id: string }> } }).data.records.map(item => item.id).sort()).toEqual(['SB', 'UB']);

    stateA.fail = { path: '/project/inbox/data', status: 503 };
    const inboxFail = await callAgent('query', { module: 'done', resource: 'pending' }, { wxUin: uinA });
    expect(inboxFail.status).toBe(503);
    expect((inboxFail.body as { error: { code: string } }).error.code).toBe('SOURCE_INCOMPLETE');
    stateA.fail = { path: '/project/p1/data', status: 503 };
    const projectFail = await callAgent('query', { module: 'done', resource: 'pending' }, { wxUin: uinA });
    expect(projectFail.status).toBe(503);
    stateA.fail = undefined;
    const recovered = await callAgent('query', { module: 'done', resource: 'pending' }, { wxUin: uinA });
    expect((recovered.body as { data: { records: unknown[] } }).data.records).toHaveLength(2);

    const c = await seed(account('query-c'));
    await bindSite(uinC, c.cookie);
    const unconnected = await callAgent('query', { module: 'done', resource: 'pending' }, { wxUin: uinC });
    expect(unconnected.status).toBe(200);
    expect(unconnected.body).toMatchObject({ ok: true, data: { completeness: 'unconnected', records: [] } });
  });
});

describe('BonLife 待办预览与保存事务', () => {
  // 微信内确认（bon 决定·队长 10:58·和 BonFit/TEA-14564 同一机制）：新增待办 commit 的确认链＝
  // 微信已验签小工具主体＋服务端预览＋原子 claim（只消费一次），不再要求 D.1 独立证明。
  // 本人确认恰好执行一次并有上游实收；重复零新增；取消/原号查结果保留；服务身份（非 miniTool）
  // 在路由层被拒——不能凭服务身份加 id 直接写。
  it('微信内确认：新增待办 commit 经 miniTool＋预览＋原子 claim 上游实收仅写一次，重复零新增，取消与结果查询保留，服务身份被拒', async () => {
    const a = await seed(account('write-wechat-confirm'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const previewAdd = async (title: string) => {
      const result = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title, date: null } }, { wxUin: uinA });
      expect(result.status).toBe(200);
      return (result.body as { data: { id: string } }).data.id;
    };
    const id = await previewAdd('微信内确认新增待办');
    expect(state.created).toHaveLength(0); // 预览不写上游
    // 本人确认（微信小工具签名纯 id，无独立证明）→ 恰好执行一次，上游实收（任务创建）。
    const confirmed = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ ok: true, data: { state: 'completed' } });
    expect(state.created).toHaveLength(1);
    // 重放零新增（原子 claim 只消费一次）。
    const repeat = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(repeat.body).toMatchObject({ data: { state: 'completed' } });
    expect(state.created).toHaveLength(1);
    // 取消保留：新预览取消成功、零写入。
    const cancelId = await previewAdd('微信内确认取消保留');
    const cancelled = await callAgent('cancel', { id: cancelId }, { wxUin: uinA });
    expect(cancelled.body).toMatchObject({ ok: true, data: { state: 'cancelled' } });
    expect(state.created).toHaveLength(1);
    // 原号查结果与查询保留。
    expect((await callAgent('result', { id }, { wxUin: uinA })).status).toBe(200);
    expect((await callAgent('query', { module: 'done', resource: 'pending' }, { wxUin: uinA })).status).toBe(200);
    // 服务身份（PA/agent 密钥，非 miniTool）commit 在路由层被拒——不能凭服务身份加 id 直接写。
    const agentPreviewId = await previewAdd('微信内确认服务身份');
    const agentSecret = randomBytes(32).toString('hex');
    vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', agentSecret);
    const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
    const agentBody = { action: 'commit', appuin: APP_NEW, params: { id: agentPreviewId } };
    const agentToken = signBonfitIdentity(agentSecret, uinA, agentBody, Math.floor(Date.now() / 1000))!;
    const agentCommit = await call((await import('./auth.js')).default, request('POST', agentBody, { 'x-bonfit-identity': agentToken }, { app: 'bonlife-agent' }));
    expect(agentCommit.status).toBe(401);
    expect(state.created).toHaveLength(1); // 服务身份零写入
  });

  // 军师首审退回 1（日期不一致仍报成功）：回读实际日期按原待办查询时区口径 taskLocalDate
  // 核对，错位（含不设日期）不得报完成。模拟 TickTick 回读把起止错后一天。
  it('微信内确认：新增待办回读日期错位不报完成，原号查询仍待核实，创建仅一次', async () => {
    const a = await seed(account('write-date-mismatch'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let gets = 0;
    state.onTaskGet = async (taskId: string) => {
      gets += 1;
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (item) { item.startDate = '2027-01-05T00:00:00.000+0800'; item.dueDate = '2027-01-05T00:00:00.000+0800'; }
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '日期错位待办', date: '2027-01-04' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
      // 回读日期（1 月 5 日）与预览（1 月 4 日）不一致——不得报完成，转待核实。
      expect(commit.body).toMatchObject({ data: { state: 'pending' } });
      expect((commit.body as { data: { result?: { code?: string } } }).data.result?.code).toBe('PENDING_VERIFY');
      expect(state.created).toHaveLength(1); // 上游写 1 次（创建仅一次）
      expect(gets).toBeGreaterThanOrEqual(1); // 回读发生（上游读 ≥1）
      // 原号查询：仍读到错位日期——继续待核实、不报完成、不再创建。
      const result = await callAgent('result', { id }, { wxUin: uinA });
      expect(result.body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      // 待查标记保留（重开 status 可找回原操作号）。
      const status = await callAgent('status', {}, { wxUin: uinA });
      expect(status.body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师首审退回 2（首次回读失败后无法核实）：保留原操作号，恢复后原号只读核实，
  // 一致才完成并清待查标记；重复查询/提交不再创建。
  it('微信内确认：新增待办首读失败后原号可核实完成，重复查询提交不再创建', async () => {
    const a = await seed(account('write-first-read-fail'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let gets = 0;
    state.onTaskGet = async () => { gets += 1; };
    // 首次回读失败：创建已返回任务号（new-1），读取该任务 503。
    state.fail = { path: '/project/p1/task/new-1', status: 503 };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '首读失败待办', date: null } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
      // 首读失败——转待核实（不报完成），创建已发生（上游写 1 次）。
      expect(commit.body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      expect(gets).toBe(0); // 失败的回读未成功返回（503 早退，不计成功回读）
      // 重开 status 保留原操作号（修复前缺失）。
      const statusPending = await callAgent('status', {}, { wxUin: uinA });
      expect(statusPending.body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      // 重复提交不再创建（预览已非 pending）。
      const repeatCommit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
      expect(repeatCommit.body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      // 恢复后原号查询：只读核实任务（上游读 ≥1），内容一致才完成并清待查标记。
      state.fail = undefined;
      const result = await callAgent('result', { id }, { wxUin: uinA });
      expect(result.body).toMatchObject({ data: { state: 'completed' } });
      expect(gets).toBeGreaterThanOrEqual(1); // 原号查询确实回读原任务
      expect(state.created).toHaveLength(1); // 核实不创建
      // 待查标记已清（status 不再挂待查操作）。
      const statusAfter = await callAgent('status', {}, { wxUin: uinA });
      expect((statusAfter.body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      // 重复查询不重复创建、仍报完成。
      const resultAgain = await callAgent('result', { id }, { wxUin: uinA });
      expect(resultAgain.body).toMatchObject({ data: { state: 'completed' } });
      expect(state.created).toHaveLength(1);
    } finally {
      state.fail = undefined;
      state.onTaskGet = undefined;
    }
  });

  // 军师复审退回 1（查旧单挤掉新单待查号）：待查标记单槽按绑定，commit 时挂号；原号查询
  // 不重挂、清标记只清本单——查/清旧单 A 不丢新单 B，重开能按 B 原号核实，重复查询零新增。
  it('微信内确认：先后新增 A/B 首读均失败，查清 A 不丢 B 待查号，重开按 B 原号核实，共创建 2 次无重复', async () => {
    const a = await seed(account('write-pending-evict'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const pendingIds = async () => ((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperations: Array<{ id: string }> } }).data.pendingOperations.map(item => item.id);
    try {
      // 新增 A：首读 503 → 待核实、挂 A。
      state.fail = { path: '/project/p1/task/new-1', status: 503 };
      const previewA = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: 'A 待办', date: null } }, { wxUin: uinA });
      expect(previewA.status).toBe(200);
      const idA = (previewA.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id: idA }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      expect(await pendingIds()).toEqual([idA]);
      // 新增 B：首读 503 → 待核实、挂 B（单槽，B 覆盖 A——既有行为）。上游共创建 2 次。
      state.fail = { path: '/project/p1/task/new-2', status: 503 };
      const previewB = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: 'B 待办', date: null } }, { wxUin: uinA });
      expect(previewB.status).toBe(200);
      const idB = (previewB.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id: idB }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(2);
      expect(await pendingIds()).toEqual(expect.arrayContaining([idA, idB]));
      state.fail = { path: '/project/p1/task/new-1', status: 503 };
      expect((await callAgent('result', { id: idA }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect(await pendingIds()).toEqual(expect.arrayContaining([idA, idB]));
      // A 恢复并核实、收讫 A——不丢 B（清标记只清本单）。
      state.fail = undefined;
      expect((await callAgent('result', { id: idA }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect((await callAgent('ackResult', { id: idA }, { wxUin: uinA })).body).toMatchObject({ data: { id: idA, state: 'acked' } });
      expect(await pendingIds()).toEqual([idB]);
      // 重开能按 B 原号核实完成并清号。
      expect((await callAgent('result', { id: idB }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect((await callAgent('ackResult', { id: idB }, { wxUin: uinA })).body).toMatchObject({ data: { id: idB, state: 'acked' } });
      expect(await pendingIds()).toEqual([]);
      // 重复查询零新增、不再创建。
      expect((await callAgent('result', { id: idA }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect((await callAgent('result', { id: idB }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(state.created).toHaveLength(2);
    } finally {
      state.fail = undefined;
    }
  });

  // 军师复审退回 2（无法解析的日期被当成不设日期）·直接首读：dueDate 不可解析 ≠ 无日期，
  // 不得报完成；转待核实并保留待查号。
  it('微信内确认：预览不设日期而回读 dueDate 不可解析——不报完成、转待核实保留待查号', async () => {
    const a = await seed(account('write-date-invalid'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let gets = 0;
    state.onTaskGet = async (taskId: string) => {
      gets += 1;
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (item) { item.startDate = '2027-01-05T00:00:00.000+0800'; item.dueDate = 'invalid'; }
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '日期不可解析待办', date: null } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
      // 回读 startDate 1 月 5 日、dueDate invalid——不可解析不得当成不设日期报完成。
      expect(commit.body).toMatchObject({ data: { state: 'pending' } });
      expect((commit.body as { data: { result?: { code?: string } } }).data.result?.code).toBe('PENDING_VERIFY');
      expect(state.created).toHaveLength(1); // 上游写 1 次
      expect(gets).toBeGreaterThanOrEqual(1); // 回读发生
      const status = await callAgent('status', {}, { wxUin: uinA });
      expect(status.body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师复审退回 2·首读 503 后返回同一组不可解析字段：result 不得报完成并清号，须保号待查；
  // 恢复且内容一致（还原无日期）才完成并清待查标记。
  it('微信内确认：首读 503 后回读不可解析日期——result 保号待查不报完成，恢复一致才完成清号', async () => {
    const a = await seed(account('write-date-invalid-503'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let corrupt = true;
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item) return;
      if (corrupt) { item.startDate = '2027-01-05T00:00:00.000+0800'; item.dueDate = 'invalid'; }
      else { delete item.startDate; delete item.dueDate; }
    };
    try {
      // 首读 503：创建已返回任务号、读取失败 → 待核实、挂号。
      state.fail = { path: '/project/p1/task/new-1', status: 503 };
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '首读失败日期不可解析', date: null } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      // 恢复读取但返回同一组不可解析字段——result 仍待核实、保留待查号、不报完成。
      state.fail = undefined;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      const statusCorrupt = await callAgent('status', {}, { wxUin: uinA });
      expect(statusCorrupt.body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      expect(state.created).toHaveLength(1);
      // 恢复且内容一致（还原无日期）——才报完成并清待查号。
      corrupt = false;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      const statusFixed = await callAgent('status', {}, { wxUin: uinA });
      expect((statusFixed.body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.created).toHaveLength(1); // 核实不创建
    } finally {
      state.fail = undefined;
      state.onTaskGet = undefined;
    }
  });

  // 军师复审退回 1（清 A 误删 B）：清号在存储端原子核对归属并删除。A 核实清号与 B 提交挂号
  // 并发时，B 的待查号不丢；核实 B 后才清号，重复查询零新增，共创建 2 次。
  it('微信内确认：A 核实清号与 B 提交并发——清 A 不误删 B 待查号，核实 B 后清号，共创建 2 次无重复', async () => {
    const a = await seed(account('write-clear-race'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const pendingIds = async () => ((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperations: Array<{ id: string }> } }).data.pendingOperations.map(item => item.id);
    try {
      // A 首读 503 → 待核实、挂 A。
      state.fail = { path: '/project/p1/task/new-1', status: 503 };
      const previewA = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: 'A 并发清号', date: null } }, { wxUin: uinA });
      expect(previewA.status).toBe(200);
      const idA = (previewA.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id: idA }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      // A 回读恢复、B 首读 503。并发：A 原号查询（核实＋清号）与 B 提交（503＋挂号）。
      state.fail = { path: '/project/p1/task/new-2', status: 503 };
      const previewB = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: 'B 并发清号', date: null } }, { wxUin: uinA });
      expect(previewB.status).toBe(200);
      const idB = (previewB.body as { data: { id: string } }).data.id;
      const [resA, commitB] = await Promise.all([
        callAgent('result', { id: idA }, { wxUin: uinA }),
        callAgent('commit', { id: idB }, { wxUin: uinA, noConfirmation: true }),
      ]);
      expect(resA.body).toMatchObject({ data: { state: 'completed' } }); // A 核实成功
      expect((await callAgent('ackResult', { id: idA }, { wxUin: uinA })).body).toMatchObject({ data: { id: idA, state: 'acked' } });
      expect(commitB.body).toMatchObject({ data: { state: 'pending' } }); // B 首读 503 → 待核实
      expect(state.created).toHaveLength(2); // 上游共创建 2 次
      // B 未被误删：重开仍挂 B 待查号。
      expect(await pendingIds()).toEqual([idB]);
      // 恢复 B 回读、核实 B 后才清号；重复查询零新增。
      state.fail = undefined;
      expect((await callAgent('result', { id: idB }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect((await callAgent('ackResult', { id: idB }, { wxUin: uinA })).body).toMatchObject({ data: { id: idB, state: 'acked' } });
      expect(await pendingIds()).toEqual([]);
      expect((await callAgent('result', { id: idA }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(state.created).toHaveLength(2);
    } finally {
      state.fail = undefined;
    }
  });

  // 军师复审退回 2（日期只核了一部分）·变体一：正常到期日配 startDate=invalid——startDate 不可
  // 解析不得因 dueDate 一致而放行；commit 与 result 两路都保号待查，恢复一致才完成。
  it('微信内确认：正常 dueDate 配 startDate 不可解析——commit 与 result 均不报完成、保号待查，恢复一致才完成', async () => {
    const a = await seed(account('write-date-partial-a'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let corrupt = true;
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item) return;
      item.startDate = corrupt ? 'invalid' : '2027-01-04T00:00:00.000+0800';
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '部分无效日期A', date: '2027-01-04' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      // 首次回读：dueDate 一致但 startDate 不可解析——不得报完成。
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      // 原号查询（仍不可解析）——保号待查、不报完成。
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      expect(state.created).toHaveLength(1);
      // 恢复一致（startDate 还原）——才完成并清号。
      corrupt = false;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.created).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师复审退回 2·变体二：dueDate=2027-01-04T99:99:00Z（前缀合法但时间非法）——不得退回前缀
  // 当成 2027-01-04 放行；commit 与 result 两路保号待查，恢复一致才完成。
  it('微信内确认：dueDate 时间非法（T99:99:00Z）——commit 与 result 均不报完成、保号待查，恢复一致才完成', async () => {
    const a = await seed(account('write-date-partial-b'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let corrupt = true;
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item) return;
      item.dueDate = corrupt ? '2027-01-04T99:99:00Z' : '2027-01-04T00:00:00.000+0800';
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '部分无效日期B', date: '2027-01-04' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1);
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      expect(state.created).toHaveLength(1);
      corrupt = false;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.created).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 合法 UTC 跨日换算保留：回读 2027-01-04T16:00:00Z（上海为 2027-01-05）与预览 2027-01-05 一致
  // ——严格核实仍放行完成，不因换算误判无法核实。
  it('微信内确认：合法 UTC 跨日（2027-01-04T16:00:00Z＝上海 01-05）与预览一致仍完成', async () => {
    const a = await seed(account('write-date-utc-crossday'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (item) item.dueDate = '2027-01-04T16:00:00Z';
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: 'UTC 跨日待办', date: '2027-01-05' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
      expect(state.created).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师局部修订 R1·反例三（补测）：直接预览不存在的年月日（2027-02-29、2027-04-31、2027-13-01）
  // 须拒绝、零上游写入；合法闰日 2028-02-29 对照可预览。修复前这些日期格式合法即放行（200）。
  it('微信内确认：新增预览非法日期（2027-02-29/04-31/13-01）拒绝零写入，合法闰日 2028-02-29 可预览', async () => {
    const a = await seed(account('write-preview-invalid-date'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    for (const date of ['2027-02-29', '2027-04-31', '2027-13-01']) {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: `非法日期${date}`, date } }, { wxUin: uinA });
      expect(preview.status).toBe(400);
      expect((preview.body as { error?: { code?: string } }).error?.code).toBe('INVALID');
    }
    expect(state.created).toHaveLength(0); // 零上游写入
    expect(state.writes).toHaveLength(0);
    // 合法闰日对照：2028 是闰年，2028-02-29 可预览（200），仍不写上游。
    const leap = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '合法闰日', date: '2028-02-29' } }, { wxUin: uinA });
    expect(leap.status).toBe(200);
    expect((leap.body as { data: { date?: string } }).data.date).toBe('2028-02-29');
    expect(state.created).toHaveLength(0);
  });

  // 军师局部修订 R1·反例三（旧预览）：修复前创建的预览可能带非法日期。首次写前（commit）再校验
  // 真实年月日——无效即拒绝、零上游写入（连连接/清单读取都不发生）；已发出的操作不受影响。
  it('微信内确认：旧预览带非法日期（修复前创建）commit 首次写前拒绝、零上游写入', async () => {
    const a = await seed(account('write-old-preview-invalid'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    // 先经 API 建一个合法预览（2027-01-04），再把存储中的 changes.date 改成非法的 2027-02-29，
    // 模拟「修复前创建的旧预览」。
    const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '旧预览非法日期', date: '2027-01-04' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    const rec = await kv.get<Record<string, unknown>>(bonlifePreviewKey(id));
    expect(rec).not.toBeNull();
    const changes = rec!.changes as { title?: string; date?: string | null };
    changes.date = '2027-02-29';
    await kv.set(bonlifePreviewKey(id), rec, { ex: 600 });
    // commit：首次写前校验拦截 → INVALID_DATE 冲突、零上游写入。
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'conflict', result: { code: 'INVALID_DATE' } } });
    expect(state.created).toHaveLength(0); // 零上游写入
    expect(state.writes).toHaveLength(0);
  });

  // 军师局部修订 R1·剩余反例一：预览 1 月 4 日，回读 2027-01-04T99:99:00（无时区、时间非法）——
  // 不得只取前缀放行；commit 与 result 两路保号待查，恢复一致才完成清号，全程创建一次。
  it('微信内确认：回读浮动日期时间非法（2027-01-04T99:99:00 无时区）——commit 与 result 保号待查，恢复才完成', async () => {
    const a = await seed(account('write-date-floating-badtime'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let corrupt = true;
    let gets = 0;
    state.onTaskGet = async (taskId: string) => {
      gets += 1;
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item) return;
      item.dueDate = corrupt ? '2027-01-04T99:99:00' : '2027-01-04T00:00:00.000+0800';
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '浮动非法时间', date: '2027-01-04' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      // 首次回读：时间非法（99:99）不得取前缀放行——保号待查。
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1); // 上游写 1 次
      expect(gets).toBeGreaterThanOrEqual(1); // 回读发生（上游读 ≥1）
      // 原号查询（仍非法）——保号待查、不报完成、不再创建。
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      expect(state.created).toHaveLength(1);
      // 恢复一致——才完成并清号；重复查询零新增。
      corrupt = false;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.created).toHaveLength(1); // 核实不创建
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师局部修订 R1·剩余反例二：预览 3 月 1 日，回读不存在的 2027-02-29T00:00:00Z——不得自动
  // 进位到 3 月 1 日放行；commit 与 result 两路保号待查，恢复一致才完成清号。
  it('微信内确认：回读不存在日期（2027-02-29Z）不被自动进位掩盖——commit 与 result 保号待查，恢复才完成', async () => {
    const a = await seed(account('write-date-nonexistent'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let corrupt = true;
    let gets = 0;
    state.onTaskGet = async (taskId: string) => {
      gets += 1;
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item) return;
      item.dueDate = corrupt ? '2027-02-29T00:00:00Z' : '2027-03-01T00:00:00.000+0800';
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '不存在日期', date: '2027-03-01' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1); // 上游写 1 次
      expect(gets).toBeGreaterThanOrEqual(1);
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      expect(state.created).toHaveLength(1);
      corrupt = false;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.created).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师局部修订 R1·补测：不设日期时回读异常类型（false/0/数字）——不得误报完成（修复前真值
  // 判断跳过）、不得 503（修复前数字触发 value.slice 抛异常）；保号待查，恢复一致才完成清号。
  it('微信内确认：无日期预览回读异常类型（false/0/数字）——不误报完成、不 503、保号待查', async () => {
    const a = await seed(account('write-nodate-wrongtype'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let bad: unknown = false;
    let gets = 0;
    state.onTaskGet = async (taskId: string) => {
      gets += 1;
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (item) item.dueDate = bad;
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '无日期异常类型', date: null } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      // 回读 dueDate=false（异常类型，非「无日期」）——不得误报完成，转待核实保号。
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1); // 上游写 1 次
      expect(gets).toBeGreaterThanOrEqual(1);
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      // 回读 dueDate=0——同样不得误报完成。
      bad = 0;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      // 回读数字 12345——不得 503（修复前抛异常），保号待查、不创建。
      bad = 12345;
      const numeric = await callAgent('result', { id }, { wxUin: uinA });
      expect(numeric.status).toBe(200);
      expect(numeric.body).toMatchObject({ data: { state: 'pending' } });
      expect(state.created).toHaveLength(1); // 核实不创建
      // 恢复（还原无日期）——才完成并清号。
      bad = undefined;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.created).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师局部修订 R1·通过条件：合法闰日与本地时间写法回读一致仍完成——严格判定放行合法日期，
  // 不因换算误判无法核实（与无日期、UTC 跨日、A/B 交错一并构成合法/并发回归）。
  it('微信内确认：合法闰日 2028-02-29 与本地时间（+08:00）回读一致仍完成', async () => {
    const a = await seed(account('write-leapday-local-valid'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let zoned = '2028-02-29T00:00:00.000+0800';
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item) return;
      item.dueDate = zoned;
      item.startDate = zoned;
    };
    try {
      // 合法闰日 2028-02-29（2028 闰年）：预览→commit→回读一致 → 完成。
      const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '合法闰日', date: '2028-02-29' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
      expect(state.created).toHaveLength(1); // 上游写 1 次
      // 本地时间写法（+08:00 带冒号）同样放行。
      zoned = '2028-02-29T00:00:00+08:00';
      const preview2 = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '本地时间写法', date: '2028-02-29' } }, { wxUin: uinA });
      expect(preview2.status).toBe(200);
      const id2 = (preview2.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id: id2 }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
      expect(state.created).toHaveLength(2);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 待办改删（TEA-14558 原分工）：修改/删除已有待办，与新增同一微信内确认链。逐例记录上游读写次数。
  it('微信内确认：待办修改 commit 经预览＋原子 claim 只写一次，回读一致才完成，重开与网页一致，重复零新增', async () => {
    const a = await seed(account('write-todo-update'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改后标题', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    expect((preview.body as { data: { before: { title: string } } }).data.before.title).toBe('今日排期待办');
    expect(state.writes).toHaveLength(0); // 预览不写上游
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1); // 上游写 1 次（updateTask）
    // 重开与网页一致：任务确已更新；改日期按任务时区平移、保留当地时刻（S 原 01:00–02:00 UTC＝上海 09:00–10:00，
    // 改到 5 日仍为当地 09:00–10:00，写成等价 UTC instant）。
    const task = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(task?.title).toBe('改后标题');
    expect(task?.dueDate).toBe('2027-01-05T02:00:00.000Z');
    expect(task?.startDate).toBe('2027-01-05T01:00:00.000Z');
    // 重复提交零新增（原子 claim 只消费一次）。
    const repeat = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(repeat.body).toMatchObject({ data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1);
  });

  // 待办修改回读不一致：写前重读一致（任务未变）→ updateTask 后回读标题被改坏→保号待查、不重写；
  // 恢复一致才完成清号。用 onTaskWrite 在写入完成后才置坏回读，写前重读不受污染。
  it('微信内确认：待办修改回读标题不一致保号待查，恢复一致才完成清号，不重写', async () => {
    const a = await seed(account('write-todo-update-mismatch'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    let afterWrite = false;
    let corrupt = true;
    state.onTaskWrite = async () => { afterWrite = true; };
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (item && taskId === 'S' && afterWrite) item.title = corrupt ? '错误标题' : '改后标题';
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改后标题', date: '2027-01-05' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      // 写前重读一致 → updateTask 执行（写 1 次）→ 回读标题被改坏 → 保号待查。
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1); // updateTask 已发生
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      corrupt = false;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.writes).toHaveLength(1); // 核实不重写
    } finally {
      state.onTaskGet = undefined;
      state.onTaskWrite = undefined;
    }
  });

  // 待办删除：deleteTask 后回读确证任务不存在才完成；重复零新增。
  it('微信内确认：待办删除 commit 经预览＋原子 claim 只删一次，回读确证不存在才完成，重复零新增', async () => {
    const a = await seed(account('write-todo-delete'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    expect((preview.body as { data: { after: unknown } }).data.after).toBeNull();
    expect((preview.body as { data: { before: { title: string } } }).data.before.title).toBe('今日排期待办');
    expect(state.writes).toHaveLength(0);
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1); // 上游写 1 次（DELETE）
    expect((state.tasksByProject.p1 ?? []).find(item => item.id === 'S')).toBeUndefined(); // 任务确已不存在
    const repeat = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(repeat.body).toMatchObject({ data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1); // 重复零新增
  });

  // 待办删除写入成功但回读读取失败（非 404）→ 未知保号待查；恢复确证不存在才完成清号、不重建。
  it('微信内确认：待办删除回读读取失败保号待查，恢复确证不存在才完成清号，不重建', async () => {
    const a = await seed(account('write-todo-delete-readfail'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    // DELETE 先发生（writes 计 1），其后回读 getTask 命中失败路径（503，非 404）→ 未知 → 保号待查。
    state.failAfterWrites = { count: 1, path: '/project/p1/task/S', status: 503 };
    expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
    expect(state.writes).toHaveLength(1); // DELETE 已发生
    expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
    // 恢复读取：任务确已不存在（404）→ 完成清号、不重建。
    state.failAfterWrites = undefined;
    expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
    expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
    expect(state.writes).toHaveLength(1); // 核实不重建
  });

  // 待办改删零写入与目标校验：未确认零写入、取消零写入、目标待办不存在拒绝零写入。
  it('微信内确认：待办改删未确认/取消零写入，目标待办不存在拒绝零写入', async () => {
    const a = await seed(account('write-todo-zero'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: 'X标题', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    expect(state.writes).toHaveLength(0); // 未确认零写入
    const id = (preview.body as { data: { id: string } }).data.id;
    const cancelled = await callAgent('cancel', { id }, { wxUin: uinA });
    expect(cancelled.body).toMatchObject({ ok: true, data: { state: 'cancelled' } });
    expect(state.writes).toHaveLength(0); // 取消零写入
    const missing = await callAgent('preview', { module: 'done', action: 'delete', target: 'NOPE' }, { wxUin: uinA });
    expect(missing.status).toBe(400);
    expect((missing.body as { error?: { code?: string } }).error?.code).toBe('INVALID');
    expect(state.writes).toHaveLength(0); // 目标不存在零写入
  });

  // 军师复审退回 2：删除回读只认原任务 GET 的实际 HTTP 404；503 正文含「TickTick 404」不得从正文误判已删除。
  it('微信内确认：待办删除回读 503 正文含 TickTick 404 不误判已删除，保号待查；恢复实际 404 才完成', async () => {
    const a = await seed(account('write-todo-delete-404body'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    // deleteTask 成功（写 1 次）后回读 getTask 返 503、正文含「TickTick 404」——只认状态码前缀 503，不据此判已删除。
    state.failAfterWrites = { count: 1, path: '/project/p1/task/S', status: 503, body: 'upstream TickTick 404 not found' };
    expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
    expect(state.writes).toHaveLength(1);
    expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
    // 恢复：任务确已不存在（实际 404）→ 才报完成清号；核实不再删。
    state.failAfterWrites = undefined;
    expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
    expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
    expect(state.writes).toHaveLength(1);
  });

  // 军师复审退回 1：写前重读原清单与任务，对照预览快照的归属/内容/状态/完整时段。预览后目标被改名、
  // 标完成，或原任务读取 503 无法核实——一律 conflict、零上游写入（updateTask/deleteTask 都不发出）。
  it('微信内确认：待办修改写前复核——预览后目标被改名，commit 冲突 TASK_CHANGED 零写入', async () => {
    const a = await seed(account('write-todo-prewrite-rename'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '新标题', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    (state.tasksByProject.p1 ?? []).find(item => item.id === 'S')!.title = '别人改的标题';
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ data: { state: 'conflict', result: { code: 'TASK_CHANGED' } } });
    expect(state.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  it('微信内确认：待办删除写前复核——预览后目标被标完成，commit 冲突 TASK_CHANGED 零写入', async () => {
    const a = await seed(account('write-todo-prewrite-complete'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    (state.tasksByProject.p1 ?? []).find(item => item.id === 'S')!.status = 2;
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ data: { state: 'conflict', result: { code: 'TASK_CHANGED' } } });
    expect(state.writes).toHaveLength(0);
    expect((state.tasksByProject.p1 ?? []).find(item => item.id === 'S')).toBeTruthy(); // 任务仍在（未删）
  });

  it('微信内确认：待办改删写前复核——原任务读取 503 无法核实，commit 冲突 TASK_UNVERIFIABLE 零写入', async () => {
    const a = await seed(account('write-todo-prewrite-503'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '新标题', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    state.fail = { path: '/project/p1/task/S', status: 503 };
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ data: { state: 'conflict', result: { code: 'TASK_UNVERIFIABLE' } } });
    expect(state.writes).toHaveLength(0);
    state.fail = undefined;
  });

  // 军师复审退回 3：区分保留与改日期。传原日期＝保留（时段不变、不转全天）；传 null＝保留原日期，
  // 预览如实提示「日期保留」、commit 按原日期核后完成（不再「持续待查」）。
  it('微信内确认：待办修改日期语义——传原日期保留时段不转全天，传 null 保留原日期且完成', async () => {
    const a = await seed(account('write-todo-date-semantics'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    // S 原日期 2027-01-04（dueDate 02:00 UTC＝上海 10:00），时段 01:00–02:00 UTC。
    const preview1 = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '新标题', date: '2027-01-04' } }, { wxUin: uinA });
    expect(preview1.status).toBe(200);
    expect((preview1.body as { data: { after: { datePreserved: boolean } } }).data.after.datePreserved).toBe(true);
    expect((preview1.body as { data: { impact: string } }).data.impact).toContain('日期保留');
    const id1 = (preview1.body as { data: { id: string } }).data.id;
    expect((await callAgent('commit', { id: id1 }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
    const s1 = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(s1?.title).toBe('新标题');
    expect(s1?.dueDate).toBe('2027-01-04T02:00:00.000+0000'); // 时段不变，未被改成全天
    expect(s1?.startDate).toBe('2027-01-04T01:00:00.000+0000');
    // 传 null：保留原日期，完成（不回退「标题不变」误提示、不持续待查）。
    state.writes.length = 0;
    const preview2 = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '又改名', date: null } }, { wxUin: uinA });
    expect((preview2.body as { data: { after: { datePreserved: boolean } } }).data.after.datePreserved).toBe(true);
    const id2 = (preview2.body as { data: { id: string } }).data.id;
    expect((await callAgent('commit', { id: id2 }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
    const s2 = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(s2?.title).toBe('又改名');
    expect(s2?.dueDate).toBe('2027-01-04T02:00:00.000+0000');
  });

  // 军师复审退回 R3-1：改期按任务时区平移、保留当地时刻与跨日。UTC 起／止跨日的任务改到次日，
  // 写成当地时刻保留的正确 instant，绝不因 UTC 日期与前缀替换写错一天。
  it('微信内确认：待办改期按任务时区平移——UTC 跨日任务改到次日保留当地时刻不写错一天', async () => {
    const a = await seed(account('write-todo-shift-crossday'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    // S 原为上海 01-04 07:30–08:30（UTC 2027-01-03T23:30Z 至 2027-01-04T00:30Z，UTC 起／止跨日）。
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.startDate = '2027-01-03T23:30:00.000Z';
    s.dueDate = '2027-01-04T00:30:00.000Z';
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改期任务', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1);
    // 实际写出上海 1 月 5 日 07:30–08:30（2027-01-04T23:30Z 至 2027-01-05T00:30Z），不是 6 日。
    const t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-01-04T23:30:00.000Z');
    expect(t?.dueDate).toBe('2027-01-05T00:30:00.000Z');
  });

  // 军师复审退回 R3-2：写前复核须比较已存的时区和全日标记。仅改时区或仅改全日，修改与删除均冲突零写。
  it('微信内确认：待办改删写前复核——预览后仅改时区或仅改全日标记，修改与删除均冲突零写入', async () => {
    const a = await seed(account('write-todo-prewrite-tz-allday'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    // 仅将上海时区换为洛杉矶：修改预览后 commit → TASK_CHANGED 冲突、零写入。
    const previewU = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改后标题', date: null } }, { wxUin: uinA });
    expect(previewU.status).toBe(200);
    const idU = (previewU.body as { data: { id: string } }).data.id;
    s.timeZone = 'America/Los_Angeles';
    expect((await callAgent('commit', { id: idU }, { wxUin: uinA, noConfirmation: true })).body)
      .toMatchObject({ data: { state: 'conflict', result: { code: 'TASK_CHANGED' } } });
    expect(state.writes).toHaveLength(0);
    // 仅把定时改为全天：删除预览后 commit → TASK_CHANGED 冲突、零写入、任务仍在。
    const previewD = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, { wxUin: uinA });
    const idD = (previewD.body as { data: { id: string } }).data.id;
    s.isAllDay = true;
    expect((await callAgent('commit', { id: idD }, { wxUin: uinA, noConfirmation: true })).body)
      .toMatchObject({ data: { state: 'conflict', result: { code: 'TASK_CHANGED' } } });
    expect(state.writes).toHaveLength(0);
    expect((state.tasksByProject.p1 ?? []).find(item => item.id === 'S')).toBeTruthy();
  });

  // 军师复审退回 R3-3：回读核完整目标时段及属性。改期后回读被改成同日他时→保号待查；恢复等价
  // UTC/+0800 表示（同一 instant）→通过完成清号，不重写。
  it('微信内确认：待办修改回读时段不符保号待查，等价 UTC/+0800 表示通过完成', async () => {
    const a = await seed(account('write-todo-readback-range'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    let mode: 'wrong' | 'equivalent' = 'wrong';
    // 只在写入发生后才置坏回读（写前重读时 writes 仍为 0，不受污染）。
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item || taskId !== 'S' || !state.writes.length) return;
      if (mode === 'wrong') { item.startDate = '2027-01-04T15:00:00.000Z'; item.dueDate = '2027-01-04T16:00:00.000Z'; }
      else { item.startDate = '2027-01-05T09:00:00.000+0800'; item.dueDate = '2027-01-05T10:00:00.000+0800'; }
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改后标题', date: '2027-01-05' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      // 目标为上海 01-05 09:00–10:00（UTC 01:00–02:00）；回读被改成 15:00–16:00 → 时段不符 → 保号待查。
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1);
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      // 恢复：回读返回等价 +0800 表示（2027-01-05T09:00+0800＝01:00Z，同一 instant）→ 通过、完成清号、不重写。
      mode = 'equivalent';
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.writes).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师复审退回 R4-1：按任务当地时间改期——洛杉矶春令时（2027-03-14 02:00→03:00）与秋令时
  // （2027-11-07 02:00→01:00）改到次日都保留当地墙钟 09:00–10:00，不再固定加 24 小时写成
  // 10:00–11:00／08:00–09:00；计算只依赖任务时区，与进程时区无关（两种进程时区下回归一致）。
  it('微信内确认：待办改期洛杉矶跨 DST——当地墙钟保留，实际起止为正确 instant', async () => {
    const a = await seed(account('write-todo-la-dst'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'America/Los_Angeles';
    s.isAllDay = false;
    // 春令时：3/13（PST）09:00–10:00 → 3/14，目标当地 09:00–10:00＝PDT 16:00Z/17:00Z（不是 10:00–11:00）。
    s.startDate = '2027-03-13T09:00:00.000-08:00';
    s.dueDate = '2027-03-13T10:00:00.000-08:00';
    let preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '春令时改期', date: '2027-03-14' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    let id = (preview.body as { data: { id: string } }).data.id;
    expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1);
    let t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-03-14T16:00:00.000Z');
    expect(t?.dueDate).toBe('2027-03-14T17:00:00.000Z');
    // 秋令时：11/6（PDT）09:00–10:00 → 11/7，目标当地 09:00–10:00＝PST 17:00Z/18:00Z（不是 08:00–09:00）。
    state.writes.length = 0;
    s.startDate = '2027-11-06T09:00:00.000-07:00';
    s.dueDate = '2027-11-06T10:00:00.000-07:00';
    preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '秋令时改期', date: '2027-11-07' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    id = (preview.body as { data: { id: string } }).data.id;
    expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1);
    t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-11-07T17:00:00.000Z');
    expect(t?.dueDate).toBe('2027-11-07T18:00:00.000Z');
  });

  // 军师复审退回 R4-1：上海无偏移串按任务时区解释墙钟——进程 TZ=UTC 或 Asia/Shanghai 都保留
  // 09:00–10:00（修前 TZ=UTC 会写成上海 17:00），floating 样式保留、不变成固定 instant。
  it('微信内确认：待办改期上海无偏移串——按任务时区保留墙钟，回执日期与写入一致', async () => {
    const a = await seed(account('write-todo-floating-sh'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    s.startDate = '2027-01-04T09:00:00';
    s.dueDate = '2027-01-04T10:00:00';
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '浮空改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed', result: { date: '2027-01-05' } } });
    expect(state.writes).toHaveLength(1);
    const t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-01-05T09:00:00.000');
    expect(t?.dueDate).toBe('2027-01-05T10:00:00.000');
  });

  // 军师复审退回 R4-2：统一跨夜日期——列表取截止日口径（dueDate 优先），改期预览／写入／回执沿用
  // 同一口径。上海 1/4 23:30 至 1/5 00:30 改到 6 日：预览展示完整目标起止，提交与回执为 6 日，
  // 重开列表口径也是 6 日（修前回执 6 日、重开列表却是 7 日）。
  it('微信内确认：待办跨夜改期统一截止日口径——预览完整起止、回执与重开一致', async () => {
    const a = await seed(account('write-todo-cross-midnight'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    s.startDate = '2027-01-04T23:30:00.000+08:00';
    s.dueDate = '2027-01-05T00:30:00.000+08:00';
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '跨夜改期', date: '2027-01-06' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const data = (preview.body as { data: { after: { targetStart: string | null; targetEnd: string | null }; impact: string } }).data;
    expect(data.after.targetStart).toContain('2027-01-05 23:30:00');
    expect(data.after.targetEnd).toContain('2027-01-06 00:30:00');
    expect(data.impact).toContain('2027-01-06 00:30:00');
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed', result: { date: '2027-01-06' } } });
    expect(state.writes).toHaveLength(1);
    const t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-01-05T15:30:00.000Z');
    expect(t?.dueDate).toBe('2027-01-05T16:30:00.000Z');
    // 重开列表口径（截止日，任务时区墙钟）＝回执＝6 日。
    const listDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(String(t?.dueDate)));
    expect(listDate).toBe('2027-01-06');
  });

  // 军师复审退回 R4-3：区分缺失和非法——无效时区 Bad/Zone、目标当地墙钟不存在（LA 春令时缺口
  // 3/14 02:30）或歧义（LA 秋令时 11/7 01:30 出现两次，无法唯一确定）一律预览拒绝、零上游写入。
  it('微信内确认：待办改期非法时区/墙钟缺口/歧义——预览拒绝零写入', async () => {
    const a = await seed(account('write-todo-invalid-tz'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Bad/Zone';
    s.startDate = '2027-01-04T09:00:00.000+08:00';
    s.dueDate = '2027-01-04T10:00:00.000+08:00';
    let preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '非法时区改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(400);
    // LA 春令时缺口：3/14 当地 02:30 不存在（02:00 直接拨到 03:00）。
    s.timeZone = 'America/Los_Angeles';
    s.startDate = '2027-03-13T02:30:00';
    s.dueDate = '2027-03-13T03:30:00';
    preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '缺口改期', date: '2027-03-14' } }, { wxUin: uinA });
    expect(preview.status).toBe(400);
    // LA 秋令时歧义：11/7 当地 01:30 出现两次，无法唯一确定 instant。
    s.startDate = '2027-11-06T01:30:00';
    s.dueDate = '2027-11-06T02:30:00';
    preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '歧义改期', date: '2027-11-07' } }, { wxUin: uinA });
    expect(preview.status).toBe(400);
    expect(state.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
  });

  // 军师复审退回 R4-3：旧修改预览（修复前创建）带不存在的 2027-02-29——commit 写前严格校验目标
  // 日期（V8 的 Date.parse 会把 2027-02-29 静默进位成 03-01，不再依赖），拒绝、零上游写入。
  it('微信内确认：旧修改预览带不存在日期 2027-02-29——commit 拒绝、零上游写入', async () => {
    const a = await seed(account('write-todo-stale-invalid-date'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '旧预览改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    const rec = await kv.get<Record<string, unknown>>(bonlifePreviewKey(id));
    expect(rec).not.toBeNull();
    const changes = rec!.changes as { title?: string; date?: string | null };
    changes.date = '2027-02-29';
    await kv.set(bonlifePreviewKey(id), rec, { ex: 600 });
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'conflict', result: { code: 'INVALID_DATE_RANGE' } } });
    expect(state.writes).toHaveLength(0);
  });

  // 军师复审退回 R4-3：无日期任务仅改标题——回读 dueDate=invalid 不得误报完成（缺端核仍缺）；
  // 首读 503 保号后按原号查询仍保号，恢复（仍无日期）才完成清号、不重写。
  it('微信内确认：无日期任务仅改标题——回读 dueDate=invalid 保号待查，恢复仍无日期才完成', async () => {
    const a = await seed(account('write-todo-nodate-invalid'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    delete s.startDate;
    delete s.dueDate;
    let mode: 'invalid' | 'clean' = 'invalid';
    // 只在写入发生后置坏回读（写前重读时 writes 仍为 0，不受污染）。
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item || taskId !== 'S' || !state.writes.length) return;
      if (mode === 'invalid') item.dueDate = 'invalid';
      else { delete item.dueDate; delete item.startDate; }
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '仅改标题', date: null } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      // 首读 503 → 保号待查。
      state.failAfterWrites = { count: 1, path: '/project/p1/task/S', status: 503 };
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1);
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      // 先 503 后查询：回读 dueDate=invalid（应无日期）→ 不得误报完成、保号。
      state.failAfterWrites = undefined;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1);
      // 恢复：回读仍无日期 → 完成清号、不重写。
      mode = 'clean';
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.writes).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师复审退回 R4-3：改期到 3 月 1 日，回读被改成不存在的 2 月 29 日——严格校验拒绝进位、
  // 保号待查；恢复写入值后原号查询完成清号、不重写。
  it('微信内确认：待办改期 3 月 1 日回成不存在的 2 月 29 日——保号待查，恢复才完成', async () => {
    const a = await seed(account('write-todo-feb29-readback'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    s.startDate = '2027-02-28T09:00:00.000+08:00';
    s.dueDate = '2027-02-28T10:00:00.000+08:00';
    let corrupt = true;
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item || taskId !== 'S' || !state.writes.length) return;
      if (corrupt) {
        item.startDate = '2027-02-29T00:00:00.000+08:00';
        item.dueDate = '2027-02-29T00:00:00.000+08:00';
      } else {
        item.startDate = '2027-03-01T01:00:00.000Z';
        item.dueDate = '2027-03-01T02:00:00.000Z';
      }
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改期到 3 月 1 日', date: '2027-03-01' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1);
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      corrupt = false;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.writes).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 军师复审退回 R4-3：仅有截止时间的任务只改标题——回读一致应完成（修前持续 pending），
  // 缺起点按「仍缺」核对；仅截止日原样保留。
  it('微信内确认：仅截止时间的任务只改标题——回读一致完成，缺起点核仍缺', async () => {
    const a = await seed(account('write-todo-dueonly-title'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    delete s.startDate;
    s.dueDate = '2027-01-04T10:00:00.000+08:00';
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '仅改标题', date: null } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'completed' } });
    expect(state.writes).toHaveLength(1);
    const t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.title).toBe('仅改标题');
    expect(t?.dueDate).toBe('2027-01-04T10:00:00.000+08:00');
    expect(t?.startDate).toBeUndefined();
  });

  // 军师复审退回 R5-1：洛杉矶 2027-11-07 回拨日，原任务 08:45Z→09:15Z 实长 30 分钟（当地
  // 01:45 PDT→01:15 PST）。改到 8 日墙钟平移后目标倒置（当地 01:45→01:15＝09:45Z→09:15Z，
  // 止早于起）——新预览拒绝；旧预览（修复前建的记录）commit 首次写前再次拦截。均零上游写入；
  // 起止以模拟上游收到的请求及回读为准（列表仅返回任务号、标题和日期）。
  it('微信内确认：待办改期洛杉矶回拨目标时段倒置——新旧预览写前零写入', async () => {
    const a = await seed(account('write-todo-la-fallback-inverted'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    // 先用原任务建一条正常预览记录（模拟修复前旧版为该 LA 任务建下的预览），再改写快照。
    const stale = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '旧预览改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(stale.status).toBe(200);
    const staleId = (stale.body as { data: { id: string } }).data.id;
    // LA 2027-11-07：08:45Z＝当地 01:45 PDT、09:15Z＝当地 01:15 PST（回拨日），实长 30 分钟。
    s.timeZone = 'America/Los_Angeles';
    s.isAllDay = false;
    s.startDate = '2027-11-07T08:45:00.000Z';
    s.dueDate = '2027-11-07T09:15:00.000Z';
    // 新预览：改到 8 日目标倒置（止早于起）→ 拒绝。
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '倒置改期', date: '2027-11-08' } }, { wxUin: uinA });
    expect(preview.status).toBe(400);
    expect(state.writes).toHaveLength(0);
    // 旧预览：commit 首次写前再次拦截 → INVALID_DATE_RANGE 冲突、零上游写入、零上游读。
    const rec = await kv.get<Record<string, unknown>>(bonlifePreviewKey(staleId));
    expect(rec).not.toBeNull();
    const before = rec!.before as Record<string, unknown>;
    before.timeZone = 'America/Los_Angeles';
    before.startDate = '2027-11-07T08:45:00.000Z';
    before.dueDate = '2027-11-07T09:15:00.000Z';
    before.date = '2027-11-07';
    (rec!.changes as { date?: string | null }).date = '2027-11-08';
    await kv.set(bonlifePreviewKey(staleId), rec, { ex: 600 });
    const reads0 = state.reads.length;
    const commit = await callAgent('commit', { id: staleId }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'conflict', result: { code: 'INVALID_DATE_RANGE' } } });
    expect(state.writes).toHaveLength(0);
    expect(state.reads.length - reads0).toBe(0);
  });

  // 军师复审退回 R5-1：上海原本倒置的 10:00 至 09:00（止早于起）也写 1 次并报完成。两端都有
  // 值时按实际时间先后核对——原时段倒置拒绝预览；旧预览 commit 写前再次拦截，零写入。
  it('微信内确认：待办改期上海原时段倒置——新旧预览写前零写入', async () => {
    const a = await seed(account('write-todo-sh-inverted'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const stale = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '旧预览改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(stale.status).toBe(200);
    const staleId = (stale.body as { data: { id: string } }).data.id;
    // 原任务即倒置：当地 10:00 起、09:00 止。
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    s.startDate = '2027-01-04T10:00:00.000+08:00';
    s.dueDate = '2027-01-04T09:00:00.000+08:00';
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '倒置改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(400);
    expect(state.writes).toHaveLength(0);
    const rec = await kv.get<Record<string, unknown>>(bonlifePreviewKey(staleId));
    expect(rec).not.toBeNull();
    const before = rec!.before as Record<string, unknown>;
    before.timeZone = 'Asia/Shanghai';
    before.startDate = '2027-01-04T10:00:00.000+08:00';
    before.dueDate = '2027-01-04T09:00:00.000+08:00';
    before.date = '2027-01-04';
    (rec!.changes as { date?: string | null }).date = '2027-01-05';
    await kv.set(bonlifePreviewKey(staleId), rec, { ex: 600 });
    const reads0 = state.reads.length;
    const commit = await callAgent('commit', { id: staleId }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'conflict', result: { code: 'INVALID_DATE_RANGE' } } });
    expect(state.writes).toHaveLength(0);
    expect(state.reads.length - reads0).toBe(0);
  });

  // 军师复审退回 R5-2：startDate=false 被当成「缺失」，写 1 次才转待查。仅 null 或未提供才
  // 算缺失；预览、写前重读和结果核实统一校验类型——新预览拒绝、任务被改成非法类型后旧预览
  // 写前重读拦截、快照存了非法类型的旧记录兜底拦截，均零写入。
  it('微信内确认：待办日期字段非法类型（startDate=false）——新旧预览写前零写入', async () => {
    const a = await seed(account('write-todo-false-type'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    delete s.startDate; // 仅截止：快照起点按「缺失」存（旧版同）。
    // (1) 旧预览场景：预览后任务起点被改成 false → 写前重读类型校验 → TASK_CHANGED 冲突、零写入。
    const pb = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(pb.status).toBe(200);
    const idB = (pb.body as { data: { id: string } }).data.id;
    s.startDate = false;
    const reads0 = state.reads.length;
    expect((await callAgent('commit', { id: idB }, { wxUin: uinA, noConfirmation: true })).body)
      .toMatchObject({ ok: true, data: { state: 'conflict', result: { code: 'TASK_CHANGED' } } });
    expect(state.writes).toHaveLength(0);
    expect(state.reads.length - reads0).toBe(1); // 写前重读拦截：上游读 1、写 0。
    // (2) 新预览：任务起点已是 false → 预览拒绝、零写入。
    expect((await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '类型非法', date: '2027-01-05' } }, { wxUin: uinA })).status).toBe(400);
    expect(state.writes).toHaveLength(0);
    // (3) 快照存了非法类型的旧记录（统一校验兜底）→ INVALID_DATE_RANGE、零写入、零上游读。
    s.startDate = '2027-01-04T01:00:00.000+0000';
    const pc = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '旧记录', date: '2027-01-05' } }, { wxUin: uinA });
    expect(pc.status).toBe(200);
    const idC = (pc.body as { data: { id: string } }).data.id;
    const rec = await kv.get<Record<string, unknown>>(bonlifePreviewKey(idC));
    expect(rec).not.toBeNull();
    (rec!.before as Record<string, unknown>).startDate = false;
    await kv.set(bonlifePreviewKey(idC), rec, { ex: 600 });
    const reads1 = state.reads.length;
    expect((await callAgent('commit', { id: idC }, { wxUin: uinA, noConfirmation: true })).body)
      .toMatchObject({ ok: true, data: { state: 'conflict', result: { code: 'INVALID_DATE_RANGE' } } });
    expect(state.writes).toHaveLength(0);
    expect(state.reads.length - reads1).toBe(0);
  });

  // 军师 R5 复审／队长：类型检查前移——四例非法输入（截止值为数字或对象、无截止时起始值为
  // 数字或 true）须在预览即 400、零写入，不得漏进 taskLocalDate/calendarDateInTimeZone 误报
  // 503 UPSTREAM；真实上游故障（读取失败）仍按原语义 503 处理。
  it('微信内确认：待办修改预览非法类型前移拦截——数字/对象/true 均 400 零写入，上游故障仍 503', async () => {
    const a = await seed(account('write-todo-type-check-forward'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    // (1) 截止值为数字：400、零写入。
    delete s.startDate;
    s.dueDate = 123 as unknown as string;
    expect((await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '数字截止', date: '2027-01-05' } }, { wxUin: uinA })).status).toBe(400);
    expect(state.writes).toHaveLength(0);
    // (2) 截止值为对象：400、零写入。
    s.dueDate = { bad: 'object' } as unknown as string;
    expect((await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '对象截止', date: '2027-01-05' } }, { wxUin: uinA })).status).toBe(400);
    expect(state.writes).toHaveLength(0);
    // (3) 无截止时起始值为数字：400、零写入。
    delete s.dueDate;
    s.startDate = 456 as unknown as string;
    expect((await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '数字起始', date: '2027-01-05' } }, { wxUin: uinA })).status).toBe(400);
    expect(state.writes).toHaveLength(0);
    // (4) 无截止时起始值为 true：400、零写入。
    s.startDate = true as unknown as string;
    expect((await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: 'true 起始', date: '2027-01-05' } }, { wxUin: uinA })).status).toBe(400);
    expect(state.writes).toHaveLength(0);
    // (5) 真实上游故障（读取失败）仍按原语义 503 SOURCE_INCOMPLETE，不受类型检查前移影响。
    s.dueDate = '2027-01-04T09:00:00.000+08:00';
    state.fail = { path: '/project', status: 503 };
    expect((await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '上游故障', date: '2027-01-05' } }, { wxUin: uinA })).status).toBe(503);
    expect(state.writes).toHaveLength(0);
    state.fail = undefined;
    // 恢复后正常预览可建（类型检查前移不影响合法任务）：起点须是合法字符串。
    s.startDate = '2027-01-04T08:00:00.000+08:00';
    expect((await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '恢复正常', date: '2027-01-05' } }, { wxUin: uinA })).status).toBe(200);
    expect(state.writes).toHaveLength(0);
  });

  // 军师复审退回 R5-2：偏移 +25:00 写 1 次并报完成（旧版拒绝且零写）。偏移范围与旧版
  // strictCalendarDateInTimeZone 一致（时≤23、分≤59）：新预览拒绝；旧预览快照里的 +25:00 原值
  // 在 commit 首次写前同样拦截，零写入。
  it('微信内确认：待办日期偏移 +25:00 越界——新旧预览写前零写入', async () => {
    const a = await seed(account('write-todo-offset-25'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const stale = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '旧预览改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(stale.status).toBe(200);
    const staleId = (stale.body as { data: { id: string } }).data.id;
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    s.startDate = '2027-01-04T08:00:00.000+08:00';
    s.dueDate = '2027-01-04T09:00:00.000+25:00';
    const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '偏移非法', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(400);
    expect(state.writes).toHaveLength(0);
    const rec = await kv.get<Record<string, unknown>>(bonlifePreviewKey(staleId));
    expect(rec).not.toBeNull();
    const before = rec!.before as Record<string, unknown>;
    before.timeZone = 'Asia/Shanghai';
    before.startDate = '2027-01-04T08:00:00.000+08:00';
    before.dueDate = '2027-01-04T09:00:00.000+25:00';
    before.date = '2027-01-04';
    (rec!.changes as { date?: string | null }).date = '2027-01-05';
    await kv.set(bonlifePreviewKey(staleId), rec, { ex: 600 });
    const reads0 = state.reads.length;
    expect((await callAgent('commit', { id: staleId }, { wxUin: uinA, noConfirmation: true })).body)
      .toMatchObject({ ok: true, data: { state: 'conflict', result: { code: 'INVALID_DATE_RANGE' } } });
    expect(state.writes).toHaveLength(0);
    expect(state.reads.length - reads0).toBe(0);
  });

  // 军师复审退回 R5-2 兼容回退：旧版可改的 `09:00+0800` 和 `17:00Z` 现返回 400。允许省略秒
  // 并按零秒核对；floating 省秒输出保留原样式（墙钟语义不变）。
  it('微信内确认：待办省秒格式改期——09:00+0800 与 17:00Z 正常，浮动省秒保留样式', async () => {
    const a = await seed(account('write-todo-omit-seconds'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    // commit 后 mock 会替换任务对象（旧引用失效），改值前重新取当前对象。
    const setS = (patch: Record<string, unknown>) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === 'S');
      expect(item).toBeTruthy();
      if (item) Object.assign(item, patch);
    };
    // (1) 09:00+0800（省秒）：改到 5 日 → 当地 08:00–09:00 保留＝2027-01-05T00:00Z–01:00Z。
    setS({ timeZone: 'Asia/Shanghai', isAllDay: false, startDate: '2027-01-04T08:00+0800', dueDate: '2027-01-04T09:00+0800' });
    let preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '省秒改期', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    let id = (preview.body as { data: { id: string } }).data.id;
    const reads0 = state.reads.length;
    let commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed', result: { date: '2027-01-05' } } });
    expect(state.writes).toHaveLength(1);
    expect(state.reads.length - reads0).toBe(2); // 写前重读＋回读。
    let t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-01-05T00:00:00.000Z');
    expect(t?.dueDate).toBe('2027-01-05T01:00:00.000Z');
    // (2) 17:00Z（省秒）：当地 01-05 00:00–01:00 改到 6 日＝2027-01-05T16:00Z–17:00Z（UTC 跨日）。
    state.writes.length = 0;
    setS({ startDate: '2027-01-04T16:00Z', dueDate: '2027-01-04T17:00Z' });
    preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: 'Z 省秒改期', date: '2027-01-06' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    id = (preview.body as { data: { id: string } }).data.id;
    commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed', result: { date: '2027-01-06' } } });
    expect(state.writes).toHaveLength(1);
    t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-01-05T16:00:00.000Z');
    expect(t?.dueDate).toBe('2027-01-05T17:00:00.000Z');
    // (3) 浮动省秒：输出保留省秒样式。
    state.writes.length = 0;
    setS({ startDate: '2027-01-04T09:00', dueDate: '2027-01-04T10:00' });
    preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '浮动省秒', date: '2027-01-05' } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    id = (preview.body as { data: { id: string } }).data.id;
    commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed', result: { date: '2027-01-05' } } });
    expect(state.writes).toHaveLength(1);
    t = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    expect(t?.startDate).toBe('2027-01-05T09:00');
    expect(t?.dueDate).toBe('2027-01-05T10:00');
  });

  // 队长 R5 核验项：异常回读（非法偏移／非法类型）保号待查、只查不补写——恢复后只查原任务
  // 一次、核实清号、不重写（写累计保持 1）。
  it('微信内确认：待办修改回读非法偏移/非法类型——保号待查，恢复只查原号清号不重写', async () => {
    const a = await seed(account('write-todo-r5-bad-readback'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const s = (state.tasksByProject.p1 ?? []).find(item => item.id === 'S');
    s.timeZone = 'Asia/Shanghai';
    s.isAllDay = false;
    let mode: 'badOffset' | 'badType' | 'clean' = 'badOffset';
    // 只在写入发生后才置坏回读（写前重读时 writes 仍为 0，不受污染）。
    state.onTaskGet = async (taskId: string) => {
      const item = (state.tasksByProject.p1 ?? []).find(candidate => candidate.id === taskId);
      if (!item || taskId !== 'S' || !state.writes.length) return;
      if (mode === 'badOffset') {
        item.startDate = '2027-01-05T01:00:00.000+25:00';
        item.dueDate = '2027-01-05T02:00:00.000+25:00';
      } else if (mode === 'badType') {
        item.startDate = false;
      } else {
        item.startDate = '2027-01-05T01:00:00.000Z';
        item.dueDate = '2027-01-05T02:00:00.000Z';
      }
    };
    try {
      const preview = await callAgent('preview', { module: 'done', action: 'update', target: 'S', change: { title: '改期核实', date: '2027-01-05' } }, { wxUin: uinA });
      expect(preview.status).toBe(200);
      const id = (preview.body as { data: { id: string } }).data.id;
      const reads0 = state.reads.length;
      expect((await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1);
      expect(state.reads.length - reads0).toBe(2); // 写前重读＋回读。
      expect((await callAgent('status', {}, { wxUin: uinA })).body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'done' } });
      // 异常回读（非法偏移 +25:00）：保号、只查不补写。
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1);
      // 异常回读（非法类型 false）：仍保号、仍只查不补写。
      mode = 'badType';
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'pending' } });
      expect(state.writes).toHaveLength(1);
      // 恢复：回读与写入值一致 → 原号查询完成清号、不重写（写累计仍 1、只查原任务一次）。
      mode = 'clean';
      const reads1 = state.reads.length;
      expect((await callAgent('result', { id }, { wxUin: uinA })).body).toMatchObject({ data: { state: 'completed' } });
      expect(state.reads.length - reads1).toBe(1);
      expect(((await callAgent('status', {}, { wxUin: uinA })).body as { data: { pendingOperationId?: string } }).data.pendingOperationId).toBeUndefined();
      expect(state.writes).toHaveLength(1);
    } finally {
      state.onTaskGet = undefined;
    }
  });

  // 微信内确认固化：新增待办到期边界——到期前/到期时/到期后的原号查询语义，以及到期 commit
  // 经原子 claim 到期分支返 expired、零上游写入。待核实/部分完成/已完成不得误判过期。
  it('微信内确认：新增待办到期边界——到期前 pending、到期时及到期后 expired，到期 commit 零上游写入，待核实/部分完成/已完成不误判', async () => {
    const a = await seed(account('write-wechat-expiry'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const preview = await callAgent('preview', { module: 'done', action: 'add', target: 'p1', change: { title: '微信内确认到期边界', date: null } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const id = (preview.body as { data: { id: string } }).data.id;
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const key = bonlifePreviewKey(id);
    const record = await kv.get<{ status: string; expiresAt: number }>(key);
    expect(record?.status).toBe('pending');
    const readState = async () => {
      const result = await callAgent('result', { id }, { wxUin: uinA });
      expect(result.status).toBe(200);
      return (result.body as { data: { state: string } }).data.state;
    };
    // 到期前/到期时（expiresAt <= now，与绑定确认同口径）/到期后——用记录到期时间
    // 对照真实时钟（不动全局 fake timers，避免跨用例干扰）。
    await kv.set(key, { ...record, expiresAt: Date.now() + 60_000 });
    expect(await readState()).toBe('pending');
    await kv.set(key, { ...record, expiresAt: Date.now() });
    expect(await readState()).toBe('expired');
    await kv.set(key, { ...record, expiresAt: Date.now() - 60_000 });
    expect(await readState()).toBe('expired');
    // 到期后 commit（微信小工具签名纯 id）——经原子 claim 到期分支返 expired、零上游写入、
    // 存储按既有 claim 到期语义标 expired（非本次改动新引入）。
    const commit = await callAgent('commit', { id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'expired' } });
    expect(state.created).toHaveLength(0);
    expect(state.writes).toHaveLength(0);
    expect((await kv.get<{ status: string }>(key))?.status).toBe('expired');
    // 已发出待核实（uncertain）、部分完成（partial）、已完成（done）——同样到期条件下
    // 一律不误判过期（对外状态维持既有映射）。
    for (const [stored, external] of [['uncertain', 'pending'], ['partial', 'partial'], ['done', 'completed']] as const) {
      const current = await kv.get<Record<string, unknown>>(key);
      await kv.set(key, { ...current, status: stored, expiresAt: Date.now() - 60_000 });
      expect(await readState(), stored).toBe(external);
    }
    expect(state.created).toHaveLength(0);
    expect(state.writes).toHaveLength(0);
  });

  it('取消零写入，确认仅写一次，重复和并发提交不重复写，超时保持待核对', async () => {
    const a = await seed(account('write-a'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    tickStates.set('token-w', state);
    await attachConnection(a.user.accountId, 'token-w');
    const previewAdd = async (title: string, date: string | null = null, target = 'p1') => {
      const result = await callAgent('preview', {
        module: 'done', action: 'add', target, change: { title, date },
      }, { wxUin: uinA });
      expect(result.status).toBe(200);
      return (result.body as { data: { id: string; before: unknown; after: string; target: string; date: string | null; scope: string } }).data;
    };

    // 未指定清单时返回选择项
    const choices = await callAgent('preview', { module: 'done', action: 'add', change: { title: '验收选择', date: null } }, { wxUin: uinA });
    expect(choices.body).toMatchObject({ ok: true, data: { choices: expect.arrayContaining([{ id: 'p1', label: '清单1' }, { id: 'p2', label: '清单2' }]) } });
    expect(state.created).toHaveLength(0);

    const cancelled = await previewAdd('验收取消');
    expect(cancelled.before).toBeNull();
    expect(cancelled.after).toBe('验收取消');
    expect(cancelled.target).toBe('清单1');
    expect(cancelled.date).toBeNull();
    const cancelResult = await callAgent('cancel', { id: cancelled.id }, { wxUin: uinA });
    expect(cancelResult.body).toMatchObject({ ok: true, data: { scope: cancelled.scope, state: 'cancelled' } });
    expect(state.created).toHaveLength(0);
    const commitCancelled = await callAgent('commit', { id: cancelled.id }, { wxUin: uinA });
    expect(commitCancelled.body).toMatchObject({ data: { state: 'cancelled' } });
    expect(state.created).toHaveLength(0);

    const accepted = await previewAdd('验收A本轮1', '2026-12-22');
    const commit = await callAgent('commit', { id: accepted.id }, { wxUin: uinA });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ ok: true, data: { scope: accepted.scope, state: 'completed', result: { title: '验收A本轮1', projectId: 'p1', date: '2026-12-22' } } });
    expect(state.created).toHaveLength(1);
    const repeat = await callAgent('commit', { id: accepted.id }, { wxUin: uinA });
    expect(repeat.body).toMatchObject({ data: { state: 'completed' } });
    expect(state.created).toHaveLength(1);

    const concurrent = await previewAdd('验收并发');
    const [left, right] = await Promise.all([
      callAgent('commit', { id: concurrent.id }, { wxUin: uinA }),
      callAgent('commit', { id: concurrent.id }, { wxUin: uinA }),
    ]);
    expect(state.created).toHaveLength(2);
    const states = [left, right].map(item => (item.body as { data?: { state?: string } }).data?.state);
    // D.1 首审修正说明：并发竞态窗口的读取时点不固定——一方进入执行（上游实收恰
    // 一条，即上方 created 计数）；另一方的响应取决于其读取存储状态的时点：胜者
    // 完成前读到为 pending（待核实），完成后读到则幂等回放已存 completed（零新增
    // 写入）。两种结果都在 D4「只一方进入执行、上游实收无重复」不变量内；测试替身
    // （vi.mock）改变了模块求值时序，竞态窗口的具体落点随之变化，故本断言只固定
    // 不变量、不固定竞态窗口时点。生产路径（真实模块、注册表恒空）行为不受影响。
    expect(states.every(value => value === 'completed' || value === 'pending')).toBe(true);

    const timeoutPreview = await previewAdd('验收超时');
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'POST' && url.pathname.endsWith('/task')) throw new Error('network down');
      return realFetch(input, init);
    });
    const uncertain = await callAgent('commit', { id: timeoutPreview.id }, { wxUin: uinA });
    expect((uncertain.body as { data: { state: string } }).data.state).toBe('pending');
    expect(state.created).toHaveLength(2);
    const retry = await callAgent('commit', { id: timeoutPreview.id }, { wxUin: uinA });
    expect((retry.body as { data: { state: string } }).data.state).toBe('pending');
    expect(state.created).toHaveLength(2);
    vi.stubGlobal('fetch', realFetch);

    const b = await seed(account('write-b'));
    await bindSite(uinB, b.cookie);
    expect((await callAgent('commit', { id: accepted.id }, { wxUin: uinB })).status).toBe(404);
    expect((await callAgent('result', { id: accepted.id }, { wxUin: uinB })).status).toBe(404);

    const pending = await previewAdd('验收撤权');
    const { kv } = await import('./_storage.js');
    const binding = await kv.get<{ bindingId: string }>(`auth:wx-bind:v1:mt:${APP_NEW}:${uinA}`);
    const bind = (await import('./_bonfitBindRoute.js')).default;
    await call(bind, request('POST', { action: 'revoke', bindingId: binding!.bindingId }, { cookie: a.cookie }));
    const afterRevoke = await callAgent('commit', { id: pending.id }, { wxUin: uinA });
    expect(afterRevoke.status).toBe(403);
    expect((afterRevoke.body as { error: { code: string } }).error.code).toBe('UNBOUND');
    expect(state.created).toHaveLength(2);

    const api = (await import('./_ticktickTrips.js')).TickTickOpenApiClient;
    const { decryptTickTickToken, TICKTICK_CONNECTION_KEY } = await import('./_ticktickTrips.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const connection = await runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return accountKv.get<{ encryptedToken: { data: string } }>(TICKTICK_CONNECTION_KEY);
    });
    const token = decryptTickTickToken(connection!.encryptedToken as never, 'synthetic-sync-secret');
    const fakeApi = new api(token);
    const writes = [vi.spyOn(fakeApi, 'createTask'), vi.spyOn(fakeApi, 'updateTask'), vi.spyOn(fakeApi, 'deleteTask')];
    const { inspectTickTickTaskDate } = await import('./_ticktickTaskStatus.js');
    const readback = await inspectTickTickTaskDate(fakeApi, '验收A本轮1', { locationTags: [] }, new Date('2027-01-04T04:00:00Z'));
    expect(readback.tasks).toHaveLength(1);
    expect(readback.tasks[0].current.title).toBe('验收A本轮1');
    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
  });
});

describe('Orche 今日视图与重排试算', () => {
  const TODAY = '2027-01-04';
  const sh = (value: string) => `${TODAY}T${value}:00+08:00`;

  async function seedOrche(options: { withOutlook?: boolean; busyAtEight?: boolean; wxUin?: string; token?: string; username?: string; selectedIds?: string[]; planMissing?: boolean; budgetMinutes?: number; extraTasks?: Array<Record<string, unknown>> } = {}) {
    const wxUin = options.wxUin ?? uinA;
    const token = options.token ?? 'token-o';
    const a = await seed(account(options.username ?? 'orche-a'));
    await bindSite(wxUin, a.cookie);
    const state = makeTickState();
    state.projects = [{ id: 'p1', name: '清单1' }];
    state.inbox.tasks = [
      task('unscheduled', 'inbox', '测试未排期待办', { priority: 1 }),
      task('unscheduled', 'inbox', '测试未排期待办', { priority: 1 }),
    ];
    state.tasksByProject = {
      p1: [
        task('repeat', 'p1', '测试重复待办', {
          priority: 1, repeatFlag: 'RRULE:FREQ=DAILY', isAllDay: false,
          startDate: sh('19:30').replace('+08:00', '+0800'), dueDate: sh('20:00').replace('+08:00', '+0800'),
        }),
        task('dated-unscheduled', 'p1', '测试有日期但没排进去', {
          priority: 1, isAllDay: true, dueDate: sh('00:00').replace('+08:00', '+0800'),
        }),
        task('done', 'p1', '测试已完成待办', {
          status: 2, completedTime: '2027-01-04T02:00:00.000+0000', dueDate: sh('00:00').replace('+08:00', '+0800'),
        }),
        ...(options.busyAtEight ? [task('busy', 'p1', '晚上八点已有安排', {
          priority: 1, isAllDay: false,
          startDate: sh('20:00').replace('+08:00', '+0800'), dueDate: sh('20:30').replace('+08:00', '+0800'),
        })] : []),
        ...(options.extraTasks ?? []),
      ],
    };
    tickStates.set(token, state);
    await attachConnection(a.user.accountId, token);
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { DAILY_PLAN_SETTINGS_KEY, DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(a.user.accountId);
      await accountKv.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: options.budgetMinutes ?? 180, orcheWindow: { start: '18:00', end: '21:00' } });
      if (!options.planMissing) {
        const selectedIds = options.selectedIds ?? [];
        await accountKv.set(DAILY_PLAN_KEY, {
          connectionId: createHash('sha256').update(token).digest('hex'), history: [], deadlines: {},
          briefing: {
            date: TODAY, generatedAt: `${TODAY}T12:00:00+08:00`,
            selected: selectedIds.map(id => ({ id, projectId: planTasks[id]?.projectId ?? 'p1', title: planTasks[id]?.title ?? id, minutes: 15, reasons: [] })),
            breakdown: { remainingWindows: [{ start: `${TODAY}T20:00:00+08:00`, end: `${TODAY}T21:00:00+08:00` }], windowMinutes: 180, occupiedMinutes: 90, freeMinutes: 90,
              important: [], fixedAdditionalMinutes: 0, afterReservationsMinutes: 90, bufferMinutes: 0, allocationRatio: 1,
              afterBufferMinutes: 90, dailyLimitMinutes: 180, completedTodayMinutes: 0, dailyLimitReductionMinutes: 0,
              newTaskCapacityMinutes: 60, cycleTargetMinutes: 60, unallocatedMinutes: 0 },
          },
        });
      }
      if (options.withOutlook !== false) {
        await accountKv.set('outlook:calendar-connection:v1', { id: 'outlook-1', encrypted: 'synthetic' });
        await accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-1', syncedAt: new Date().toISOString() });
        await accountKv.set('outlook:calendar-snapshots:v1', {
          connectionId: 'outlook-1', requestedAt: Date.parse('2027-01-04T04:00:00Z'),
          snapshots: [{
            startDate: '2026-12-21', endDate: '2027-02-05',
            availability: {
              startDate: '2026-12-21', endDate: '2027-02-05',
              events: [
                { id: 'outlook-A', title: '测试固定日程', start: sh('18:00'), end: sh('19:00') },
                { id: 'outlook-B', title: '测试冲突日程', start: sh('18:30'), end: sh('19:30') },
              ] as never,
            },
          }],
        });
      }
    });
    return { a, state };
  }


  async function withoutOutlookConnection<T>(accountId: string, work: () => Promise<T>): Promise<T> {
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const inAccount = <U>(fn: () => Promise<U>) => runAccountRequest(() => {
      authorizeAccountScope(accountId);
      return fn();
    });
    const connection = await inAccount(() => accountKv.get<unknown>('outlook:calendar-connection:v1'));
    const status = await inAccount(() => accountKv.get<unknown>('outlook:calendar-read-status:v1'));
    await inAccount(async () => {
      await accountKv.del('outlook:calendar-connection:v1');
      await accountKv.del('outlook:calendar-read-status:v1');
    });
    try { return await work(); }
    finally {
      await inAccount(async () => {
        if (connection) await accountKv.set('outlook:calendar-connection:v1', connection);
        if (status) await accountKv.set('outlook:calendar-read-status:v1', status);
      });
    }
  }

  const planTasks: Record<string, { projectId: string; title: string }> = {
    'dated-unscheduled': { projectId: 'p1', title: '测试有日期但没排进去' },
    unscheduled: { projectId: 'inbox', title: '测试未排期待办' },
    big: { projectId: 'p1', title: '大任务 120分钟' },
    repeat: { projectId: 'p1', title: '测试重复待办' },
  };
  async function updatePlanSnapshot(accountId: string, token: string, selectedIds: string[], remainingWindows: Array<{ start: string; end: string }>, slots: Record<string, { start: string; end: string }> = {}) {
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { DAILY_PLAN_KEY, PLAN_SAVE_SEQ_KEY } = await import('./_ticktickDailyPlan.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      const saveSeq = await accountKv.incr(PLAN_SAVE_SEQ_KEY);
      await accountKv.set(DAILY_PLAN_KEY, {
        connectionId: createHash('sha256').update(token).digest('hex'), history: [], deadlines: {},
        briefing: {
          date: TODAY, generatedAt: `${TODAY}T12:00:00+08:00`, saveSeq,
          selected: selectedIds.map(id => ({ id, projectId: planTasks[id]?.projectId ?? 'p1', title: planTasks[id]?.title ?? id, minutes: 15, reasons: [], ...(slots[id] ? { start: slots[id].start, end: slots[id].end } : {}) })),
          inputs: selectedIds.map(id => ({ id, projectId: planTasks[id]?.projectId ?? 'p1', title: planTasks[id]?.title ?? id, status: 0,
            ...(slots[id] ? { isAllDay: false, startDate: slots[id].start, dueDate: slots[id].end, timeZone: 'Asia/Shanghai' } : { isAllDay: true, tags: [] }) })),
          breakdown: { remainingWindows, windowMinutes: 180, occupiedMinutes: 90, freeMinutes: 90,
            important: [], fixedAdditionalMinutes: 0, afterReservationsMinutes: 90, bufferMinutes: 0, allocationRatio: 1,
            afterBufferMinutes: 90, dailyLimitMinutes: 180, completedTodayMinutes: 0, dailyLimitReductionMinutes: 0,
            newTaskCapacityMinutes: 60, cycleTargetMinutes: 60, unallocatedMinutes: 0 },
        },
      });
    });
  }


  async function saveActualPlan(accountId: string, token: string, tickState: TickState, date = TODAY, budgetMinutes = 180) {
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { planTickTickDay, DAILY_PLAN_KEY, PLAN_SAVE_SEQ_KEY } = await import('./_ticktickDailyPlan.js');
    const { dailyPlanHistoryKey } = await import('./_ticktickPlanDetails.js');
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of [...tickState.inbox.tasks, ...Object.values(tickState.tasksByProject).flat()]) {
      if (!byId.has(String(item.id))) byId.set(String(item.id), item);
    }
    const tasks = [...byId.values()].map(item => ({ ...item })) as never[];
    const availability = {
      startDate: '2026-12-07', endDate: '2027-02-05',
      events: date === TODAY ? [
        { title: '测试固定日程', start: `${TODAY}T18:00:00+08:00`, end: `${TODAY}T19:00:00+08:00` },
        { title: '测试冲突日程', start: `${TODAY}T18:30:00+08:00`, end: `${TODAY}T19:30:00+08:00` },
      ] : [],
    };
    const planState = { connectionId: createHash('sha256').update(token).digest('hex'), history: [], deadlines: {} };
    planTickTickDay({
      tasks, calendarState: {}, today: date, state: planState as never,
      budgetMinutes, availability, availabilityProfile: 'day', timezone: 'Asia/Shanghai', now: new Date(),
    });
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      if (planState.briefing) planState.briefing.saveSeq = await accountKv.incr(PLAN_SAVE_SEQ_KEY);
      await accountKv.set(DAILY_PLAN_KEY, planState);
      if (planState.briefing?.date) {
        await accountKv.set(dailyPlanHistoryKey(planState.briefing.date), { connectionId: planState.connectionId, briefing: planState.briefing }, { ex: 8 * 86400 });
      }
    });
    return planState;
  }


  async function storedExpiry(key: string): Promise<number | null> {
    const rows = await client.execute({ sql: 'SELECT expires_at FROM storage_keys WHERE key=?', args: [key] });
    const value = rows.rows[0]?.expires_at;
    return value == null ? null : Number(value);
  }

  async function swapPlanSlots(accountId: string, idA: string, idB: string) {
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      const saved = await accountKv.get<{ briefing?: { selected?: Array<Record<string, unknown>> } }>(DAILY_PLAN_KEY);
      const selected = saved?.briefing?.selected ?? [];
      const a = selected.find(item => item.id === idA); const b = selected.find(item => item.id === idB);
      if (a && b) { const tmp = { start: a.start, end: a.end }; a.start = b.start; a.end = b.end; b.start = tmp.start; b.end = tmp.end; }
      await accountKv.set(DAILY_PLAN_KEY, saved);
    });
  }

  async function setupSameDayScenario() {
    const seeded = await seedOrche({
      budgetMinutes: 30, selectedIds: [],
      extraTasks: [
        task('root', 'p1', '出门todo模版', { isAllDay: true, dueDate: '2027-01-10T00:00:00+0800' }),
        task('evening-a', 'p1', '测试晚间 A', { isAllDay: false, timeZone: 'Asia/Shanghai', startDate: sh('20:00'), dueDate: sh('20:15') }),
        task('evening-b', 'p1', '测试晚间 B', { isAllDay: false, timeZone: 'Asia/Shanghai', startDate: sh('20:15'), dueDate: sh('20:30') }),
      ],
    });
    seeded.state.inbox.tasks = [];
    seeded.state.tasksByProject.p1 = seeded.state.tasksByProject.p1.filter(item => item.id !== 'dated-unscheduled');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(seeded.a.user.accountId); return read(); });
    await scope(async () => {
      const key = 'outlook:calendar-snapshots:v1';
      const input = await accountKv.get<{ snapshots: Array<Record<string, unknown>> }>(key);
      if (!input) throw Error('missing synthetic Outlook fixture');
      await accountKv.set(key, { ...input, snapshots: input.snapshots.map(snapshot => ({ ...snapshot, tags: {} })) });
    });
    const ticktick = (await import('./ticktick-trips.js')).default;
    const webSave = async () => withoutOutlookConnection(seeded.a.user.accountId, async () => {
      vi.stubEnv('VERCEL', '');
      try {
        const response = await call(ticktick, request('POST', undefined, { cookie: seeded.a.cookie, 'x-forwarded-proto': 'https' }, { action: 'briefing', format: 'json' }));
        expect(response).toMatchObject({ status: 200, body: { date: TODAY } });
        const { readTickTickPlanDetailsFor } = await import('./_ticktickPlanDetails.js');
        return scope(() => readTickTickPlanDetailsFor(TODAY));
      } finally { vi.stubEnv('VERCEL', '1'); }
    });
    return { ...seeded, scope, accountKv, ticktick, webSave };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1 月 4 日样本：两个未排期项、可用时段和分配按实际规则算出', async () => {
    const { state } = await seedOrche();
    const today = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(today.status).toBe(200);
    const data = (today.body as { data: {
      scope: string; date: string; completeness: string; missingSources: string[];
      snapshot: {
        generatedAt: string;
        allocation: { windowMinutes: number; occupiedMinutes: number; freeMinutes: number; newTaskCapacityMinutes: number };
        availableWindows: Array<{ start: string; end: string }>;
        timeline: Array<{ id: string; title: string; source: string; start: string; end: string; conflict: boolean }>;
        unplanned: Array<{ id: string; title: string; date?: string }>;
      };
    } }).data;
    expect(data).toMatchObject({ date: TODAY, completeness: 'complete', missingSources: [] });
    expect(data.scope).toMatch(/^bl1_/);
    expect(data.snapshot.generatedAt).toBe('2027-01-04T12:00:00+08:00');
    expect(data.snapshot.allocation).toEqual({ windowMinutes: 180, occupiedMinutes: 90, freeMinutes: 90, newTaskCapacityMinutes: 60 });
    expect(data.snapshot.availableWindows).toEqual([{ start: '2027-01-04T20:00:00+08:00', end: '2027-01-04T21:00:00+08:00' }]);
    expect(data.snapshot.timeline.map(item => [item.id, item.source, item.conflict])).toEqual([
      ['outlook-A', 'outlook', true], ['outlook-B', 'outlook', true], ['repeat', 'ticktick', false],
    ]);
    expect(data.snapshot.unplanned).toEqual([
      { id: 'dated-unscheduled', title: '测试有日期但没排进去', date: TODAY },
      { id: 'unscheduled', title: '测试未排期待办' },
    ]);
    vi.setSystemTime(new Date('2027-01-04T04:30:00Z'));
    const later = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect((later.body as { data: { snapshot: { generatedAt: string } } }).data.snapshot.generatedAt).toBe('2027-01-04T12:00:00+08:00');
    expect(state.writes).toHaveLength(0);
  });

  it('缺 Outlook 标未查全且试算禁用确认；缺 TickTick 返回未连接', async () => {
    const { state } = await seedOrche({ withOutlook: false });
    const query = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(query.body).toMatchObject({ data: { completeness: 'partial', missingSources: ['outlook'] } });
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    expect((preview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(false);
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'conflict' } });
    expect(state.writes).toHaveLength(0);

    const b = await seed(account('orche-b'));
    await bindSite(uinB, b.cookie);
    const unconnected = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinB });
    expect(unconnected.body).toMatchObject({ ok: true, data: { completeness: 'unconnected', missingSources: ['ticktick'], snapshot: null } });
    const previewB = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinB });
    expect(previewB.status).toBe(409);
  });

  it('网页快照缺失或过期时禁用确认；plan-details 缺失仍保留可查快照并标未查全', async () => {
    const missing = await seedOrche({ planMissing: true });
    const query = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(query.body).toMatchObject({ ok: true, data: { completeness: 'partial', missingSources: ['orche'], snapshot: {
      generatedAt: `${TODAY}T12:00:00+08:00`,
      timeline: expect.arrayContaining([expect.objectContaining({ id: 'repeat', source: 'ticktick' })]),
      unplanned: expect.arrayContaining([
        expect.objectContaining({ id: 'dated-unscheduled' }),
        expect.objectContaining({ id: 'unscheduled' }),
      ]),
    } } });
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect(preview.body).toMatchObject({ ok: true, data: { canCommit: false } });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'conflict' } });
    expect(missing.state.writes).toHaveLength(0);
  });

  it('Outlook 读取失败只标 outlook，仍读待办并保留未排期；试算不可确认', async () => {
    const { state } = await seedOrche();
    const { kv: rawKv } = await import('./_storage.js');
    const originalGet = rawKv.get.bind(rawKv);
    let outlookHits = 0;
    let failOutlook = true;
    const getSpy = vi.spyOn(rawKv, 'get').mockImplementation((async (key: unknown, ...rest: unknown[]) => {
      if (failOutlook && String(key).endsWith('outlook:calendar-snapshots:v1')) {
        outlookHits += 1;
        throw new Error('synthetic outlook read failure');
      }
      return (originalGet as (...args: unknown[]) => Promise<unknown>)(key, ...rest);
    }) as never);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const query = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(outlookHits).toBe(1);
      expect(query.status).toBe(200);
      const data = (query.body as { data: {
        completeness: string; missingSources: string[];
        snapshot: { timeline: Array<{ id: string; source: string }>; unplanned: Array<{ id: string }>; allocation: Record<string, number> };
      } }).data;
      expect(data.completeness).toBe('partial');
      expect(data.missingSources).toEqual(['outlook']);
      expect(data.snapshot.timeline.map(item => [item.id, item.source])).toEqual([['repeat', 'ticktick']]);
      expect(data.snapshot.unplanned.map(item => item.id)).toEqual(['dated-unscheduled', 'unscheduled']);
      expect(data.snapshot.allocation).toMatchObject({ windowMinutes: 180, occupiedMinutes: 0, freeMinutes: 180, newTaskCapacityMinutes: 150 });
      const tickRequests = fetchSpy.mock.calls.filter(call => String(call[0]).includes('/open/v1'));
      expect(tickRequests).toHaveLength(4);
      const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
      expect(outlookHits).toBe(2);
      expect(preview.status).toBe(200);
      expect((preview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(false);
      expect(state.writes).toHaveLength(0);
    } finally {
      failOutlook = false;
      getSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('Outlook 同步失败时 Orche 标 outlook 未查全；试算禁用；原预览确认冲突且零写入；恢复后完整', async () => {
    const { a, state } = await seedOrche();
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { OUTLOOK_READ_STATUS_KEY } = await import('./_bonCal/repository.js');
    const inAccount = <T>(fn: () => Promise<T>) => runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return fn();
    });
    await inAccount(async () => {
      await accountKv.set('outlook:calendar-connection:v1', { id: 'outlook-1', encrypted: 'synthetic' });
      await accountKv.set(OUTLOOK_READ_STATUS_KEY, { connectionId: 'outlook-1', syncedAt: new Date().toISOString() });
    });
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((preview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(true);
    const id = (preview.body as { data: { id: string } }).data.id;

    await inAccount(() => accountKv.set(OUTLOOK_READ_STATUS_KEY, { connectionId: 'outlook-1', error: '日历读取失败' }));
    const failed = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(failed.body).toMatchObject({ ok: true, data: { completeness: 'partial', missingSources: ['outlook'] } });
    expect((failed.body as { data: { snapshot: { timeline: Array<{ id: string }>; unplanned: Array<{ id: string }> } } }).data.snapshot.timeline.map(item => item.id))
      .toEqual(['outlook-A', 'outlook-B', 'repeat']);
    expect((failed.body as { data: { snapshot: { unplanned: Array<{ id: string }> } } }).data.snapshot.unplanned.map(item => item.id))
      .toEqual(['dated-unscheduled', 'unscheduled']);
    const failedPreview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((failedPreview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(false);
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'conflict' } });
    expect(state.writes).toHaveLength(0);

    await inAccount(() => accountKv.set(OUTLOOK_READ_STATUS_KEY, { connectionId: 'outlook-1', syncedAt: new Date().toISOString() }));
    const restored = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(restored.body).toMatchObject({ ok: true, data: { completeness: 'complete', missingSources: [] } });
    expect((restored.body as { data: { snapshot: { availableWindows: Array<{ start: string; end: string }>; unplanned: Array<{ id: string }> } } }).data.snapshot.availableWindows)
      .toEqual([{ start: `${TODAY}T20:00:00+08:00`, end: `${TODAY}T21:00:00+08:00` }]);
    expect((restored.body as { data: { snapshot: { unplanned: Array<{ id: string }> } } }).data.snapshot.unplanned.map(item => item.id))
      .toEqual(['dated-unscheduled', 'unscheduled']);

    await inAccount(() => accountKv.set('outlook:calendar-snapshots:v1', {
      connectionId: 'outlook-1', requestedAt: Date.now(), policy: 'balanced',
      snapshots: [{ startDate: '2027-01-05', endDate: '2027-02-05', tags: {}, availability: { startDate: '2027-01-05', endDate: '2027-02-05', events: [] } }],
    }));
    const uncovered = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(uncovered.body).toMatchObject({ ok: true, data: { completeness: 'partial', missingSources: ['outlook'] } });
    const uncoveredPreview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((uncoveredPreview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(false);
  });

  it('缺连接只留旧快照不采信；正常断开对照；有效连接重试算确认一次', async () => {
    const { a, state } = await seedOrche();
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { OUTLOOK_CONNECTION_KEY, OUTLOOK_READ_STATUS_KEY, disconnectOutlookCalendar } = await import('./_bonCal/repository.js');
    const inAccount = <T>(fn: () => Promise<T>) => runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return fn();
    });
    const savedConnection = await inAccount(() => accountKv.get<unknown>(OUTLOOK_CONNECTION_KEY));
    const savedStatus = await inAccount(() => accountKv.get<unknown>(OUTLOOK_READ_STATUS_KEY));
    const savedSnapshot = await inAccount(() => accountKv.get<unknown>('outlook:calendar-snapshots:v1'));
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((preview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(true);
    const id = (preview.body as { data: { id: string } }).data.id;

    // Snapshot-only isolated DB: connection and sync status absent, old snapshot remains.
    await inAccount(async () => {
      await accountKv.del(OUTLOOK_CONNECTION_KEY);
      await accountKv.del(OUTLOOK_READ_STATUS_KEY);
    });
    const snapshotOnly = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(snapshotOnly.body).toMatchObject({ ok: true, data: { completeness: 'partial', missingSources: ['outlook'] } });
    expect((snapshotOnly.body as { data: { snapshot: { timeline: Array<{ id: string }>; unplanned: Array<{ id: string }> } } }).data.snapshot.timeline.map(item => item.id))
      .toEqual(['repeat']);
    expect((snapshotOnly.body as { data: { snapshot: { unplanned: Array<{ id: string }> } } }).data.snapshot.unplanned.map(item => item.id))
      .toEqual(['dated-unscheduled', 'unscheduled']);
    const snapshotOnlyPreview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((snapshotOnlyPreview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(false);
    const snapshotOnlyCommit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(snapshotOnlyCommit.body).toMatchObject({ data: { state: 'conflict' } });
    expect(state.writes).toHaveLength(0);

    // Normal disconnect control: restore connection, then use the real disconnect path.
    await inAccount(async () => {
      if (savedConnection) await accountKv.set(OUTLOOK_CONNECTION_KEY, savedConnection);
      if (savedStatus) await accountKv.set(OUTLOOK_READ_STATUS_KEY, savedStatus);
      if (savedSnapshot) await accountKv.set('outlook:calendar-snapshots:v1', savedSnapshot);
      await disconnectOutlookCalendar();
    });
    const disconnected = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(disconnected.body).toMatchObject({ ok: true, data: { completeness: 'partial', missingSources: ['outlook'] } });
    expect((disconnected.body as { data: { snapshot: { timeline: Array<{ id: string }> } } }).data.snapshot.timeline.map(item => item.id))
      .toEqual(['repeat']);
    const disconnectedPreview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((disconnectedPreview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(false);

    // Valid connection + successful sync record: new preview/commit executes once.
    await inAccount(async () => {
      if (savedConnection) await accountKv.set(OUTLOOK_CONNECTION_KEY, savedConnection);
      if (savedStatus) await accountKv.set(OUTLOOK_READ_STATUS_KEY, savedStatus);
      if (savedSnapshot) await accountKv.set('outlook:calendar-snapshots:v1', savedSnapshot);
    });
    const restored = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(restored.body).toMatchObject({ ok: true, data: { completeness: 'complete', missingSources: [] } });
    const validPreview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((validPreview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(true);
    const validId = (validPreview.body as { data: { id: string } }).data.id;
    const validCommit = await callAgent('commit', { id: validId }, { wxUin: uinA });
    expect(validCommit.body).toMatchObject({ data: { state: 'pending' } });
    expect(state.writes).toHaveLength(2);
  });

  it('真正的 TickTick 读取故障只标 ticktick，不误报 Outlook', async () => {
    const { state } = await seedOrche();
    state.fail = { path: '/task/filter', status: 503 };
    const query = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(query.status).toBe(200);
    const data = (query.body as { data: { completeness: string; missingSources: string[]; snapshot: { timeline: Array<{ id: string; source: string }> } | null } }).data;
    expect(data.completeness).toBe('partial');
    expect(data.missingSources).toEqual(['ticktick']);
    expect(data.snapshot?.timeline.map(item => [item.id, item.source])).toEqual([['outlook-A', 'outlook'], ['outlook-B', 'outlook']]);
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    expect((preview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(false);
    expect(state.writes).toHaveLength(0);
  });

  it('确认前复查 Outlook 或 TickTick 失败时不写待办', async () => {
    const first = await seedOrche();
    const previewA = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((previewA.body as { data: { canCommit: boolean } }).data.canCommit).toBe(true);
    const idA = (previewA.body as { data: { id: string } }).data.id;
    const { kv: rawKv } = await import('./_storage.js');
    const originalGet = rawKv.get.bind(rawKv);
    let failOutlook = true;
    const getSpy = vi.spyOn(rawKv, 'get').mockImplementation((async (key: unknown, ...rest: unknown[]) => {
      if (failOutlook && String(key).endsWith('outlook:calendar-snapshots:v1')) {
        failOutlook = false;
        throw new Error('synthetic outlook recheck failure');
      }
      return (originalGet as (...args: unknown[]) => Promise<unknown>)(key, ...rest);
    }) as never);
    try {
      const commitA = await callAgent('commit', { id: idA }, { wxUin: uinA });
      expect(commitA.body).toMatchObject({ data: { state: 'conflict' } });
      expect(first.state.writes).toHaveLength(0);
    } finally { getSpy.mockRestore(); }

    const second = await seedOrche({ wxUin: uinB, token: 'token-b', username: 'orche-b' });
    const previewB = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinB });
    expect((previewB.body as { data: { canCommit: boolean } }).data.canCommit).toBe(true);
    const idB = (previewB.body as { data: { id: string } }).data.id;
    second.state.fail = { path: '/task/filter', status: 503 };
    const commitB = await callAgent('commit', { id: idB }, { wxUin: uinB });
    expect(commitB.body).toMatchObject({ data: { state: 'conflict' } });
    expect(second.state.writes).toHaveLength(0);
  });

  it('Orche 重排：等 5 秒仍能确认原方案，预留明确显示起止', async () => {
    // 北京时间 20:10，处在可用窗内；预览留 30 分钟运动。
    vi.setSystemTime(new Date('2027-01-04T12:10:00Z'));
    const { state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const previewData = (preview.body as { data: {
      id: string; canCommit: boolean; reservation: { start: string; end: string } | null; changes: unknown[];
    } }).data;
    expect(previewData.canCommit).toBe(true);
    // 预留起点＝当前时间＋1 分钟确认余量，终点＝起点＋30 分钟，起止明确显示。
    expect(previewData.reservation).toEqual({ start: '2027-01-04T20:11:00+08:00', end: '2027-01-04T20:41:00+08:00' });
    const id = previewData.id;

    // 5 秒后无任何其他变化：仍按预览原方案确认，不因时钟走了几秒换方案。
    vi.setSystemTime(new Date('2027-01-04T12:10:05Z'));
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.status).toBe(200);
    const commitData = (commit.body as { data: { state: string; changes: unknown[] | null } }).data;
    expect(commitData.state).not.toBe('conflict');
    expect(commitData.changes).toEqual(previewData.changes);
    expect(state.writes.length).toBeGreaterThan(0);
  });

  it('Orche 重排：预览后任务被真实修改时拒绝旧方案且不写待办', async () => {
    const { state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect((preview.body as { data: { canCommit: boolean } }).data.canCommit).toBe(true);
    const id = (preview.body as { data: { id: string } }).data.id;
    // 真实变更：预览之后重复待办被改名，快照必然不一致。
    const repeat = state.tasksByProject.p1.find(item => item.id === 'repeat');
    expect(repeat).toBeTruthy();
    repeat!.title = '重复待办已改名';
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'conflict' } });
    expect(state.writes).toHaveLength(0);
  });

  it('Orche 重排：预留时段已开始即拒绝、零写，之前仍可确认原方案', async () => {
    // 固定第二组：20:10 预览留 30 分钟 → 预留 20:11–20:41。
    // 20:10:59 仍能留足 30 分钟，按原方案确认；20:11:00 与 20:11:05 预留已开始，拒绝且零写。
    const runAt = async (commitIso: string, wxUin: string, token: string) => {
      vi.setSystemTime(new Date('2027-01-04T12:10:00Z'));
      const { state } = await seedOrche({ wxUin, token });
      const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin });
      const previewData = (preview.body as { data: {
        id: string; canCommit: boolean; reservation: { start: string; end: string } | null;
      } }).data;
      expect(previewData.canCommit).toBe(true);
      expect(previewData.reservation).toEqual({ start: '2027-01-04T20:11:00+08:00', end: '2027-01-04T20:41:00+08:00' });
      vi.setSystemTime(new Date(commitIso));
      const commit = await callAgent('commit', { id: previewData.id }, { wxUin });
      return { writes: state.writes, data: (commit.body as { data: { state: string } }).data };
    };

    const before = await runAt('2027-01-04T12:10:59Z', uinA, 'token-b1');
    expect(before.data.state).not.toBe('conflict');
    expect(before.writes.length).toBeGreaterThan(0);

    const atStart = await runAt('2027-01-04T12:11:00Z', uinB, 'token-b2');
    expect(atStart.data.state).toBe('conflict');
    expect(atStart.writes).toHaveLength(0);

    const afterStart = await runAt('2027-01-04T12:11:05Z', uinC, 'token-b3');
    expect(afterStart.data.state).toBe('conflict');
    expect(afterStart.writes).toHaveLength(0);
  });

  it('Orche 重排：原任务目标时段已过时时拒绝、零写', async () => {
    vi.setSystemTime(new Date('2027-01-04T12:10:00Z'));
    const { state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 0 } }, { wxUin: uinA });
    const previewData = (preview.body as { data: { id: string; canCommit: boolean; changes: unknown[] } }).data;
    expect(previewData.canCommit).toBe(true);
    expect(previewData.changes.length).toBeGreaterThan(0);
    // 余量使目标时段从 20:11 开始；20:11:30 确认：时段已开始（到点），拒绝、零写。
    vi.setSystemTime(new Date('2027-01-04T12:11:30Z'));
    const commit = await callAgent('commit', { id: previewData.id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'conflict' } });
    expect(state.writes).toHaveLength(0);
  });

  it('Orche 重排：空闲窗口给新排目标留确认余量，5 秒后仍按原方案确认', async () => {
    // 窗口 19:00–22:00、无 Outlook 占用、无 repeat 任务：首项不得排在预览时刻整点。
    const seedIdle = async (wxUin: string, token: string) => {
      const seeded = await seedOrche({ wxUin, token });
      const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
      const { kv: accountKv } = await import('./_accountKv.js');
      const { DAILY_PLAN_SETTINGS_KEY } = await import('./_ticktickDailyPlan.js');
      await runAccountRequest(async () => {
        authorizeAccountScope(seeded.a.user.accountId);
        await accountKv.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 180, orcheWindow: { start: '19:00', end: '22:00' } });
        await accountKv.set('outlook:calendar-snapshots:v1', {
          connectionId: 'outlook-1', requestedAt: Date.now(),
          snapshots: [{ startDate: '2026-12-21', endDate: '2027-02-05',
            availability: { startDate: '2026-12-21', endDate: '2027-02-05', events: [] } }],
        });
      });
      seeded.state.tasksByProject.p1 = seeded.state.tasksByProject.p1.filter(item => item.id !== 'repeat');
      return seeded;
    };
    const timedStarts = (changes: Array<{ after: { start: string; end: string } | null }>) =>
      changes.filter(item => item.after && !item.after.start.endsWith('T00:00:00+08:00'))
        .map(item => item.after!.start).sort();

    // 预留 30 分钟：19:15 预览 → 预留 20:00–20:30，首项从 19:16（预览时刻＋1 分钟余量）开始。
    vi.setSystemTime(new Date('2027-01-04T11:15:00Z'));
    const first = await seedIdle(uinA, 'token-i1');
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const previewData = (preview.body as { data: {
      id: string; canCommit: boolean; reservation: { start: string; end: string } | null;
      changes: Array<{ after: { start: string; end: string } | null }>;
    } }).data;
    expect(previewData.canCommit).toBe(true);
    expect(previewData.reservation).toEqual({ start: '2027-01-04T20:00:00+08:00', end: '2027-01-04T20:30:00+08:00' });
    expect(timedStarts(previewData.changes)[0]).toBe('2027-01-04T19:16:00+08:00');
    vi.setSystemTime(new Date('2027-01-04T11:15:05Z'));
    const commit = await callAgent('commit', { id: previewData.id }, { wxUin: uinA });
    expect((commit.body as { data: { state: string } }).data.state).not.toBe('conflict');
    expect(first.state.writes).toHaveLength(2);

    // 零预留同样留余量：首项同样不排在预览时刻整点，5 秒后可确认。
    vi.setSystemTime(new Date('2027-01-04T11:15:00Z'));
    const second = await seedIdle(uinB, 'token-i2');
    const preview2 = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 0 } }, { wxUin: uinB });
    const preview2Data = (preview2.body as { data: {
      id: string; canCommit: boolean; changes: Array<{ after: { start: string; end: string } | null }>;
    } }).data;
    expect(preview2Data.canCommit).toBe(true);
    expect(timedStarts(preview2Data.changes)[0]).toBe('2027-01-04T19:16:00+08:00');
    vi.setSystemTime(new Date('2027-01-04T11:15:05Z'));
    const commit2 = await callAgent('commit', { id: preview2Data.id }, { wxUin: uinB });
    expect((commit2.body as { data: { state: string } }).data.state).not.toBe('conflict');
    expect(second.state.writes).toHaveLength(2);
  });

  it('Orche 重排：读取耗时跨过预留起点时首笔写前重新核时，冲突且零写', async () => {
    vi.setSystemTime(new Date('2027-01-04T12:10:00Z'));
    const { state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const previewData = (preview.body as { data: { id: string; reservation: { start: string } | null } }).data;
    expect(previewData.reservation!.start).toBe('2027-01-04T20:11:00+08:00');

    // 20:10:59 发起确认；确认阶段读取时把时钟推进到 20:11:01，数据不变。
    vi.setSystemTime(new Date('2027-01-04T12:10:59Z'));
    const { kv: rawKv } = await import('./_storage.js');
    const originalGet = rawKv.get.bind(rawKv);
    const getSpy = vi.spyOn(rawKv, 'get').mockImplementation((async (key: unknown, ...rest: unknown[]) => {
      const out = await (originalGet as (...args: unknown[]) => Promise<unknown>)(key, ...rest);
      if (String(key).endsWith('outlook:calendar-snapshots:v1')) vi.advanceTimersByTime(2000);
      return out;
    }) as never);
    try {
      const commit = await callAgent('commit', { id: previewData.id }, { wxUin: uinA });
      expect(commit.body).toMatchObject({ data: { state: 'conflict' } });
    } finally {
      getSpy.mockRestore();
    }
    expect(state.writes).toHaveLength(0);
  });

  it('Orche 重排契约样例：确认/结果/取消实包的 changes、failures、webReadback 均在 data 下', async () => {
    vi.setSystemTime(new Date('2027-01-04T12:10:00Z'));
    await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    const result = await callAgent('result', { id }, { wxUin: uinA });
    const commitData = (commit.body as { data: Record<string, unknown> }).data;
    const resultData = (result.body as { data: Record<string, unknown> }).data;
    // 实测契约：changes/failures/webReadback 直接位于 data 下，未嵌套 result。
    expect(Array.isArray(commitData.changes)).toBe(true);
    expect(Array.isArray(commitData.failures)).toBe(true);
    expect(typeof commitData.webReadback).toBe('string');
    expect(commitData.result).toBeUndefined();
    expect(Array.isArray(resultData.changes)).toBe(true);
    expect(Array.isArray(resultData.failures)).toBe(true);
    expect(resultData.result).toBeUndefined();
    // 取消走专用分支：另一编号的预览作废，state=cancelled，同样在 data 下给 changes/failures。
    const preview2 = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id2 = (preview2.body as { data: { id: string } }).data.id;
    expect(id2).not.toBe(id);
    const cancel = await callAgent('cancel', { id: id2 }, { wxUin: uinA });
    const cancelData = (cancel.body as { data: Record<string, unknown> }).data;
    expect(cancelData.state).toBe('cancelled');
    expect(Array.isArray(cancelData.changes)).toBe(true);
    expect(Array.isArray(cancelData.failures)).toBe(true);
    // eslint-disable-next-line no-console
    console.info('ORCHE_PACKETS ' + JSON.stringify({ preview: preview.body, commit: commit.body, result: result.body, cancel: cancel.body }));
  });

  it('Orche commit/result/cancel 回包回显原操作号、模块与原预留起止；零预留显式 null，旧记录缺字段省略', async () => {
    // 19:30 北京时间预览：预留落在 20:00–20:30，与 a6be6e6 实收样例同口径。
    vi.setSystemTime(new Date('2027-01-04T11:30:00Z'));
    const { state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const offer = (preview.body as { data: { id: string; reservation: { start: string; end: string } | null } }).data;
    // 预览回包即带原起止；+08:00 时区原样保留，不换算成 Z。
    expect(offer.reservation).toEqual({ start: '2027-01-04T20:00:00+08:00', end: '2027-01-04T20:30:00+08:00' });
    const writesBeforeCommit = state.writes.length;
    const commit = await callAgent('commit', { id: offer.id }, { wxUin: uinA });
    expect(commit.status).toBe(200);
    const commitData = (commit.body as { data: Record<string, unknown> }).data;
    // commit 回包与 result 同走归属校验：id 严格等于请求号，module=orche，起止与预览同口径。
    expect(commitData.id).toBe(offer.id);
    expect(commitData.module).toBe('orche');
    expect(commitData.reservation).toEqual(offer.reservation);
    expect(state.writes.length).toBeGreaterThan(writesBeforeCommit);
    // 重查 result 用同一操作号：归属与起止原样回显，且零新增写入。
    const writesAfterCommit = state.writes.length;
    const result = await callAgent('result', { id: offer.id }, { wxUin: uinA });
    expect(result.status).toBe(200);
    const resultData = (result.body as { data: Record<string, unknown> }).data;
    expect(resultData.id).toBe(offer.id);
    expect(resultData.module).toBe('orche');
    expect(resultData.reservation).toEqual(offer.reservation);
    expect(state.writes.length).toBe(writesAfterCommit);
    // cancel 同样回显原操作归属；另一编号的预览互不串项。
    const preview2 = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const offer2 = (preview2.body as { data: { id: string; reservation: { start: string; end: string } | null } }).data;
    expect(offer2.id).not.toBe(offer.id);
    const cancel = await callAgent('cancel', { id: offer2.id }, { wxUin: uinA });
    const cancelData = (cancel.body as { data: Record<string, unknown> }).data;
    expect(cancelData.state).toBe('cancelled');
    expect(cancelData.id).toBe(offer2.id);
    expect(cancelData.module).toBe('orche');
    expect(cancelData.reservation).toEqual(offer2.reservation);
    // 明确没有预留时段（reserveMinutes 为 0）：回包返回显式 null，不是缺字段。
    const zero = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 0 } }, { wxUin: uinA });
    const zeroData = (zero.body as { data: { id: string; reservation: unknown } }).data;
    expect(zeroData.reservation).toBeNull();
    const zeroResult = await callAgent('result', { id: zeroData.id }, { wxUin: uinA });
    const zeroResultData = (zeroResult.body as { data: Record<string, unknown> }).data;
    expect(zeroResultData.id).toBe(zeroData.id);
    expect(zeroResultData.module).toBe('orche');
    expect(Object.prototype.hasOwnProperty.call(zeroResultData, 'reservation')).toBe(true);
    expect(zeroResultData.reservation).toBeNull();
    // 旧回包（记录缺 reserve）：result 回显 id/module，省略 reservation 字段，不推算不补造。
    const { kv } = await import('./_storage.js');
    const { bonlifePreviewKey } = await import('./_bonfitBind.js');
    const legacyPreview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const legacyId = (legacyPreview.body as { data: { id: string } }).data.id;
    const stored = await kv.get<Record<string, unknown>>(bonlifePreviewKey(legacyId));
    expect(stored).not.toBeNull();
    delete stored!.reserve;
    await kv.set(bonlifePreviewKey(legacyId), stored);
    const legacyResult = await callAgent('result', { id: legacyId }, { wxUin: uinA });
    expect(legacyResult.status).toBe(200);
    const legacyData = (legacyResult.body as { data: Record<string, unknown> }).data;
    expect(legacyData.id).toBe(legacyId);
    expect(legacyData.module).toBe('orche');
    expect(Object.prototype.hasOwnProperty.call(legacyData, 'reservation')).toBe(false);
    // 错号：查不存在的操作号返回 404，不回显任何操作内容。
    const missing = await callAgent('result', { id: '00000000-0000-4000-8000-000000000000' }, { wxUin: uinA });
    expect(missing.status).toBe(404);
    expect(JSON.stringify(missing.body)).not.toContain('reservation');
    // eslint-disable-next-line no-console
    console.info('ORCHE_IDENTITY_PACKETS ' + JSON.stringify({ preview: preview.body, commit: commit.body, result: result.body, cancel: cancel.body, zeroResult: zeroResult.body, legacyResult: legacyResult.body }));
  });

  it('待办已改但网页快照旧时回读为 mismatch，不报已核对', async () => {
    const { state } = await seedOrche({ selectedIds: [] });
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending', failures: [] } });
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(2);
    const result = await callAgent('result', { id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
  });

  it('同编号旧时段不算已核对；换绑后看不到旧结果', async () => {
    const { a, state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    // 提交后的简报仍写旧时段：同编号但时段不符 → mismatch
    await updatePlanSnapshot(a.user.accountId, 'token-o', ['dated-unscheduled', 'unscheduled'], [], {
      'dated-unscheduled': { start: '2027-01-04T20:00:00+08:00', end: '2027-01-04T20:15:00+08:00' },
      unscheduled: { start: '2027-01-04T20:15:00+08:00', end: '2027-01-04T20:30:00+08:00' },
    });
    const oldSlot = await callAgent('result', { id }, { wxUin: uinA });
    expect(oldSlot.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
    expect(JSON.stringify(oldSlot.body)).not.toContain('webReadbackSource');
    // 网页实际保存结果更新后 result 才核对成功
    await saveActualPlan(a.user.accountId, 'token-o', state);
    const verified = await callAgent('result', { id }, { wxUin: uinA });
    expect(verified.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    const writesBefore = state.writes.length;
    // 撤销并换绑后不能看到旧结果
    const { kv } = await import('./_storage.js');
    const binding = await kv.get<{ bindingId: string }>(`auth:wx-bind:v1:mt:${APP_NEW}:${uinA}`);
    const bind = (await import('./_bonfitBindRoute.js')).default;
    await call(bind, request('POST', { action: 'revoke', bindingId: binding!.bindingId }, { cookie: a.cookie }));
    await bindSite(uinA, a.cookie);
    const afterRebind = await callAgent('result', { id }, { wxUin: uinA });
    expect(afterRebind.status).toBe(404);
    expect(JSON.stringify(afterRebind.body)).not.toContain('webReadback');
    expect(state.writes.length).toBe(writesBefore);
  });

  it('明天已有安排不会被误排到今晚；跨日调整与网页 planTickTickDay 一致', async () => {
    const { a, state } = await seedOrche({
      budgetMinutes: 30,
      selectedIds: ['big'],
      extraTasks: [
        task('tomorrow', 'p1', '明天已有安排 30分钟', { priority: 1, isAllDay: true, dueDate: '2027-01-05T00:00:00+0800' }),
        task('big', 'p1', '大任务 120分钟', { priority: 1, isAllDay: true, dueDate: sh('00:00').replace('+08:00', '+0800') }),
      ],
    });
    const query = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    const unplanned = (query.body as { data: { snapshot: { unplanned: Array<{ id: string }> } } }).data.snapshot.unplanned.map(item => item.id);
    expect(unplanned).not.toContain('tomorrow');
    expect(unplanned).toContain('big');
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const offer = (preview.body as { data: { id: string; canCommit: boolean; changes: Array<{ id: string; before: { start: string; end: string } | null; after: { start: string; end: string } | null }>; unplaced: Array<{ id: string }> } }).data;
    expect(offer.canCommit).toBe(true);
    expect(offer.changes.find(item => item.id === 'tomorrow')).toBeUndefined();
    expect(offer.unplaced.map(item => item.id)).not.toContain('tomorrow');
    const bigChange = offer.changes.find(item => item.id === 'big');
    expect(bigChange).toMatchObject({
      before: { start: '2027-01-04T00:00:00+08:00', end: '2027-01-05T00:00:00+08:00' },
      after: { start: '2027-01-05T00:00:00+08:00', end: '2027-01-06T00:00:00+08:00' },
    });
    const commit = await callAgent('commit', { id: offer.id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending', failures: [] } });
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(offer.changes.length);
    expect(String(findTask(state, 'p1', 'big')?.dueDate)).toContain('2027-01-05');
    expect(String(findTask(state, 'p1', 'tomorrow')?.dueDate)).toBe('2027-01-05T00:00:00+0800');
    // 网页实际保存今天计划（不含 big），但次日只有待办日期无网页排期：仍保持待核对
    await saveActualPlan(a.user.accountId, 'token-o', state, TODAY, 30);
    const result = await callAgent('result', { id: offer.id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(JSON.stringify(result.body)).not.toContain('webReadbackSource');
    // 过预览期后再查仍可找回原操作，写入次数不变
    const writesBefore = state.writes.length;
    vi.setSystemTime(new Date('2027-01-04T04:15:00Z'));
    const afterPreview = await callAgent('result', { id: offer.id }, { wxUin: uinA });
    expect(afterPreview.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(state.writes.length).toBe(writesBefore);
    // 推进到 1 月 5 日并正常排期：原日移出、次日排入后核对成功
    vi.setSystemTime(new Date('2027-01-05T04:00:00Z'));
    await saveActualPlan(a.user.accountId, 'token-o', state, '2027-01-05', 180);
    const nextDay = await callAgent('result', { id: offer.id }, { wxUin: uinA });
    expect(nextDay.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.length).toBe(writesBefore);
    // 反例：次日网页仍排入 big，但 TickTick 又把 big 改到第三天，不能显示一致
    const big = findTask(state, 'p1', 'big')!;
    big.startDate = '2027-01-06T00:00:00.000+0800';
    big.dueDate = '2027-01-06T00:00:00.000+0800';
    const movedAgain = await callAgent('result', { id: offer.id }, { wxUin: uinA });
    expect(movedAgain.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
    expect(JSON.stringify(movedAgain.body)).not.toContain('webReadbackSource');
    expect(state.writes.length).toBe(writesBefore);
  });

  it('试算与取消零写入；确认前规则改变返回冲突；确认后只写一次并回读', async () => {
    const { a, state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const offer = (preview.body as { data: {
      scope: string; id: string; action: string; date: string; account: string; reserveMinutes: number;
      canCommit: boolean; expiresAt: number; changes: Array<{ id: string; title: string; source: string; before: unknown; after: { start: string; end: string } | null }>;
      unplaced: Array<{ id: string; reason: string }>;
    } }).data;
    expect(offer).toMatchObject({ action: 'replan', date: TODAY, reserveMinutes: 30, canCommit: true, unplaced: [] });
    expect(offer.changes.map(item => item.id).sort()).toEqual(['dated-unscheduled', 'unscheduled']);
    expect(offer.changes.find(item => item.id === 'dated-unscheduled')).toMatchObject({ before: null, source: 'ticktick' });
    expect(offer.expiresAt).toBeGreaterThan(Date.now());
    expect(state.writes).toHaveLength(0);

    const cancelled = await callAgent('cancel', { id: offer.id }, { wxUin: uinA });
    expect(cancelled.body).toMatchObject({ ok: true, data: { scope: offer.scope, state: 'cancelled' } });
    expect(state.writes).toHaveLength(0);

    const stale = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const staleId = (stale.body as { data: { id: string } }).data.id;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { DAILY_PLAN_SETTINGS_KEY } = await import('./_ticktickDailyPlan.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(a.user.accountId);
      await accountKv.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 180, orcheWindow: { start: '18:00', end: '22:00' } });
    });
    const conflict = await callAgent('commit', { id: staleId }, { wxUin: uinA });
    expect(conflict.body).toMatchObject({ data: { state: 'conflict' } });
    expect(state.writes).toHaveLength(0);

    await runAccountRequest(async () => {
      authorizeAccountScope(a.user.accountId);
      await accountKv.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 180, orcheWindow: { start: '18:00', end: '21:00' } });
    });
    const fresh = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const freshOffer = (fresh.body as { data: { id: string; changes: unknown[] } }).data;
    const commit = await callAgent('commit', { id: freshOffer.id }, { wxUin: uinA });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending', failures: [] } });
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(freshOffer.changes.length);
    const updated = findTask(state, 'p1', 'dated-unscheduled');
    expect(Date.parse(String(updated?.startDate))).toBe(Date.parse('2027-01-04T20:30:00+08:00'));
    // 网页快照更新后重开只查原操作：结果转为已核对，不追加写入
    await saveActualPlan(a.user.accountId, 'token-o', state);
    vi.resetModules();
    const result = await callAgent('result', { id: freshOffer.id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details', failures: [] } });
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(freshOffer.changes.length);
    const repeat = await callAgent('commit', { id: freshOffer.id }, { wxUin: uinA });
    expect(repeat.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(freshOffer.changes.length);
  });

  // 微信内确认（bon 决定·队长 10:58·和 BonFit/TEA-14564 同一机制）：确认重排的本人确认＝
  // 微信小工具签名纯 id（无独立证明）经 miniTool＋预览＋原子 claim 执行，上游实收、只写一次。
  it('微信内确认：确认重排 commit 经 miniTool＋预览＋原子上游实收只写一次，重复零新增', async () => {
    const { state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const offer = (preview.body as { data: { id: string; changes: unknown[] } }).data;
    expect(state.writes).toHaveLength(0); // 试算/预览零写入
    const taskWrites = () => state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path));
    // 本人确认（微信小工具签名纯 id，无独立证明）→ 执行，上游实收：任务时段更新写入 TickTick。
    const commit = await callAgent('commit', { id: offer.id }, { wxUin: uinA, noConfirmation: true });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending', failures: [] } });
    expect(taskWrites()).toHaveLength(offer.changes.length);
    // 重复零新增（原子 claim 只消费一次）。
    await callAgent('commit', { id: offer.id }, { wxUin: uinA, noConfirmation: true });
    expect(taskWrites()).toHaveLength(offer.changes.length);
  });

  it('两任务互换或缺少逐项时段证据时不算已核对；任务源读取失败保持待核对', async () => {
    const { a, state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    // 实际保存后两任务对调时段：空闲窗口一样，但逐项时段与已保存结果不符
    await saveActualPlan(a.user.accountId, 'token-o', state);
    await swapPlanSlots(a.user.accountId, 'dated-unscheduled', 'unscheduled');
    const swapped = await callAgent('result', { id }, { wxUin: uinA });
    expect(swapped.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
    expect(JSON.stringify(swapped.body)).not.toContain('webReadbackSource');
    // 缺少逐项时段证据：保持待核对
    await updatePlanSnapshot(a.user.accountId, 'token-o', ['dated-unscheduled', 'unscheduled'], []);
    const noSlot = await callAgent('result', { id }, { wxUin: uinA });
    expect(noSlot.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(JSON.stringify(noSlot.body)).not.toContain('webReadbackSource');

    // 任务源读取失败：提交后回读源失败保持待核对
    const other = await seedOrche({ wxUin: uinC, token: 'token-q', username: 'orche-q' });
    const p2 = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinC });
    const id2 = (p2.body as { data: { id: string; changes: unknown[] } }).data.id;
    await updatePlanSnapshot(other.a.user.accountId, 'token-q', ['dated-unscheduled', 'unscheduled'], [], {
      'dated-unscheduled': { start: '2027-01-04T20:30:00+08:00', end: '2027-01-04T20:45:00+08:00' },
      unscheduled: { start: '2027-01-04T20:45:00+08:00', end: '2027-01-04T21:00:00+08:00' },
    });
    other.state.failAfterWrites = { count: 1, path: '/project/p1/data', status: 503 };
    const commit2 = await callAgent('commit', { id: id2 }, { wxUin: uinC });
    expect(commit2.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(other.state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(2);
  });

  it('全新页面从 status 找回当前绑定待查操作并只查结果，零重复写入', async () => {
    const { a, state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    // 模拟全新页面：清空模块后只读 status 找回原编号
    vi.resetModules();
    const status = await callAgent('status', {}, { wxUin: uinA });
    expect(status.body).toMatchObject({ data: { connected: true, pendingOperationId: id, pendingOperationModule: 'orche' } });
    const found = await callAgent('result', { id }, { wxUin: uinA });
    expect(found.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    // 网页实际保存逐项时段后，查结果转为已核对，status 不再带待查编号
    await saveActualPlan(a.user.accountId, 'token-o', state);
    const verified = await callAgent('result', { id }, { wxUin: uinA });
    expect(verified.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    const statusAfter = await callAgent('status', {}, { wxUin: uinA });
    expect(JSON.stringify(statusAfter.body)).not.toContain('pendingOperationId');
  });

  it('Orche 确认后重开回读：按原操作号核对网页排期、TickTick 原任务与受影响日历；不全保持待核实，重复查询零写入零重排', async () => {
    const seeded = await seedOrche();
    const { a, state } = seeded;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { PLAN_SAVE_SEQ_KEY } = await import('./_ticktickDailyPlan.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    const snapshotKey = 'outlook:calendar-snapshots:v1';
    interface SnapshotShape {
      connectionId?: string; requestedAt?: number;
      snapshots?: Array<{ startDate: string; endDate: string;
        availability?: { startDate?: string; endDate?: string; events?: Array<{ id?: string; title: string; start: string; end: string }> } }>;
    }
    const readSnapshotEvents = async () => {
      const input = await scope(() => accountKv.get<SnapshotShape>(snapshotKey));
      return input?.snapshots?.[0]?.availability?.events ?? [];
    };

    // (1) 查今晚空档：today 视图完整、有空档窗口、Outlook 日历在时间线内；查询零写入。
    const today = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(today.status).toBe(200);
    const todayData = (today.body as { data: {
      completeness: string; missingSources: string[];
      snapshot: { availableWindows: Array<{ start: string; end: string }>; timeline: Array<{ id: string; source: string }>; };
    } }).data;
    expect(todayData).toMatchObject({ completeness: 'complete', missingSources: [] });
    expect(todayData.snapshot.availableWindows.length).toBeGreaterThan(0);
    expect(todayData.snapshot.timeline.filter(item => item.source === 'outlook').map(item => item.id).sort())
      .toEqual(['outlook-A', 'outlook-B']);
    const writesAfterToday = state.writes.length;
    expect(writesAfterToday).toBe(0);

    // (2) 预览留半小时：预留起止明确、可确认、零写入。
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    const previewData = (preview.body as { data: {
      id: string; canCommit: boolean; reservation: { start: string; end: string } | null;
      changes: Array<{ id: string; title: string; after: { start?: string; end?: string } | null }>;
    } }).data;
    expect(previewData.canCommit).toBe(true);
    expect(previewData.reservation).toBeTruthy();
    const id = previewData.id;
    const writesAfterPreview = state.writes.length;
    expect(writesAfterPreview).toBe(writesAfterToday);

    // (3) 模拟按钮确认一次：TickTick 任务写入发生；网页排期未保存 → 保持待核实。
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const commitData = (commit.body as { data: {
      changes: Array<{ id: string; title: string; after: { start?: string; end?: string } | null }>; failures: unknown[];
    } }).data;
    expect(commitData.failures).toHaveLength(0);
    expect(commitData.changes.length).toBeGreaterThan(0);
    const writesAfterCommit = state.writes.length;
    expect(writesAfterCommit).toBeGreaterThan(writesAfterPreview);

    // (4) 网页排期保存（与网页侧实际简报同一落库路径：planTickTickDay＋保存序号递增）。
    const seqBefore = await scope(() => accountKv.get<number>(PLAN_SAVE_SEQ_KEY));
    await saveActualPlan(a.user.accountId, 'token-o', state);
    const seqAfter = await scope(() => accountKv.get<number>(PLAN_SAVE_SEQ_KEY));
    expect(seqAfter ?? 0).toBeGreaterThan(seqBefore ?? 0);

    // (5) 模拟重开：全新页面从 status 找回待查操作，按原操作号查结果 → 已核对。
    vi.resetModules();
    const status = await callAgent('status', {}, { wxUin: uinA });
    expect(status.body).toMatchObject({ data: { connected: true, pendingOperationId: id, pendingOperationModule: 'orche' } });
    const result = await callAgent('result', { id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    const writesAfterResult = state.writes.length;
    expect(writesAfterResult).toBe(writesAfterCommit); // 结果查询零写入

    // 按原操作号核对三目标——网页排期：已保存简报日期与序号正确、含本次移动项。
    // （重开后模块已重置：用新实例的账号域读取，避免跨实例 ALS 不一致。）
    const { runAccountRequest: reopenedRun, authorizeAccountScope: reopenedAuth } = await import('./_accountScope.js');
    const reopenedScope = <T>(read: () => Promise<T>) => reopenedRun(() => { reopenedAuth(a.user.accountId); return read(); });
    const { readTickTickPlanDetailsFor } = await import('./_ticktickPlanDetails.js');
    const plan = await reopenedScope(() => readTickTickPlanDetailsFor(TODAY, { includeInputs: true }));
    expect(plan?.date).toBe(TODAY);
    expect(Number(plan?.saveSeq ?? 0)).toBe(seqAfter ?? 0);
    for (const change of commitData.changes) {
      expect(plan?.selected.map(item => item.id)).toContain(change.id);
      // TickTick 原任务：被移动任务的时段与变更一致（1 秒容差）。
      const task = findTask(state, 'p1', change.id) ?? findTask(state, 'inbox', change.id);
      expect(task).toBeTruthy();
      if (change.after?.start) {
        const start = task!.startDate ? Date.parse(task!.startDate) : NaN;
        const end = task!.dueDate ? Date.parse(task!.dueDate) : NaN;
        expect(Math.abs(start - Date.parse(change.after.start)) <= 1000).toBe(true);
        expect(Math.abs(end - Date.parse(change.after.end ?? change.after.start)) <= 1000).toBe(true);
      }
    }
    // 受影响日历：Outlook 事件与确认时捕获一致（未被改动）。
    const eventsIntact = (await readSnapshotEvents()).map(event => event.id ?? event.title).sort();
    expect(eventsIntact).toEqual(['outlook-A', 'outlook-B']);

    // (6) 结果不全时保持待核实：移除一条受影响日历事件 → 再查结果保持待核实；恢复后转回已核对。
    await scope(async () => {
      const input = await accountKv.get<SnapshotShape>(snapshotKey);
      const events = input?.snapshots?.[0]?.availability?.events ?? [];
      const removed = events.findIndex(event => event.id === 'outlook-B');
      expect(removed).toBeGreaterThanOrEqual(0);
      await accountKv.set(snapshotKey, {
        ...input,
        snapshots: input!.snapshots!.map((snapshot, index) => index === 0
          ? { ...snapshot, availability: { ...snapshot.availability!, events: events.filter((_, i) => i !== removed) } }
          : snapshot),
      });
    });
    const broken = await callAgent('result', { id }, { wxUin: uinA });
    expect(broken.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(state.writes.length).toBe(writesAfterResult); // 仍零写入
    await scope(async () => {
      const input = await accountKv.get<SnapshotShape>(snapshotKey);
      const restoredEvent = { id: 'outlook-B', title: '测试冲突日程', start: sh('18:30'), end: sh('19:30') };
      await accountKv.set(snapshotKey, {
        ...input,
        snapshots: input!.snapshots!.map((snapshot, index) => index === 0
          ? { ...snapshot, availability: { ...snapshot.availability!, events: [...(snapshot.availability?.events ?? []), restoredEvent] } }
          : snapshot),
      });
    });
    const restored = await callAgent('result', { id }, { wxUin: uinA });
    expect(restored.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });

    // (7) 重复查询零写入、零重排：连查三次结果，任务写入数与保存序号不变。
    const seqStable = await scope(() => accountKv.get<number>(PLAN_SAVE_SEQ_KEY));
    for (let round = 0; round < 3; round++) {
      const again = await callAgent('result', { id }, { wxUin: uinA });
      expect(again.body).toMatchObject({ data: { webReadback: 'verified' } });
    }
    expect(state.writes.length).toBe(writesAfterResult);
    expect(await scope(() => accountKv.get<number>(PLAN_SAVE_SEQ_KEY))).toBe(seqStable);

    // 同次回包与计数（交军师复核）。
    console.info('ORCHE_CONFIRM_READBACK_PACKET ' + JSON.stringify({
      steps: {
        today: today.body, preview: preview.body, commit: commit.body,
        statusAfterReopen: status.body, result: result.body,
        calendarBroken: broken.body, calendarRestored: restored.body,
      },
      counts: {
        todayTaskWrites: writesAfterToday,
        previewTaskWrites: writesAfterPreview - writesAfterToday,
        commitTaskWrites: writesAfterCommit - writesAfterPreview,
        planSaveSeqBefore: seqBefore ?? null,
        planSaveSeqAfter: seqAfter ?? null,
        resultQueryTaskWrites: writesAfterResult - writesAfterCommit,
        repeatedQueryTaskWrites: state.writes.length - writesAfterResult,
      },
      verification: {
        movedTaskIds: commitData.changes.map(change => change.id),
        reservation: previewData.reservation,
        outlookEventsIntact: eventsIntact,
      },
    }));
  });

  // 军师 01a29e01 复审补测：受影响日历逐类变动（标识保留改起止/仅改标题/新增占用预留或
  // 移入时段/内层数据不覆盖/换连接）均保持待核实；无关时段新增正常通过；恢复后可核实。
  it('Orche 回读：受影响日历变动逐类保持待核实，无关新增正常通过，恢复后可核实', async () => {
    const seeded = await seedOrche();
    const { a, state } = seeded;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    const snapshotKey = 'outlook:calendar-snapshots:v1';
    interface SnapshotShape {
      connectionId?: string; requestedAt?: number;
      snapshots?: Array<{ startDate: string; endDate: string;
        availability?: { startDate?: string; endDate?: string; events?: Array<Record<string, unknown>> } }>;
    }
    const eventsOf = (input: SnapshotShape) => input.snapshots![0].availability!.events!;
    const originalSnapshot = structuredClone(await scope(() => accountKv.get<SnapshotShape>(snapshotKey)));
    const writeSnapshot = async (mutate: (input: SnapshotShape) => SnapshotShape) => {
      await scope(() => accountKv.set(snapshotKey, mutate(structuredClone(originalSnapshot))));
    };
    const restoreSnapshot = async () => { await scope(() => accountKv.set(snapshotKey, structuredClone(originalSnapshot))); };

    // 基线流程：预览留半小时 → 确认一次 → 网页排期保存 → 按原操作号查结果＝已核实。
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const previewData = (preview.body as { data: {
      id: string; reservation: { start: string; end: string } | null;
      changes: Array<{ id: string; after: { start?: string; end?: string } | null }>;
    } }).data;
    const id = previewData.id;
    const reservation = previewData.reservation!;
    const moveSlot = previewData.changes.find(change => change.after?.start)?.after!;
    expect(reservation).toBeTruthy();
    expect(moveSlot).toBeTruthy();
    await callAgent('commit', { id }, { wxUin: uinA });
    await saveActualPlan(a.user.accountId, 'token-o', state);
    const baseline = await callAgent('result', { id }, { wxUin: uinA });
    expect(baseline.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    const writesAfterBaseline = state.writes.length;

    const expectPendingThenVerified = async (label: string, mutate: (input: SnapshotShape) => SnapshotShape) => {
      await writeSnapshot(mutate);
      const broken = await callAgent('result', { id }, { wxUin: uinA });
      expect(broken.body, label).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
      await restoreSnapshot();
      const recovered = await callAgent('result', { id }, { wxUin: uinA });
      expect(recovered.body, label).toMatchObject({ data: { webReadback: 'verified' } });
    };

    // (1a) 同一事件标识保留、起止改到预留时段内（18:30–19:30 → 预留内）。
    await expectPendingThenVerified('日程改到预留内', (input) => {
      const target = eventsOf(input).find(event => event.id === 'outlook-B')!;
      target.start = reservation.start; target.end = reservation.end;
      return input;
    });
    // (1b) 仅改标题。
    await expectPendingThenVerified('仅改标题', (input) => {
      eventsOf(input).find(event => event.id === 'outlook-B')!.title = '已改标题';
      return input;
    });
    // (2a) 新增日程占用预留时段。
    await expectPendingThenVerified('新增占用预留', (input) => {
      eventsOf(input).push({ id: 'new-in-reserve', title: '新增日程', start: reservation.start, end: reservation.end });
      return input;
    });
    // (2b) 新增日程占用移入任务时段。
    await expectPendingThenVerified('新增占用移入时段', (input) => {
      eventsOf(input).push({ id: 'new-in-move', title: '新增日程', start: moveSlot.start, end: moveSlot.end });
      return input;
    });
    // (3b) 外层快照覆盖目标日、内层可用数据从次日才开始。
    await expectPendingThenVerified('内层数据不覆盖目标日', (input) => {
      input.snapshots![0].availability!.startDate = '2027-01-05';
      return input;
    });
    // 无关时段新增日程：应能正常通过（仍已核实）。
    await writeSnapshot((input) => {
      eventsOf(input).push({ id: 'new-unrelated', title: '无关新增', start: `${TODAY}T15:00:00+08:00`, end: `${TODAY}T16:00:00+08:00` });
      return input;
    });
    const unrelated = await callAgent('result', { id }, { wxUin: uinA });
    expect(unrelated.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    await restoreSnapshot();

    // (3a) 确认后换连接（快照与读取状态同步改为新连接、事件不变）→ 保持待核实。
    const originalConnection = await scope(() => accountKv.get<Record<string, unknown>>('outlook:calendar-connection:v1'));
    const originalStatus = await scope(() => accountKv.get<Record<string, unknown>>('outlook:calendar-read-status:v1'));
    await scope(async () => {
      await accountKv.set('outlook:calendar-connection:v1', { id: 'outlook-2', encrypted: 'synthetic' });
      const saved = await accountKv.get<SnapshotShape>(snapshotKey);
      await accountKv.set(snapshotKey, { ...saved, connectionId: 'outlook-2' });
      await accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-2', syncedAt: new Date().toISOString() });
    });
    const swapped = await callAgent('result', { id }, { wxUin: uinA });
    expect(swapped.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    await scope(async () => {
      await accountKv.set('outlook:calendar-connection:v1', originalConnection);
      await accountKv.set(snapshotKey, structuredClone(originalSnapshot));
      await accountKv.set('outlook:calendar-read-status:v1', originalStatus);
    });
    const swappedBack = await callAgent('result', { id }, { wxUin: uinA });
    expect(swappedBack.body).toMatchObject({ data: { webReadback: 'verified' } });
    expect(state.writes.length).toBe(writesAfterBaseline); // 全程重查零任务写入

    // eslint-disable-next-line no-console
    console.info('ORCHE_CALENDAR_VARIANT_PACKET ' + JSON.stringify({
      reservation, moveSlot,
      cases: {
        eventMovedIntoReserve: 'pending→恢复 verified', titleOnly: 'pending→恢复 verified',
        newInReserve: 'pending→恢复 verified', newInMoveSlot: 'pending→恢复 verified',
        innerCoverageStartsLater: 'pending→恢复 verified', connectionSwapped: 'pending→恢复 verified',
        unrelatedNewEvent: 'verified（正常通过）',
      },
      baseline: baseline.body, unrelated: unrelated.body, swapped, swappedBack,
      counts: { taskWritesAfterBaseline: writesAfterBaseline, repeatedQueryTaskWrites: state.writes.length - writesAfterBaseline },
    }));
  });

  // 军师 01a29e01 复审补测：原日历为空时，预留时段内新增日程仍须保持待核实。
  it('Orche 回读：原日历为空时预留时段内新增日程仍保持待核实', async () => {
    const seeded = await seedOrche();
    const { a, state } = seeded;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    const snapshotKey = 'outlook:calendar-snapshots:v1';
    interface SnapshotShape {
      connectionId?: string; requestedAt?: number;
      snapshots?: Array<{ startDate: string; endDate: string;
        availability?: { startDate?: string; endDate?: string; events?: Array<Record<string, unknown>> } }>;
    }
    // 确认前清空 Outlook 日历：捕获基线为空。
    await scope(async () => {
      const input = await accountKv.get<SnapshotShape>(snapshotKey);
      await accountKv.set(snapshotKey, {
        ...input,
        snapshots: input!.snapshots!.map(snapshot => ({ ...snapshot, availability: { ...snapshot.availability!, events: [] } })),
      });
    });
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const previewData = (preview.body as { data: { id: string; reservation: { start: string; end: string } | null } }).data;
    const id = previewData.id;
    const reservation = previewData.reservation!;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    await saveActualPlan(a.user.accountId, 'token-o', state);
    // 预留时段内新增日程：原日历为空也应保持待核实（冲突核对不依赖捕获基线）。
    await scope(async () => {
      const input = await accountKv.get<SnapshotShape>(snapshotKey);
      await accountKv.set(snapshotKey, {
        ...input,
        snapshots: input!.snapshots!.map((snapshot, index) => index === 0
          ? { ...snapshot, availability: { ...snapshot.availability!, events: [{ id: 'new-in-reserve', title: '新增日程', start: reservation.start, end: reservation.end }] } }
          : snapshot),
      });
    });
    const withNew = await callAgent('result', { id }, { wxUin: uinA });
    expect(withNew.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(state.writes.length).toBe(writesAfterCommit); // 重查零任务写入
    // 移除新增 → 可核实。
    await scope(async () => {
      const input = await accountKv.get<SnapshotShape>(snapshotKey);
      await accountKv.set(snapshotKey, {
        ...input,
        snapshots: input!.snapshots!.map(snapshot => ({ ...snapshot, availability: { ...snapshot.availability!, events: [] } })),
      });
    });
    const removed = await callAgent('result', { id }, { wxUin: uinA });
    expect(removed.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    // eslint-disable-next-line no-console
    console.info('ORCHE_EMPTY_CALENDAR_PACKET ' + JSON.stringify({
      reservation, commit: commit.body, withNewEventInReserve: withNew.body, removed: removed.body,
      counts: { taskWritesAfterCommit: writesAfterCommit, readbackTaskWrites: state.writes.length - writesAfterCommit },
    }));
  });

  // 军师 01a29e01 复审补测：跨日移动的目标日（1 月 5 日）日历覆盖撤掉后保持待核实。
  it('Orche 回读：跨日移动的目标日日历覆盖撤掉后保持待核实，恢复后可核实且零写入', async () => {
    const seeded = await seedOrche({
      budgetMinutes: 30, selectedIds: ['big'],
      extraTasks: [
        task('tomorrow', 'p1', '明天已有安排 30分钟', { priority: 1, isAllDay: true, dueDate: '2027-01-05T00:00:00+0800' }),
        task('big', 'p1', '大任务 120分钟', { priority: 1, isAllDay: true, dueDate: sh('00:00').replace('+08:00', '+0800') }),
      ],
    });
    const { a, state } = seeded;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    const snapshotKey = 'outlook:calendar-snapshots:v1';
    interface SnapshotShape {
      connectionId?: string; requestedAt?: number;
      snapshots?: Array<{ startDate: string; endDate: string;
        availability?: { startDate?: string; endDate?: string; events?: Array<Record<string, unknown>> } }>;
    }
    const originalSnapshot = structuredClone(await scope(() => accountKv.get<SnapshotShape>(snapshotKey)));
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const offer = (preview.body as { data: {
      id: string; canCommit: boolean;
      changes: Array<{ id: string; after: { start: string; end: string } | null }>;
    } }).data;
    expect(offer.canCommit).toBe(true);
    const bigChange = offer.changes.find(item => item.id === 'big');
    // 跨日移动目标：1 月 4 日 → 1 月 5 日（整天移动）。
    expect(bigChange?.after).toMatchObject({ start: '2027-01-05T00:00:00+08:00', end: '2027-01-06T00:00:00+08:00' });
    const id = offer.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending', failures: [] } });
    const writesAfterCommit = state.writes.length;
    // 保存 1 月 4 日排期：1 月 5 日尚未排期 → 保持待核实。
    await saveActualPlan(a.user.accountId, 'token-o', state, TODAY, 30);
    let result = await callAgent('result', { id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    // 推进到 1 月 5 日并保存排期 → 已核实（跨日目标日的日历逐日核对）。
    vi.setSystemTime(new Date('2027-01-05T04:00:00Z'));
    await saveActualPlan(a.user.accountId, 'token-o', state, '2027-01-05', 180);
    result = await callAgent('result', { id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    // 撤掉 1 月 5 日的日历覆盖（内层可用数据止于 1 月 5 日）→ 保持待核实、零写入。
    await scope(() => accountKv.set(snapshotKey, {
      ...structuredClone(originalSnapshot),
      snapshots: originalSnapshot.snapshots!.map((snapshot, index) => index === 0
        ? { ...snapshot, availability: { ...snapshot.availability!, endDate: '2027-01-05' } }
        : snapshot),
    }));
    const coverageRemoved = await callAgent('result', { id }, { wxUin: uinA });
    expect(coverageRemoved.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    // 恢复覆盖 → 可核实、仍零写入。
    await scope(() => accountKv.set(snapshotKey, structuredClone(originalSnapshot)));
    const restored = await callAgent('result', { id }, { wxUin: uinA });
    expect(restored.body).toMatchObject({ data: { webReadback: 'verified' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    // eslint-disable-next-line no-console
    console.info('ORCHE_CROSSDAY_CALENDAR_PACKET ' + JSON.stringify({
      bigChangeAfter: bigChange?.after, commit: commit.body,
      jan4OnlySaved: 'pending', jan5SavedVerified: result.body,
      coverageRemoved: coverageRemoved.body, restored: restored.body,
      counts: { taskWritesAfterCommit: writesAfterCommit, readbackTaskWrites: state.writes.length - writesAfterCommit },
    }));
  });

  // 军师 01a29e14 复审补测①：两条无编号、标题与时段完全相同的日程，删掉一条应保持待核实。
  it('Orche 回读：无编号重复日程按数量逐条扣减匹配，删掉一条保持待核实', async () => {
    const seeded = await seedOrche();
    const { a, state } = seeded;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    const snapshotKey = 'outlook:calendar-snapshots:v1';
    interface SnapshotShape {
      connectionId?: string; requestedAt?: number;
      snapshots?: Array<{ startDate: string; endDate: string;
        availability?: { startDate?: string; endDate?: string; events?: Array<Record<string, unknown>> } }>;
    }
    // 无编号、标题与时段完全相同的两条日程（15:00–16:00，与预留/移入时段无关）。
    const duplicatePair = [
      { title: '重复日程', start: sh('15:00'), end: sh('16:00') },
      { title: '重复日程', start: sh('15:00'), end: sh('16:00') },
    ];
    const writeEvents = async (events: Array<Record<string, unknown>>) => {
      await scope(async () => {
        const input = await accountKv.get<SnapshotShape>(snapshotKey);
        await accountKv.set(snapshotKey, {
          ...input,
          snapshots: input!.snapshots!.map((snapshot, index) => index === 0
            ? { ...snapshot, availability: { ...snapshot.availability!, events: structuredClone(events) } }
            : snapshot),
        });
      });
    };
    await writeEvents(duplicatePair);
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    await saveActualPlan(a.user.accountId, 'token-o', state);
    const baseline = await callAgent('result', { id }, { wxUin: uinA });
    expect(baseline.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    // 删掉其中一条 → 保持待核实（逐条扣减数量，不再被单值 Map 同键覆盖藏身）。
    await writeEvents([duplicatePair[0]]);
    const oneRemoved = await callAgent('result', { id }, { wxUin: uinA });
    expect(oneRemoved.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(state.writes.length).toBe(writesAfterCommit); // 重查零任务写入
    // 恢复两条 → 可核实，仍零任务写入。
    await writeEvents(duplicatePair);
    const restored = await callAgent('result', { id }, { wxUin: uinA });
    expect(restored.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    // eslint-disable-next-line no-console
    console.info('ORCHE_DUPLICATE_EVENTS_PACKET ' + JSON.stringify({
      commit: commit.body, baseline: baseline.body, oneRemoved: oneRemoved.body, restored: restored.body,
      counts: { taskWritesAfterCommit: writesAfterCommit, readbackTaskWrites: state.writes.length - writesAfterCommit },
    }));
  });

  // 军师 01a29e14 复审补测②③：同一 taskLink.taskId 的跨日事件与无关新增，
  // 按当日重叠范围与标识/标题/起止全字段匹配；颠倒数组顺序两次都应核实。
  it('Orche 回读：同一关联任务的跨日与无关同标识事件按当日全字段匹配，颠倒顺序无影响', async () => {
    const seeded = await seedOrche();
    const { a, state } = seeded;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    const snapshotKey = 'outlook:calendar-snapshots:v1';
    interface SnapshotShape {
      connectionId?: string; requestedAt?: number;
      snapshots?: Array<{ startDate: string; endDate: string;
        availability?: { startDate?: string; endDate?: string; events?: Array<Record<string, unknown>> } }>;
    }
    const shared = { taskLink: { taskId: 'shared-task', projectId: 'p1' } };
    const eventsInOrder = [
      { ...shared, title: '4 日跨日日程', start: sh('18:30'), end: sh('19:30') },
      { ...shared, title: '无关新增', start: sh('15:00'), end: sh('16:00') },
      { ...shared, title: '5 日跨日日程', start: '2027-01-05T19:00:00+08:00', end: '2027-01-05T20:00:00+08:00' },
    ];
    const writeEvents = async (events: Array<Record<string, unknown>>) => {
      await scope(async () => {
        const input = await accountKv.get<SnapshotShape>(snapshotKey);
        await accountKv.set(snapshotKey, {
          ...input,
          snapshots: input!.snapshots!.map((snapshot, index) => index === 0
            ? { ...snapshot, availability: { ...snapshot.availability!, events: structuredClone(events) } }
            : snapshot),
        });
      });
    };
    await writeEvents(eventsInOrder);
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    await saveActualPlan(a.user.accountId, 'token-o', state);
    const original = await callAgent('result', { id }, { wxUin: uinA });
    expect(original.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    // 颠倒数组顺序再查 → 仍应核实：5 日事件不重叠 1 月 4 日不参与匹配；
    // 同标识的无关新增按标识＋标题＋起止全字段区分，不再随位置误判。
    await writeEvents([...eventsInOrder].reverse());
    const reversed = await callAgent('result', { id }, { wxUin: uinA });
    expect(reversed.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    expect(state.writes.length).toBe(writesAfterCommit); // 重查零任务写入
    // eslint-disable-next-line no-console
    console.info('ORCHE_SAME_TASK_LINK_PACKET ' + JSON.stringify({
      commit: commit.body, originalOrder: original.body, reversedOrder: reversed.body,
      counts: { taskWritesAfterCommit: writesAfterCommit, readbackTaskWrites: state.writes.length - writesAfterCommit },
    }));
  });

  // 军师 01a29e14 复审补测④：确认中途（首笔任务写入后）换连接，基线仍钉住确认时连接。
  it('Orche 回读：确认中途换连接仍以确认时连接为基线，B 下待核实、恢复 A 后核实且零重写任务', async () => {
    const seeded = await seedOrche();
    const { a, state } = seeded;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    const snapshotKey = 'outlook:calendar-snapshots:v1';
    interface SnapshotShape {
      connectionId?: string; requestedAt?: number;
      snapshots?: Array<{ startDate: string; endDate: string;
        availability?: { startDate?: string; endDate?: string; events?: Array<Record<string, unknown>> } }>;
    }
    // 钩子：首笔任务写入后把连接切到 B（连接、快照、读取状态一致为 B，事件不变）。
    let switched = false;
    state.onTaskWrite = async () => {
      if (switched) return;
      switched = true;
      await scope(async () => {
        await accountKv.set('outlook:calendar-connection:v1', { id: 'outlook-2', encrypted: 'synthetic' });
        const saved = await accountKv.get<SnapshotShape>(snapshotKey);
        await accountKv.set(snapshotKey, { ...saved, connectionId: 'outlook-2' });
        await accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-2', syncedAt: new Date().toISOString() });
      });
    };
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(switched).toBe(true); // 确认过程中确实发生了换连接
    const writesAfterCommit = state.writes.length;
    await saveActualPlan(a.user.accountId, 'token-o', state);
    // B 下按原操作号查结果 → 待核实（基线连接＝确认时与快照同批读取的 A，不是写入后重读值）。
    const underB = await callAgent('result', { id }, { wxUin: uinA });
    expect(underB.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    // 恢复 A → 可核实（只重查，不重写任务）。
    await scope(async () => {
      await accountKv.set('outlook:calendar-connection:v1', { id: 'outlook-1', encrypted: 'synthetic' });
      const saved = await accountKv.get<SnapshotShape>(snapshotKey);
      await accountKv.set(snapshotKey, { ...saved, connectionId: 'outlook-1' });
      await accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-1', syncedAt: new Date().toISOString() });
    });
    const underA = await callAgent('result', { id }, { wxUin: uinA });
    expect(underA.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified' } });
    expect(state.writes.length).toBe(writesAfterCommit);
    // eslint-disable-next-line no-console
    console.info('ORCHE_CONN_SWITCH_PACKET ' + JSON.stringify({
      commit: commit.body, underB: underB.body, underA: underA.body,
      counts: { taskWritesAfterCommit: writesAfterCommit, readbackTaskWrites: state.writes.length - writesAfterCommit },
    }));
  });

  it('保留确认期限：过预览期后确认不执行（claim 到期分支返 expired）且零写入，查结果仍可找回原操作', async () => {
    const { state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    vi.setSystemTime(new Date('2027-01-04T04:11:00Z'));
    // 微信内确认（bon 决定·队长 10:58）：过预览期后 commit 经原子 claim 的到期分支返 expired、
    // 零上游写入（claim 既有到期语义，非本次新引入）；原号查询仍恢复过期语义找回原操作。
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'expired' } });
    expect(state.writes).toHaveLength(0);
    const result = await callAgent('result', { id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ ok: true, data: { state: 'expired' } });
    expect(state.writes).toHaveLength(0);
  });

  it('操作与待查编号保留七天：一直不查、25 小时找回、反复查不续期、到期后拒绝', async () => {
    const { a, state } = await seedOrche();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    const { kv } = await import('./_storage.js');
    const binding = await kv.get<{ bindingId: string }>(`auth:wx-bind:v1:mt:${APP_NEW}:${uinA}`);
    const previewKey = `auth:bonlife-preview:v1:${id}`;
    const pendingKey = `auth:bonlife-pending-op:v1:${binding!.bindingId}`;
    const createdExpiry = await storedExpiry(previewKey);
    const pendingExpiry = await storedExpiry(pendingKey);
    expect(createdExpiry).not.toBeNull();
    expect(pendingExpiry).not.toBeNull();
    expect(createdExpiry!).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(pendingExpiry!).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    // 确认后一直不查，隔 25 小时首次找回
    vi.setSystemTime(new Date('2027-01-05T05:00:00Z'));
    const status25 = await callAgent('status', {}, { wxUin: uinA });
    expect(status25.body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'orche' } });
    const firstLookup = await callAgent('result', { id }, { wxUin: uinA });
    expect(firstLookup.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(await storedExpiry(previewKey)).toBe(createdExpiry);
    expect(await storedExpiry(pendingKey)).toBe(pendingExpiry);
    expect(state.writes.length).toBe(writesAfterCommit);
    // 七天截止前反复查：不续期
    vi.setSystemTime(new Date(createdExpiry! - 3600_000));
    for (let i = 0; i < 3; i++) {
      const repeated = await callAgent('result', { id }, { wxUin: uinA });
      expect(repeated.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    }
    expect(await storedExpiry(previewKey)).toBe(createdExpiry);
    expect(await storedExpiry(pendingKey)).toBe(pendingExpiry);
    expect(state.writes.length).toBe(writesAfterCommit);
    // 到期后拒绝
    vi.setSystemTime(new Date(createdExpiry! + 2000));
    const expired = await callAgent('result', { id }, { wxUin: uinA });
    expect(expired.status).toBe(404);
    expect((expired.body as { error: { code: string } }).error.code).toBe('EXPIRED');
    const statusExpired = await callAgent('status', {}, { wxUin: uinA });
    expect(JSON.stringify(statusExpired.body)).not.toContain('pendingOperationId');
    expect(state.writes.length).toBe(writesAfterCommit);
  });

  it('隔天样本走两天刷新简报实际入口：次日排入前待核对，两天逐项吻合后一致', async () => {
    const { a, state } = await seedOrche({
      budgetMinutes: 30, selectedIds: ['big'],
      extraTasks: [
        task('tomorrow', 'p1', '明天已有安排 30分钟', { priority: 1, isAllDay: true, dueDate: '2027-01-05T00:00:00+0800' }),
        task('big', 'p1', '大任务 120分钟', { priority: 1, isAllDay: true, dueDate: sh('00:00').replace('+08:00', '+0800') }),
        task('root', 'p1', '出门todo模版', { isAllDay: true, dueDate: '2027-01-10T00:00:00+0800' }),
      ],
    });
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    await scope(async () => {
      const key = 'outlook:calendar-snapshots:v1';
      const input = await accountKv.get<{ snapshots: Array<Record<string, unknown>> }>(key);
      if (!input) throw Error('missing synthetic Outlook fixture');
      await accountKv.set(key, { ...input, snapshots: input.snapshots.map(snapshot => ({ ...snapshot, tags: {} })) });
    });
    const ticktick = (await import('./ticktick-trips.js')).default;
    const engine = await import('./_ruleReplan.js');
    const originalPlanner = engine.runRuleReplan;
    const planner = vi.spyOn(engine, 'runRuleReplan').mockImplementation(async options => originalPlanner(options));
    const dispatch = vi.spyOn(await import('./_cloudScheduler.js'), 'dispatchFullReplan')
      .mockImplementation(async () => { throw new Error('outbound replan dispatch was called'); });
    try {
      const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
      const id = (preview.body as { data: { id: string } }).data.id;
      const commit = await callAgent('commit', { id }, { wxUin: uinA });
      expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
      const writesAfterCommit = state.writes.length;
      expect(writesAfterCommit).toBe(3);
      const webSave = async (date: string) => withoutOutlookConnection(a.user.accountId, async () => {
        vi.stubEnv('VERCEL', '');
        try {
          const headers = { cookie: a.cookie, 'x-forwarded-proto': 'https' };
          if (date === '2027-01-05') {
            const settings = await call(ticktick, request('PATCH', { budgetMinutes: 180 }, headers));
            expect(settings).toMatchObject({ status: 200, body: { ok: true } });
          }
          const response = await call(ticktick, request('POST', undefined, headers, { action: 'briefing', format: 'json' }));
          expect(response).toMatchObject({ status: 200, body: { date } });
          const { readTickTickPlanDetailsFor } = await import('./_ticktickPlanDetails.js');
          const plan = await scope(() => readTickTickPlanDetailsFor(date));
          return plan;
        } finally { vi.stubEnv('VERCEL', '1'); }
      });
      const jan4 = await webSave(TODAY);
      expect(jan4?.selected.map(item => item.id)).toContain('tomorrow');
      expect(jan4?.selected.map(item => item.id)).not.toContain('big');
      expect(jan4?.selected.map(item => item.id)).not.toContain('dated-unscheduled');
      expect(state.writes.length).toBe(writesAfterCommit + 4);
      expect(planner).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2027-01-05T01:00:00Z'));
      const beforeSave = await callAgent('result', { id }, { wxUin: uinA });
      expect(beforeSave.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
      expect(state.writes.length).toBe(writesAfterCommit + 4);
      const jan5 = await webSave('2027-01-05');
      expect(jan5?.selected.find(item => item.id === 'big')).toMatchObject({
        start: expect.stringMatching(/^2027-01-05T/), end: expect.stringMatching(/^2027-01-05T/),
      });
      expect(state.writes.length).toBe(writesAfterCommit + 8);
      expect(planner).toHaveBeenCalledTimes(2);
      const afterSave = await callAgent('result', { id }, { wxUin: uinA });
      expect(afterSave.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
      expect(state.writes.length).toBe(writesAfterCommit + 8);
      expect(dispatch).not.toHaveBeenCalled();
      // 时段被改：任务记录时段与已保存结果不符
      const dated = findTask(state, 'p1', 'dated-unscheduled')!;
      const originalStart = dated.startDate; const originalDue = dated.dueDate;
      dated.startDate = '2027-01-04T21:00:00.000+0800'; dated.dueDate = '2027-01-04T21:15:00.000+0800';
      const changedSlot = await callAgent('result', { id }, { wxUin: uinA });
      expect(changedSlot.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
      dated.startDate = originalStart; dated.dueDate = originalDue;
      // 缺记录：任务记录缺失
      const removed = state.tasksByProject.p1.splice(state.tasksByProject.p1.findIndex(item => item.id === 'dated-unscheduled'), 1)[0];
      const missingTask = await callAgent('result', { id }, { wxUin: uinA });
      expect(missingTask.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
      state.tasksByProject.p1.push(removed);
      // 来源失败：保持待核对
      state.fail = { path: '/project/p1/data', status: 503 };
      const sourceFail = await callAgent('result', { id }, { wxUin: uinA });
      expect(sourceFail.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
      state.fail = undefined;
      expect(state.writes.length).toBe(writesAfterCommit + 8);
    } finally {
      planner.mockRestore(); dispatch.mockRestore();
    }
  });

  it('同日旧简报不算已核对：11:55 简报下确认和查结果待核对，12:05 刷新后转一致', async () => {
    const { a, state } = await seedOrche({
      budgetMinutes: 30, selectedIds: [],
      extraTasks: [
        task('root', 'p1', '出门todo模版', { isAllDay: true, dueDate: '2027-01-10T00:00:00+0800' }),
        task('evening-a', 'p1', '测试晚间 A', { isAllDay: false, timeZone: 'Asia/Shanghai', startDate: sh('20:00'), dueDate: sh('20:15') }),
        task('evening-b', 'p1', '测试晚间 B', { isAllDay: false, timeZone: 'Asia/Shanghai', startDate: sh('20:15'), dueDate: sh('20:30') }),
      ],
    });
    state.inbox.tasks = [];
    state.tasksByProject.p1 = state.tasksByProject.p1.filter(item => item.id !== 'dated-unscheduled');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    await scope(async () => {
      const key = 'outlook:calendar-snapshots:v1';
      const input = await accountKv.get<{ snapshots: Array<Record<string, unknown>> }>(key);
      if (!input) throw Error('missing synthetic Outlook fixture');
      await accountKv.set(key, { ...input, snapshots: input.snapshots.map(snapshot => ({ ...snapshot, tags: {} })) });
    });
    const ticktick = (await import('./ticktick-trips.js')).default;
    const engine = await import('./_ruleReplan.js');
    const originalPlanner = engine.runRuleReplan;
    const planner = vi.spyOn(engine, 'runRuleReplan').mockImplementation(async options => originalPlanner(options));
    const dispatch = vi.spyOn(await import('./_cloudScheduler.js'), 'dispatchFullReplan')
      .mockImplementation(async () => { throw new Error('outbound replan dispatch was called'); });
    try {
      const webSave = async () => withoutOutlookConnection(a.user.accountId, async () => {
        vi.stubEnv('VERCEL', '');
        try {
          const response = await call(ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'briefing', format: 'json' }));
          expect(response).toMatchObject({ status: 200, body: { date: TODAY } });
          const { readTickTickPlanDetailsFor } = await import('./_ticktickPlanDetails.js');
          return scope(() => readTickTickPlanDetailsFor(TODAY));
        } finally { vi.stubEnv('VERCEL', '1'); }
      });
      vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
      const oldBrief = await webSave();
      expect(oldBrief?.generatedAt).toBe('2027-01-04T03:55:00.000Z');
      expect(oldBrief?.selected).toEqual([]);
      expect(oldBrief?.rules?.results.find(result => result.id === 'visibility-timed')).toMatchObject({ status: 'success' });
      expect(findTask(state, 'p1', 'evening-a')?.tags).toContain('hidden');
      const writesBeforeConfirm = state.writes.length;
      vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
      const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
      const id = (preview.body as { data: { id: string; changes: Array<{ id: string }> } }).data.id;
      const commit = await callAgent('commit', { id }, { wxUin: uinA });
      expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending', failures: [] } });
      expect(JSON.stringify(commit.body)).not.toContain('webReadbackSource');
      expect(state.writes.length).toBe(writesBeforeConfirm + 2);
      const status = await callAgent('status', {}, { wxUin: uinA });
      expect(status.body).toMatchObject({ data: { pendingOperationId: id, pendingOperationModule: 'orche' } });
      const beforeRefresh = await callAgent('result', { id }, { wxUin: uinA });
      expect(beforeRefresh.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
      const writesBeforeRefresh = state.writes.length;
      vi.setSystemTime(new Date('2027-01-04T04:05:00Z'));
      const newBrief = await webSave();
      expect(newBrief?.generatedAt).toBe('2027-01-04T04:05:00.000Z');
      expect(newBrief?.selected).toEqual([]);
      expect(Number(newBrief?.saveSeq ?? 0)).toBeGreaterThan(Number(oldBrief?.saveSeq ?? 0));
      const afterRefresh = await callAgent('result', { id }, { wxUin: uinA });
      expect(afterRefresh.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
      expect(state.writes.length).toBe(writesBeforeRefresh);
      expect(planner).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      planner.mockRestore(); dispatch.mockRestore();
    }
  });

  it('确认与刷新同一时刻按保存顺序区分先后', async () => {
    const { a, state } = await seedOrche({
      budgetMinutes: 30, selectedIds: [],
      extraTasks: [
        task('root', 'p1', '出门todo模版', { isAllDay: true, dueDate: '2027-01-10T00:00:00+0800' }),
        task('evening-a', 'p1', '测试晚间 A', { isAllDay: false, timeZone: 'Asia/Shanghai', startDate: sh('20:00'), dueDate: sh('20:15') }),
        task('evening-b', 'p1', '测试晚间 B', { isAllDay: false, timeZone: 'Asia/Shanghai', startDate: sh('20:15'), dueDate: sh('20:30') }),
      ],
    });
    state.inbox.tasks = [];
    state.tasksByProject.p1 = state.tasksByProject.p1.filter(item => item.id !== 'dated-unscheduled');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const scope = <T>(read: () => Promise<T>) => runAccountRequest(() => { authorizeAccountScope(a.user.accountId); return read(); });
    await scope(async () => {
      const key = 'outlook:calendar-snapshots:v1';
      const input = await accountKv.get<{ snapshots: Array<Record<string, unknown>> }>(key);
      if (!input) throw Error('missing synthetic Outlook fixture');
      await accountKv.set(key, { ...input, snapshots: input.snapshots.map(snapshot => ({ ...snapshot, tags: {} })) });
    });
    const ticktick = (await import('./ticktick-trips.js')).default;
    const webSave = async () => withoutOutlookConnection(a.user.accountId, async () => {
      vi.stubEnv('VERCEL', '');
      try {
        const response = await call(ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'briefing', format: 'json' }));
        expect(response).toMatchObject({ status: 200, body: { date: TODAY } });
        const { readTickTickPlanDetailsFor } = await import('./_ticktickPlanDetails.js');
        return scope(() => readTickTickPlanDetailsFor(TODAY));
      } finally { vi.stubEnv('VERCEL', '1'); }
    });
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
    const oldBrief = await webSave();
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const newBrief = await webSave();
    expect(newBrief?.generatedAt).toBe(oldBrief?.generatedAt);
    expect(Number(newBrief?.saveSeq ?? 0)).toBeGreaterThan(Number(oldBrief?.saveSeq ?? 0));
    const result = await callAgent('result', { id }, { wxUin: uinA });
    expect(result.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
  });

  it('旧数据晚保存不能误报一致', async () => {
    const { a, state, scope, accountKv, webSave } = await setupSameDayScenario();
    const { readTickTickPlanDetailsFor, dailyPlanHistoryKey } = await import('./_ticktickPlanDetails.js');
    const { DAILY_PLAN_KEY, PLAN_SAVE_SEQ_KEY } = await import('./_ticktickDailyPlan.js');
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    const oldBrief = await webSave();
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    // 模拟网页在确认前读到旧时段、确认完成后才保存（saveSeq 变大，但 inputs 是旧时段）
    await scope(async () => {
      const saved = await accountKv.get<{ connectionId: string; briefing: Record<string, unknown> }>(DAILY_PLAN_KEY);
      const briefing = structuredClone(saved!.briefing);
      briefing.generatedAt = '2027-01-04T04:00:00.000Z';
      if (briefing.rules) (briefing.rules as Record<string, unknown>).generatedAt = '2027-01-04T04:00:00.000Z';
      briefing.saveSeq = await accountKv.incr(PLAN_SAVE_SEQ_KEY);
      await accountKv.set(DAILY_PLAN_KEY, { ...saved, briefing });
      await accountKv.set(dailyPlanHistoryKey(TODAY), { connectionId: saved!.connectionId, briefing }, { ex: 8 * 86400 });
    });
    const lateSave = await scope(() => readTickTickPlanDetailsFor(TODAY));
    expect(Number(lateSave?.saveSeq ?? 0)).toBeGreaterThan(Number(oldBrief?.saveSeq ?? 0));
    const afterLateSave = await callAgent('result', { id }, { wxUin: uinA });
    expect(afterLateSave.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
    expect(JSON.stringify(afterLateSave.body)).not.toContain('webReadbackSource');
    expect(state.writes.length).toBe(writesAfterCommit);
    // 恢复正常刷新后可用原编号核对一致
    vi.setSystemTime(new Date('2027-01-04T04:05:00Z'));
    await webSave();
    const afterNormal = await callAgent('result', { id }, { wxUin: uinA });
    expect(afterNormal.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.length).toBe(writesAfterCommit);
  });

  it('跳过每日排期沿用旧简报不能误报一致', async () => {
    const { state, scope, accountKv, webSave } = await setupSameDayScenario();
    const { RULE_CONFIG_KEY, readSchedulingRules } = await import('./_schedulingRules.js');
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    const oldBrief = await webSave();
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    // 规则移除 daily-plan，刷新时沿用旧简报
    const originalConfig = await scope(() => readSchedulingRules());
    await scope(async () => {
      const config = structuredClone(originalConfig);
      config.removed = [...new Set([...(config.removed ?? []), 'daily-plan'])];
      config.order = config.order.filter(item => item !== 'daily-plan');
      if (Array.isArray(config.groups)) {
        config.groups = config.groups.map(group => ({ ...group, rules: group.rules.filter(item => item !== 'daily-plan') }))
          .filter(group => group.rules.length > 0);
      }
      await accountKv.set(RULE_CONFIG_KEY, config);
    });
    vi.setSystemTime(new Date('2027-01-04T04:05:00Z'));
    const skippedBrief = await webSave();
    expect(skippedBrief?.saveSeq).toBe(oldBrief?.saveSeq);
    expect(skippedBrief?.generatedAt).toBe(oldBrief?.generatedAt);
    const afterSkip = await callAgent('result', { id }, { wxUin: uinA });
    expect(afterSkip.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    expect(JSON.stringify(afterSkip.body)).not.toContain('webReadbackSource');
    expect(state.writes.length).toBe(writesAfterCommit);
    // 恢复 daily-plan 并正常刷新后核对一致
    await scope(async () => { await accountKv.set(RULE_CONFIG_KEY, originalConfig); });
    vi.setSystemTime(new Date('2027-01-04T04:06:00Z'));
    const normalBrief = await webSave();
    expect(Number(normalBrief?.saveSeq ?? 0)).toBeGreaterThan(Number(oldBrief?.saveSeq ?? 0));
    const afterNormal = await callAgent('result', { id }, { wxUin: uinA });
    expect(afterNormal.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.length).toBe(writesAfterCommit);
  });

  it('确认时读保存序号失败返回 NOT_EXECUTED 且保留原预览；恢复后双击只写一次', async () => {
    const { a, state, webSave } = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await webSave();
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const storage = await import('./_storage.js');
    const previewKey = `auth:bonlife-preview:v1:${id}`;
    const beforePreview = await storage.kv.get<{ status: string; expiresAt: number }>(previewKey);
    const expiryBefore = await storedExpiry(previewKey);
    const seqKey = `account:${a.user.accountId}:ticktick:daily-plan-seq:v1`;
    const originalGet = storage.kv.get;
    let seqFailing = true;
    const spy = vi.spyOn(storage.kv, 'get').mockImplementation(async (key: string) => {
      if (key === seqKey && seqFailing) throw new Error('seq read failed');
      return originalGet(key);
    });
    const writesBeforeCommit = state.writes.length;
    try {
      const [left, right] = await Promise.all([
        callAgent('commit', { id }, { wxUin: uinA }),
        callAgent('commit', { id }, { wxUin: uinA }),
      ]);
      for (const rejected of [left, right]) {
        expect(rejected.status).toBe(503);
        expect(rejected.body).toMatchObject({ ok: false, error: { code: 'NOT_EXECUTED', message: expect.stringContaining('未执行任何写入') } });
      }
      expect(state.writes.length).toBe(writesBeforeCommit);
      const afterReject = await storage.kv.get<{ status: string; expiresAt: number }>(previewKey);
      expect(afterReject).toMatchObject({ status: 'pending', expiresAt: beforePreview!.expiresAt });
      expect(await storedExpiry(previewKey)).toBe(expiryBefore);
      seqFailing = false;
      const [first, second] = await Promise.all([
        callAgent('commit', { id }, { wxUin: uinA }),
        callAgent('commit', { id }, { wxUin: uinA }),
      ]);
      const states = [first, second].map(item => (item.body as { data?: { state?: string } }).data?.state);
      expect(states.filter(value => value === 'pending' || value === 'completed')).toHaveLength(2);
      expect(state.writes.length).toBe(writesBeforeCommit + 2);
    } finally { spy.mockRestore(); }
    vi.setSystemTime(new Date('2027-01-04T04:05:00Z'));
    await webSave();
    const afterRefresh = await callAgent('result', { id }, { wxUin: uinA });
    expect(afterRefresh.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.length).toBe(writesBeforeCommit + 2);
  });

  it('已写入但缺确认序号的操作可凭可靠新排期核对完成', async () => {
    const { state, webSave } = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await webSave();
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const commit = await callAgent('commit', { id }, { wxUin: uinA });
    expect(commit.body).toMatchObject({ data: { state: 'pending', webReadback: 'pending' } });
    const writesAfterCommit = state.writes.length;
    // 按实际读取位置（rawKv，无账号前缀）确认序号先有后无，且到期时间不变
    const raw = await import('./_storage.js');
    const previewKey = `auth:bonlife-preview:v1:${id}`;
    const before = await raw.kv.get<{ result?: Record<string, unknown>; retainUntil?: number }>(previewKey);
    expect(typeof before?.result?.planSeqAtCommit).toBe('number');
    const expiryBefore = await storedExpiry(previewKey);
    expect(expiryBefore).not.toBeNull();
    const updated = structuredClone(before!);
    delete updated.result!.planSeqAtCommit;
    const remaining = Math.max(1, (before!.retainUntil ?? expiryBefore!) - Date.now());
    await raw.kv.set(previewKey, updated, { px: remaining });
    const afterEdit = await raw.kv.get<{ result?: Record<string, unknown> }>(previewKey);
    expect(afterEdit?.result?.planSeqAtCommit).toBeUndefined();
    expect(await storedExpiry(previewKey)).toBe(expiryBefore);
    // 旧简报仍不能通过
    const oldBriefResult = await callAgent('result', { id }, { wxUin: uinA });
    expect(oldBriefResult.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
    expect(JSON.stringify(oldBriefResult.body)).not.toContain('webReadbackSource');
    // 正常刷新后凭实际读入时段恢复一致，且不重写
    vi.setSystemTime(new Date('2027-01-04T04:05:00Z'));
    await webSave();
    const recovered = await callAgent('result', { id }, { wxUin: uinA });
    expect(recovered.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
    expect(state.writes.length).toBe(writesAfterCommit);
  });

  it('暂停点并发：刷新读到旧时段后确认完成再保存，不能误报一致', async () => {
    const { a, state, scope, accountKv, ticktick, webSave } = await setupSameDayScenario();
    const removeOutlook = () => scope(async () => {
      await accountKv.del('outlook:calendar-connection:v1');
      await accountKv.del('outlook:calendar-read-status:v1');
    });
    const restoreOutlook = () => scope(async () => {
      await accountKv.set('outlook:calendar-connection:v1', { id: 'outlook-1', encrypted: 'synthetic' });
      await accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-1', syncedAt: new Date().toISOString() });
    });
    const rawWebSave = async () => {
      vi.stubEnv('VERCEL', '');
      try {
        const response = await call(ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'briefing', format: 'json' }));
        expect(response).toMatchObject({ status: 200, body: { date: TODAY } });
        const { readTickTickPlanDetailsFor } = await import('./_ticktickPlanDetails.js');
        return scope(() => readTickTickPlanDetailsFor(TODAY));
      } finally { vi.stubEnv('VERCEL', '1'); }
    };
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await webSave();
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const id = (preview.body as { data: { id: string } }).data.id;
    const baseFetch = globalThis.fetch;
    const token = 'token-o';
    const capture = async (method: string, path: string, body?: unknown) => {
      const response = await baseFetch(`https://api.ticktick.com/open/v1${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return response.text();
    };
    const cached = new Map<string, string>();
    cached.set('GET /project', await capture('GET', '/project'));
    cached.set('POST /task/filter {"status":[0,2]}', await capture('POST', '/task/filter', { status: [0, 2] }));
    cached.set('GET /project/inbox/data', await capture('GET', '/project/inbox/data'));
    cached.set('GET /project/p1/data', await capture('GET', '/project/p1/data'));
    cached.set('GET /project/p2/data', await capture('GET', '/project/p2/data'));
    let staleMode = true; let gateUsed = false; let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (staleMode) {
        const path = new URL(String(input)).pathname.replace(/^\/open\/v1/, '');
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? init.body : '';
        const key = `${method} ${path}${body ? ` ${body}` : ''}`;
        if (cached.has(key)) {
          if (!gateUsed) { gateUsed = true; await gate; }
          return new Response(cached.get(key)!, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return baseFetch(input, init);
    });
    try {
      const writesBeforeCommit = state.writes.length;
      const refreshPromise = (async () => {
        await removeOutlook();
        try { return await rawWebSave(); }
        finally { await restoreOutlook(); }
      })();
      for (let i = 0; i < 200 && !gateUsed; i++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(gateUsed).toBe(true);
      await restoreOutlook();
      const commit = await callAgent('commit', { id }, { wxUin: uinA });
      expect(commit.body).toMatchObject({ data: { state: 'pending', failures: [] } });
      const writesAfterCommit = state.writes.length;
      expect(writesAfterCommit).toBe(writesBeforeCommit + 2);
      await removeOutlook();
      releaseGate();
      await refreshPromise;
      staleMode = false;
      const late = await callAgent('result', { id }, { wxUin: uinA });
      expect(late.body).toMatchObject({ data: { state: 'pending', webReadback: 'mismatch' } });
      expect(JSON.stringify(late.body)).not.toContain('webReadbackSource');
      expect(state.writes.length).toBe(writesAfterCommit);
      vi.setSystemTime(new Date('2027-01-04T04:05:00Z'));
      await webSave();
      const verified = await callAgent('result', { id }, { wxUin: uinA });
      expect(verified.body).toMatchObject({ data: { state: 'completed', webReadback: 'verified', webReadbackSource: 'plan-details' } });
      expect(state.writes.length).toBe(writesAfterCommit);
    } finally {
      staleMode = false;
      releaseGate();
      vi.unstubAllGlobals();
      // 恢复 fake fetch（每个用例 beforeEach 会重新安装，但同一用例内后续无需更多请求）
    }
  });

  it('同步、重排和 plan-details 响应不返回 inputs 与隐藏待办明细', async () => {
    const { a, ticktick, webSave } = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await webSave();
    vi.stubEnv('VERCEL', '');
    try {
      const headers = { cookie: a.cookie, 'x-forwarded-proto': 'https' };
      const sync = await call(ticktick, request('POST', undefined, headers));
      expect(sync.status).toBe(200);
      expect(sync.body).toHaveProperty('details');
      const syncText = JSON.stringify(sync.body);
      expect(syncText).not.toContain('"inputs"');
      expect(syncText).not.toContain('测试晚间 A');
      expect(syncText).not.toContain('测试晚间 B');
      const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
      const { kv: accountKv } = await import('./_accountKv.js');
      const { createHash } = await import('node:crypto');
      await runAccountRequest(async () => {
        authorizeAccountScope(a.user.accountId);
        await accountKv.set('ticktick:daily-special-success:v1', {
          date: TODAY, connectionId: createHash('sha256').update('token-o').digest('hex'),
        });
      });
      const replan = await call(ticktick, request('POST', undefined, headers, { action: 'replan-today' }));
      expect([200, 202]).toContain(replan.status);
      if (replan.status === 200) {
        expect(replan.body).toHaveProperty('details');
        const replanText = JSON.stringify(replan.body);
        expect(replanText).not.toContain('"inputs"');
        expect(replanText).not.toContain('测试晚间 A');
        expect(replanText).not.toContain('测试晚间 B');
      } else {
        // 202（busy）同样过成功回包检查：回包形状为 ok/busy，且如含明细也不回隐藏项身份。
        expect(replan.body).toMatchObject({ ok: false, busy: true });
        const busyText = JSON.stringify(replan.body);
        expect(busyText).not.toContain('测试晚间 A');
        expect(busyText).not.toContain('测试晚间 B');
      }
      const planDetails = await call(ticktick, request('GET', undefined, headers, { action: 'plan-details' }));
      expect(planDetails.status).toBe(200);
      const planBody = planDetails.body as { details: { selected?: unknown[]; breakdown?: {
        taskReservations?: Array<Record<string, unknown>>; important?: unknown[]; taskOccupiedMinutes?: number } } };
      expect(JSON.stringify(planBody)).not.toContain('"inputs"');
      // 军师方案 C 行 1：本人网页 plan-details 保留主线展示——A/B 只出现在预留行
      // （taskReservations），不混进入选或重要清单；A/B 共 30 分钟、隐藏占用仍计时。
      expect(JSON.stringify(planBody.details.selected ?? [])).not.toContain('测试晚间 A');
      expect(JSON.stringify(planBody.details.selected ?? [])).not.toContain('测试晚间 B');
      expect(JSON.stringify(planBody.details.breakdown?.important ?? [])).not.toContain('evening-a');
      const reservations = planBody.details.breakdown?.taskReservations ?? [];
      const evening = reservations.filter(item => item.id === 'evening-a' || item.id === 'evening-b');
      expect(evening).toHaveLength(2);
      const intervalMinutes = (item: Record<string, unknown>) => ((item.intervals ?? []) as Array<{ start: string; end: string }>)
        .reduce((sum, interval) => sum + (Date.parse(interval.end) - Date.parse(interval.start)) / 60_000, 0);
      expect(evening.reduce((sum, item) => sum + intervalMinutes(item), 0)).toBe(30);
      expect(planBody.details.breakdown?.taskOccupiedMinutes).toBe(30);
      // 军师方案 C 行 3：小工具及 PA 的 Orche 查询——briefing/plan-details/execution/today 均检查，
      // 隐藏占用可计时、身份不外带；对外响应一律不回 inputs。
      const orcheResources = ['today', 'briefing', 'plan-details', 'execution'];
      const orcheBodies: string[] = [];
      for (const resource of orcheResources) {
        const res = await callAgent('query', { module: 'orche', resource, date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
        expect(res.status, resource).toBe(200);
        orcheBodies.push(JSON.stringify(res.body));
      }
      for (const text of orcheBodies) {
        expect(text).not.toContain('测试晚间 A');
        expect(text).not.toContain('测试晚间 B');
        expect(text).not.toContain('evening-a');
        expect(text).not.toContain('evening-b');
        expect(text).not.toContain('"inputs"');
      }
      // eslint-disable-next-line no-console
      console.info('BONLIFE_PLAN_C_PACKET ' + JSON.stringify({
        syncTaskReservations: (sync.body as { details?: { breakdown?: { taskReservations?: unknown[] } } }).details?.breakdown?.taskReservations ?? null,
        webPlanDetailsReservations: reservations,
        webTaskOccupiedMinutes: planBody.details.breakdown?.taskOccupiedMinutes ?? null,
        orcheChecked: orcheResources,
        orcheHiddenIdentityAbsent: true,
      }));
    } finally { vi.stubEnv('VERCEL', '1'); }
  });

  // 军师方案 C.1（旧快照隐私修复）：把军师附件的 7 组场景固化为隔离回归。
  // 受限响应只有在快照与当前状态均能确认可见时才返回任务身份；缺标记、证据矛盾
  // 或无法核实的旧行默认去身份（占时、额度和窗口保留），本人网页保留原展示。
  type LegacyMode = 'new-hidden' | 'old-inputs' | 'old-missing' | 'old-deleted'
    | 'old-retag-hidden' | 'old-retag-visible' | 'new-visible-now-hidden';
  const LEGACY_MODES: LegacyMode[] = ['new-hidden', 'old-inputs', 'old-missing', 'old-deleted',
    'old-retag-hidden', 'old-retag-visible', 'new-visible-now-hidden'];

  async function applyLegacyMode(mode: LegacyMode | 'positive-visible') {
    const scenario = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await scenario.webSave();
    const { state, scope, accountKv, a } = scenario;
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    // 旧快照条件：改已保存简报的预留行标记与 inputs（模拟修复前落库的旧快照）。
    await scope(async () => {
      const saved = await accountKv.get<{ briefing?: {
        breakdown?: { taskReservations?: Array<Record<string, unknown>> }; inputs?: Array<Record<string, unknown>> } }>(DAILY_PLAN_KEY);
      const briefing = saved?.briefing;
      if (!briefing) throw new Error('missing saved briefing');
      for (const row of briefing.breakdown?.taskReservations ?? []) {
        if (mode === 'new-visible-now-hidden' || mode === 'positive-visible') row.hidden = false;
        else if (mode !== 'new-hidden') delete row.hidden;
      }
      if (mode === 'old-missing' || mode === 'old-deleted') delete briefing.inputs;
      if (mode === 'positive-visible') {
        // 军师补测 stable-visible（真实可见正例）：快照自身一致可见——预留行
        // hidden=false 且 inputs 不再标隐藏；矛盾证据场景在 conflict 用例单独测。
        const input = (briefing.inputs ?? []).find(item => item.id === 'evening-a');
        if (input) input.tags = [];
      }
      await accountKv.set(DAILY_PLAN_KEY, saved);
    });
    // 实时任务条件：删除 / 改标签 / 改名（模拟实时状态变化）。
    const p1 = state.tasksByProject.p1;
    if (mode === 'old-deleted') {
      state.tasksByProject.p1 = p1.filter(item => item.id !== 'evening-a' && item.id !== 'evening-b');
    }
    for (const item of state.tasksByProject.p1) {
      if (item.id !== 'evening-a' && item.id !== 'evening-b') continue;
      if (mode === 'old-retag-visible') {
        item.title = item.id === 'evening-a' ? '改名A' : '改名B';
        unhideTags(item);
      }
      if (mode === 'positive-visible' && item.id === 'evening-a') {
        // 真实可见：解除隐藏、保持原标题（B 维持隐藏快照与实时隐藏）。
        unhideTags(item);
      }
      if (mode === 'old-retag-hidden') item.tags = [...liveTags(item), 'hidden'];
    }
    return { scenario, a };
  }

  it.each(LEGACY_MODES)('旧快照 C.1 回归：%s——受限面去身份、网页保留占时', async (mode) => {
    const { scenario, a } = await applyLegacyMode(mode);
    vi.stubEnv('VERCEL', '');
    try {
      // 受限响应面（小工具及 PA 的 Orche 查询）：旧标题、原始 ID 一律不回。
      for (const resource of ['briefing', 'plan-details', 'execution']) {
        const res = await callAgent('query', { module: 'orche', resource, date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
        expect(res.status, `${mode}/${resource}`).toBe(200);
        const text = JSON.stringify(res.body);
        expect(text, `${mode}/${resource} 旧标题`).not.toContain('测试晚间 A');
        expect(text, `${mode}/${resource} 旧标题`).not.toContain('测试晚间 B');
        expect(text, `${mode}/${resource} 原始 ID`).not.toContain('evening-a');
        expect(text, `${mode}/${resource} 原始 ID`).not.toContain('evening-b');
        expect(text, `${mode}/${resource} inputs`).not.toContain('"inputs"');
      }
      // 本人网页 plan-details：保留原展示与占时（A/B 两条预留行、共 30 分钟）。
      const headers = { cookie: a.cookie, 'x-forwarded-proto': 'https' };
      const planDetails = await call(scenario.ticktick, request('GET', undefined, headers, { action: 'plan-details' }));
      expect(planDetails.status).toBe(200);
      const details = (planDetails.body as { details: { breakdown?: {
        taskReservations?: Array<Record<string, unknown>>; taskOccupiedMinutes?: number } } }).details;
      const evening = (details.breakdown?.taskReservations ?? []).filter(item => item.id === 'evening-a' || item.id === 'evening-b');
      expect(evening, `${mode} 网页保留`).toHaveLength(2);
      expect(details.breakdown?.taskOccupiedMinutes).toBe(30);
      expect(JSON.stringify(planDetails.body)).not.toContain('"inputs"');
    } finally { vi.stubEnv('VERCEL', '1'); }
  });

  it('旧快照 C.1 正例：快照与实时一致确认可见的普通定时项仍回身份', async () => {
    await applyLegacyMode('positive-visible');
    vi.stubEnv('VERCEL', '');
    try {
      const res = await callAgent('query', { module: 'orche', resource: 'briefing', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(res.status).toBe(200);
      // 快照一致可见（行 hidden=false 且 inputs 未标隐藏）＋实时确认可见 → 预留行身份保留；
      // B 维持隐藏快照与实时隐藏（军师补测要求正例与矛盾证据分开测）→ 仍不回身份。
      const data = (res.body as { data: { briefing?: { breakdown?: {
        taskReservations?: Array<Record<string, unknown>> } } } }).data;
      const rows = data.briefing?.breakdown?.taskReservations ?? [];
      expect(rows.some(item => item.id === 'evening-a')).toBe(true);
      expect(rows.some(item => item.id === 'evening-b')).toBe(false);
      expect(JSON.stringify(res.body)).not.toContain('测试晚间 B');
    } finally { vi.stubEnv('VERCEL', '1'); }
  });

  it('旧快照 C.1 证据冲突：行标可见但 inputs 仍标隐藏，实时解隐藏改名也不回旧身份', async () => {
    // 军师补测 conflict：保留 B 输入的 hidden，只改 B 预留行 hidden=false，
    // 并把实时 B 改名和解除隐藏——证据冲突按无法核实处理，不回旧身份。
    const scenario = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await scenario.webSave();
    const { state, scope, accountKv } = scenario;
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    await scope(async () => {
      const saved = await accountKv.get<{ briefing?: {
        breakdown?: { taskReservations?: Array<Record<string, unknown>> }; inputs?: Array<Record<string, unknown>> } }>(DAILY_PLAN_KEY);
      const briefing = saved?.briefing;
      if (!briefing) throw new Error('missing saved briefing');
      for (const row of briefing.breakdown?.taskReservations ?? []) {
        if (row.id === 'evening-a') row.hidden = true;   // A：快照与实时一致隐藏（对照）。
        if (row.id === 'evening-b') row.hidden = false;  // B：行标可见，与 inputs 矛盾。
      }
      const input = (briefing.inputs ?? []).find(item => item.id === 'evening-b');
      if (input) input.tags = ['hidden'];                // B 的 inputs 仍标隐藏。
      await accountKv.set(DAILY_PLAN_KEY, saved);
    });
    for (const item of state.tasksByProject.p1) {
      if (item.id === 'evening-a') item.tags = [...liveTags(item), 'hidden'];
      if (item.id === 'evening-b') {
        item.title = '改名B';
        unhideTags(item);
      }
    }
    vi.stubEnv('VERCEL', '');
    try {
      for (const resource of ['briefing', 'plan-details', 'execution']) {
        const res = await callAgent('query', { module: 'orche', resource, date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
        expect(res.status, resource).toBe(200);
        const text = JSON.stringify(res.body);
        expect(text, `${resource} 冲突旧标题`).not.toContain('测试晚间 B');
        expect(text, `${resource} 对照旧标题`).not.toContain('测试晚间 A');
        expect(text, `${resource} 原始 ID`).not.toContain('evening-a');
        expect(text, `${resource} 原始 ID`).not.toContain('evening-b');
      }
    } finally { vi.stubEnv('VERCEL', '1'); }
  });

  it('C.1 缺口 1：已入选任务实时删除后受限面不再经 selected/important 回身份，数字保留', async () => {
    // 军师补测 normal/now-deleted 与 important-deleted 的固化：快照一致可见的已入选
    // 任务（普通任务进 selected、优先级 5 任务进 breakdown.important），实时删除后
    // 受限响应面（简报/详情/执行记录）不再带出标题和原始 ID；占时数字保留；网页保留。
    const scenario = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await scenario.webSave();
    const { state, scope, accountKv, a } = scenario;
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    await scope(async () => {
      const saved = await accountKv.get<{ briefing?: Record<string, unknown> & {
        selected?: Array<Record<string, unknown>>; inputs?: Array<Record<string, unknown>>;
        breakdown?: Record<string, unknown> & { taskReservations?: Array<Record<string, unknown>>; important?: Array<Record<string, unknown>> } } }>(DAILY_PLAN_KEY);
      const briefing = saved?.briefing;
      if (!briefing) throw new Error('missing saved briefing');
      for (const row of briefing.breakdown?.taskReservations ?? []) if (row.id === 'evening-a') row.hidden = false;
      const input = (briefing.inputs ?? []).find(item => item.id === 'evening-a');
      if (input) input.tags = [];
      briefing.selected = [...(briefing.selected ?? []),
        { id: 'evening-a', projectId: 'p1', title: '测试晚间 A', minutes: 15, reasons: [], durationBasis: '(15m)' }];
      briefing.breakdown = { ...briefing.breakdown,
        important: [...(briefing.breakdown?.important ?? []),
          { id: 'evening-a', projectId: 'p1', title: '测试晚间 A', minutes: 15, additionalMinutes: 0, durationBasis: '(15m)' }] };
      await accountKv.set(DAILY_PLAN_KEY, saved);
    });
    state.tasksByProject.p1 = state.tasksByProject.p1.filter(item => item.id !== 'evening-a');
    vi.stubEnv('VERCEL', '');
    try {
      for (const resource of ['briefing', 'plan-details', 'execution']) {
        const res = await callAgent('query', { module: 'orche', resource, date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
        expect(res.status, resource).toBe(200);
        const text = JSON.stringify(res.body);
        expect(text, `${resource} selected/important 旧标题`).not.toContain('测试晚间 A');
        expect(text, `${resource} 原始 ID`).not.toContain('evening-a');
      }
      // 占时数字保留（身份去除不损失计时口径）。
      const res = await callAgent('query', { module: 'orche', resource: 'briefing', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(JSON.stringify(res.body)).toContain('"taskOccupiedMinutes":30');
      // 本人网页仍完整保留原展示（含注入的 selected/important 行）。
      const planDetails = await call(scenario.ticktick, request('GET', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'plan-details' }));
      expect(planDetails.status).toBe(200);
      expect(JSON.stringify(planDetails.body)).toContain('测试晚间 A');
    } finally { vi.stubEnv('VERCEL', '1'); }
  });

  it('C.1 缺口 2：同步执行中规则加 hidden 时回执按执行后确认状态去身份', async () => {
    // 军师补测 moved-later 的固化：快照一致可见（行 hidden=false、inputs 干净）、
    // 实时 A 解隐藏后触发日历故障跳过 daily-plan 的同步——可见性规则在执行中重新给
    // A 加 hidden，回执不得再采用执行前读取的可见状态；执行后查 today 均已隐藏。
    const scenario = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await scenario.webSave();
    const { state, scope, accountKv, a } = scenario;
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    await scope(async () => {
      const saved = await accountKv.get<{ briefing?: {
        breakdown?: { taskReservations?: Array<Record<string, unknown>> }; inputs?: Array<Record<string, unknown>> } }>(DAILY_PLAN_KEY);
      const briefing = saved?.briefing;
      if (!briefing) throw new Error('missing saved briefing');
      for (const row of briefing.breakdown?.taskReservations ?? []) if (row.id === 'evening-a') row.hidden = false;
      const input = (briefing.inputs ?? []).find(item => item.id === 'evening-a');
      if (input) input.tags = [];
      await accountKv.set(DAILY_PLAN_KEY, saved);
    });
    for (const item of state.tasksByProject.p1) {
      if (item.id === 'evening-a') unhideTags(item);
    }
    // 日历故障：合成 Outlook 连接读取失败（fetch 桩对日历请求一律 401）→ 本轮跳过
    // daily-plan（恢复旧简报），可见性规则仍执行并重新给 A 加 hidden。
    vi.stubEnv('VERCEL', '');
    try {
      const sync = await call(scenario.ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }));
      expect(sync.status).toBe(200);
      const details = (sync.body as { details?: { breakdown?: { taskOccupiedMinutes?: number } } }).details;
      expect(details).toBeTruthy();
      const text = JSON.stringify(sync.body);
      // 规则执行中已给 A 加 hidden → 执行后确认状态：A 的预留行身份不回，占时数字保留。
      expect(text).not.toContain('测试晚间 A');
      expect(text).not.toContain('evening-a');
      expect(details?.breakdown?.taskOccupiedMinutes).toBe(30);
      // 复现点确认：日历故障→daily-plan 跳过→旧简报被恢复——保存快照中 A 行仍是
      // hidden=false、inputs 未标隐藏；回执仍去除 A 身份只能来自执行后确认状态
      // （执行前 A 可见，按执行前读取核对的旧实现在这里会漏出身份）。
      const savedAfter = await scope(() => accountKv.get<{ briefing?: {
        breakdown?: { taskReservations?: Array<Record<string, unknown>> } } }>(DAILY_PLAN_KEY));
      expect(savedAfter?.briefing?.breakdown?.taskReservations?.find(item => item.id === 'evening-a')?.hidden).toBe(false);
      // 执行后查 today：A 已被规则重新隐藏，不再出现。
      const today = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(today.status).toBe(200);
      expect(JSON.stringify(today.body)).not.toContain('测试晚间 A');
    } finally {
      vi.stubEnv('VERCEL', '1');
    }
  });

  // 军师 bde064c 补测固化：18 个快照缺证据响应（2 清单位置 × 3 快照变体 × 3 受限面）
  // ＋2 个回读失败回执。清单行身份须快照正面证据（inputs 条目存在且未标隐藏）并核对
  // 同任务预留行冲突；回执排除写入后未核实的任务，且不重放写入。
  type ManifestVariant = 'legacy' | 'partial' | 'conflict';

  async function setupManifestScenario(placement: 'selected' | 'important', variant: ManifestVariant) {
    const scenario = await setupSameDayScenario();
    // 军师补测口径：20:05 网页保存——A（20:00–20:15）已开始，可见性规则不再隐藏它，
    // 同步/重排回执的去身份只能来自快照证据门禁（而非实时不可见碰巧命中）。
    vi.setSystemTime(new Date('2027-01-04T12:05:00Z'));
    await scenario.webSave();
    const { state, scope, accountKv, a } = scenario;
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    const snapshot = await scope(async () => {
      const saved = await accountKv.get<{ briefing?: Record<string, unknown> & {
        selected?: Array<Record<string, unknown>>; inputs?: Array<Record<string, unknown>>;
        breakdown?: Record<string, unknown> & { taskReservations?: Array<Record<string, unknown>>; important?: Array<Record<string, unknown>> } } }>(DAILY_PLAN_KEY);
      const briefing = saved?.briefing;
      if (!briefing) throw new Error('missing saved briefing');
      if (placement === 'selected') {
        briefing.selected = [...(briefing.selected ?? []).filter(item => item.id !== 'evening-a'),
          { id: 'evening-a', projectId: 'p1', title: '测试晚间 A', minutes: 15, reasons: [], durationBasis: '(15m)' }];
      } else {
        briefing.selected = (briefing.selected ?? []).filter(item => item.id !== 'evening-a');
        briefing.breakdown = { ...briefing.breakdown,
          important: [...(briefing.breakdown?.important ?? []).filter(item => item.id !== 'evening-a'),
            { id: 'evening-a', projectId: 'p1', title: '测试晚间 A', minutes: 15, additionalMinutes: 0, durationBasis: '(15m)' }] };
      }
      // 快照变体（军师 targetMethod）：legacy 去掉 inputs 与预留行标记；partial 仅移除
      // A 输入与预留行标记；conflict 去掉 inputs 并将同键预留行标隐藏。
      if (variant === 'partial') briefing.inputs = (briefing.inputs ?? []).filter(item => item.id !== 'evening-a');
      else delete briefing.inputs;
      for (const row of briefing.breakdown?.taskReservations ?? []) {
        if (row.id !== 'evening-a') continue;
        if (variant === 'conflict') row.hidden = true;
        else delete row.hidden;
      }
      await accountKv.set(DAILY_PLAN_KEY, saved);
      return saved;
    });
    // 实时：改名解隐藏（军师口径——today 只见新名；受限面不得回旧名及 ID）。
    for (const item of state.tasksByProject.p1) {
      if (item.id !== 'evening-a') continue;
      item.title = '改名A';
      unhideTags(item);
    }
    return { scenario, a, snapshot };
  }

  it.each([
    ['selected', 'legacy'], ['selected', 'partial'], ['selected', 'conflict'],
    ['important', 'legacy'], ['important', 'partial'], ['important', 'conflict'],
  ] as Array<['selected' | 'important', ManifestVariant]>)('C.1 补测固化：%s 清单行缺快照证据——当日简报/同步/重排不回旧身份', async (placement, variant) => {
    const { scenario, a, snapshot } = await setupManifestScenario(placement, variant);
    const savedMinutes = (snapshot.briefing?.breakdown as { taskOccupiedMinutes?: number } | undefined)?.taskOccupiedMinutes;
    vi.stubEnv('VERCEL', '');
    try {
      // 当日简报：旧标题/原始 ID 零（清单位置），实时新名保留，数字保留。
      const briefing = await callAgent('query', { module: 'orche', resource: 'briefing', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(briefing.status).toBe(200);
      const briefingText = JSON.stringify(briefing.body);
      expect(briefingText, 'briefing 旧标题').not.toContain('测试晚间 A');
      expect(briefingText, 'briefing 原始 ID').not.toContain('evening-a');
      expect(briefingText, 'briefing 实时新名').toContain('改名A');
      // 同步（合成日历故障→daily-plan 跳过→旧简报恢复）：回执同样去身份、数字保留。
      const sync = await call(scenario.ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }));
      expect(sync.status).toBe(200);
      const syncText = JSON.stringify(sync.body);
      expect(syncText, 'sync 旧标题').not.toContain('测试晚间 A');
      expect(syncText, 'sync 原始 ID').not.toContain('evening-a');
      const syncDetails = (sync.body as { details?: { breakdown?: { taskOccupiedMinutes?: number } } }).details;
      expect(syncDetails?.breakdown?.taskOccupiedMinutes).toBe(savedMinutes);
      // 区分点确认：执行后 A 仍可见（进行中的任务未被规则重新隐藏）——回执去身份来自
      // 快照证据门禁，而非实时不可见碰巧命中。
      const liveA = scenario.state.tasksByProject.p1.find(item => item.id === 'evening-a');
      expect(liveTags(liveA ?? {}).includes('hidden'), 'A 被规则重隐则本例失去区分度').toBe(false);
      // 重排（当日专项同步已完成预设→replanRemainingToday）：回执同样去身份。
      const { createHash } = await import('node:crypto');
      await scenario.scope(async () => {
        const { kv: accountKv } = await import('./_accountKv.js');
        await accountKv.set('ticktick:daily-special-success:v1', {
          date: TODAY, connectionId: createHash('sha256').update('token-o').digest('hex'),
        });
      });
      const replan = await call(scenario.ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'replan-today' }));
      expect([200, 202]).toContain(replan.status);
      if (replan.status === 200) {
        const replanText = JSON.stringify(replan.body);
        expect(replanText, 'replan 旧标题').not.toContain('测试晚间 A');
        expect(replanText, 'replan 原始 ID').not.toContain('evening-a');
      }
    } finally { vi.stubEnv('VERCEL', '1'); }
  });

  it.each(['sync', 'replan'])('C.1 补测固化：%s 写入成功回读失败——回执排除未核实任务、不重放写入', async (action) => {
    const scenario = await setupSameDayScenario();
    vi.setSystemTime(new Date('2027-01-04T03:55:00Z'));
    await scenario.webSave();
    const { state, scope, accountKv, a } = scenario;
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    // 快照证据完整（预留行 hidden=false、inputs 未标隐藏）——军师 readback-failed 基线。
    await scope(async () => {
      const saved = await accountKv.get<{ briefing?: {
        breakdown?: { taskReservations?: Array<Record<string, unknown>> }; inputs?: Array<Record<string, unknown>> } }>(DAILY_PLAN_KEY);
      const briefing = saved?.briefing;
      if (!briefing) throw new Error('missing saved briefing');
      for (const row of briefing.breakdown?.taskReservations ?? []) if (row.id === 'evening-a') row.hidden = false;
      const input = (briefing.inputs ?? []).find(item => item.id === 'evening-a');
      if (input) input.tags = [];
      await accountKv.set(DAILY_PLAN_KEY, saved);
    });
    for (const item of state.tasksByProject.p1) if (item.id === 'evening-a') unhideTags(item);
    // 写入成功后单条回读返回 503：钩子对 A 计数（不重放写入），写入落地后把回读路径置败。
    let aWrites = 0;
    state.onTaskWrite = async (taskId: string) => {
      if (taskId !== 'evening-a') return;
      aWrites += 1;
      state.fail = { path: '/project/p1/task/evening-a', status: 503 };
    };
    if (action === 'replan') {
      const { createHash } = await import('node:crypto');
      await scope(async () => {
        const { kv: accountKvScoped } = await import('./_accountKv.js');
        await accountKvScoped.set('ticktick:daily-special-success:v1', {
          date: TODAY, connectionId: createHash('sha256').update('token-o').digest('hex'),
        });
      });
    }
    vi.stubEnv('VERCEL', '');
    try {
      const receipt = action === 'sync'
        ? await call(scenario.ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }))
        : await call(scenario.ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'replan-today' }));
      expect(receipt.status).toBe(200);
      const text = JSON.stringify(receipt.body);
      // A 写入成功但回读失败（未核实）——回执可见集合排除：预留行身份不回。
      expect(text, 'receipt 旧标题').not.toContain('测试晚间 A');
      expect(text, 'receipt 原始 ID').not.toContain('evening-a');
      // 不重放写入：本轮 A 的加隐藏写入恰好一次。
      expect(aWrites).toBe(1);
      // 数字保留；紧接着查 today：A 已隐藏（写入已落上游），不再出现。
      const details = (receipt.body as { details?: { breakdown?: { taskOccupiedMinutes?: number } } }).details;
      expect(details?.breakdown?.taskOccupiedMinutes).toBe(30);
      const today = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(today.status).toBe(200);
      expect(JSON.stringify(today.body)).not.toContain('测试晚间 A');
    } finally {
      state.fail = undefined;
      state.onTaskWrite = undefined;
      vi.stubEnv('VERCEL', '1');
    }
  });

  // 军师 7c42410 补验新阻点固化：首次写前核验失败（外部隐藏/删除/回读 503）×
  // 同步/重排——6 个持锁 200 回执不再凭列表初值回旧身份；零写入、不重放。
  type FirstVerifyFault = 'firstHidden' | 'firstDeleted' | 'first503';

  async function setupFirstVerifyScenario() {
    const scenario = await setupSameDayScenario();
    // 20:05 保存后将 A 改到预览窗口外的 21:10–21:25，保留可见状态以触发首次写前核验。
    vi.setSystemTime(new Date('2027-01-04T12:05:00Z'));
    await scenario.webSave();
    const { state, a } = scenario;
    for (const item of state.tasksByProject.p1) {
      if (item.id !== 'evening-a') continue;
      item.startDate = sh('21:10');
      item.dueDate = sh('21:25');
      unhideTags(item);
    }
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    const saved = await scenario.scope(() => scenario.accountKv.get<{ briefing?: {
      breakdown?: { taskOccupiedMinutes?: number } } }>(DAILY_PLAN_KEY));
    const savedMinutes = saved?.briefing?.breakdown?.taskOccupiedMinutes;
    expect(typeof savedMinutes).toBe('number');
    return { scenario, a, state, savedMinutes };
  }

  it.each([
    ['sync', 'firstHidden'], ['sync', 'firstDeleted'], ['sync', 'first503'],
    ['replan', 'firstHidden'], ['replan', 'firstDeleted'], ['replan', 'first503'],
  ] as Array<['sync' | 'replan', FirstVerifyFault]>)('C.1 补验固化：%s 首次写前核验 %s——回执不凭列表初值回身份、零写入不重放', async (actor, fault) => {
    const { scenario, a, state, savedMinutes } = await setupFirstVerifyScenario();
    // 注入（军师 parallelMethod）：hidden/deleted 在首次单条核验回读前外部变动上游，
    // 核验读到变动后状态；503 让该次回读直接失败、上游可见性不变。
    let gets = 0;
    let writesA = 0;
    state.onTaskWrite = async (taskId: string) => { if (taskId === 'evening-a') writesA += 1; };
    if (fault === 'first503') {
      state.fail = { path: '/project/p1/task/evening-a', status: 503 };
    } else {
      state.onTaskGet = async (taskId: string) => {
        if (taskId !== 'evening-a') return;
        gets += 1;
        if (fault === 'firstHidden') {
          const item = state.tasksByProject.p1.find(candidate => candidate.id === 'evening-a');
          if (item) item.tags = [...liveTags(item), 'hidden'];
        }
        if (fault === 'firstDeleted') {
          state.tasksByProject.p1 = state.tasksByProject.p1.filter(item => item.id !== 'evening-a');
        }
      };
    }
    if (actor === 'replan') {
      const { createHash } = await import('node:crypto');
      await scenario.scope(async () => {
        const { kv: accountKv } = await import('./_accountKv.js');
        await accountKv.set('ticktick:daily-special-success:v1', {
          date: TODAY, connectionId: createHash('sha256').update('token-o').digest('hex'),
        });
      });
    }
    vi.stubEnv('VERCEL', '');
    try {
      const receipt = actor === 'sync'
        ? await call(scenario.ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }))
        : await call(scenario.ticktick, request('POST', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'replan-today' }));
      expect(receipt.status).toBe(200);
      const text = JSON.stringify(receipt.body);
      // 首次核验失败的任务已列入未核实——回执可见集合排除，不再凭列表初值回身份。
      expect(text, 'receipt 旧标题').not.toContain('测试晚间 A');
      expect(text, 'receipt 原始 ID').not.toContain('evening-a');
      // 首次核验回读确实发生（hidden/deleted 组）；零写入、不重放。
      if (fault !== 'first503') expect(gets, '首次核验回读未发生').toBe(1);
      expect(writesA).toBe(0);
      // 占时数字保留（身份去除不损失计时口径）。
      const details = (receipt.body as { details?: { breakdown?: { taskOccupiedMinutes?: number } } }).details;
      expect(details?.breakdown?.taskOccupiedMinutes).toBe(savedMinutes);
      // 执行后 today：hidden/deleted 组外部变动已生效、A 不再出现；503 组上游未变、
      // A 仍可见（实时面按当前状态展示，属正常）。
      const today = await callAgent('query', { module: 'orche', resource: 'today', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(today.status).toBe(200);
      const todayText = JSON.stringify(today.body);
      if (fault === 'first503') expect(todayText).toContain('测试晚间 A');
      else expect(todayText).not.toContain('测试晚间 A');
    } finally {
      state.fail = undefined;
      state.onTaskWrite = undefined;
      state.onTaskGet = undefined;
      vi.stubEnv('VERCEL', '1');
    }
  });

  it('20 点被占时同日改时；并发双击只写一次；部分失败返回部分完成', async () => {
    const { state } = await seedOrche({ busyAtEight: true });
    const preview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinA });
    const offer = (preview.body as { data: { id: string; canCommit: boolean; changes: Array<{ id: string; before: { start: string; end: string } | null; after: { start: string; end: string } | null }> } }).data;
    expect(offer.canCommit).toBe(true);
    const busyChange = offer.changes.find(item => item.id === 'busy');
    expect(busyChange).toMatchObject({
      before: { start: '2027-01-04T20:00:00+08:00', end: '2027-01-04T20:30:00+08:00' },
      after: { start: '2027-01-04T20:30:00+08:00', end: '2027-01-04T21:00:00+08:00' },
    });
    const [left, right] = await Promise.all([
      callAgent('commit', { id: offer.id }, { wxUin: uinA }),
      callAgent('commit', { id: offer.id }, { wxUin: uinA }),
    ]);
    const states = [left, right].map(item => (item.body as { data?: { state?: string } }).data?.state);
    expect(states.filter(value => value === 'conflict')).toHaveLength(0);
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(offer.changes.length);
    expect(Date.parse(String(findTask(state, 'p1', 'busy')?.startDate))).toBe(Date.parse('2027-01-04T20:30:00+08:00'));

    // 部分失败：第二个写入失败，第一项已写，状态 partial 且可查结果
    const partialSeed = await seedOrche({ wxUin: uinC, token: 'token-p', username: 'orche-c' });
    const partialPreview = await callAgent('preview', { module: 'orche', action: 'replan', date: TODAY, timezone: 'Asia/Shanghai', change: { reserveMinutes: 30 } }, { wxUin: uinC });
    const partialOffer = (partialPreview.body as { data: { id: string; changes: Array<{ id: string }> } }).data;
    const failingId = partialOffer.changes[1].id;
    partialSeed.state.failWrite = { taskId: failingId, status: 503 };
    const partial = await callAgent('commit', { id: partialOffer.id }, { wxUin: uinC });
    expect(partial.body).toMatchObject({ data: { state: 'partial', failures: [{ id: failingId, reason: 'write_failed' }], webReadback: 'mismatch' } });
    const partialResult = await callAgent('result', { id: partialOffer.id }, { wxUin: uinC });
    expect(partialResult.body).toMatchObject({ data: { state: 'partial', failures: [{ id: failingId, reason: 'write_failed' }] } });
  });

  async function storageSnapshot() {
    const keys = await client.execute('SELECT key,kind,value,expires_at FROM storage_keys ORDER BY key');
    const hashes = await client.execute('SELECT key,field,value FROM storage_hash ORDER BY key,field');
    return JSON.stringify({ keys: keys.rows, hashes: hashes.rows });
  }

  it('Orche 规则分组、优先级、执行顺序和规则失败只读查询', async () => {
    const a = await seed(account('orche-rules'));
    await bindSite(uinA, a.cookie);
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { RULE_RUN_KEY, PLAN_RUN_KEY, readSchedulingRules } = await import('./_schedulingRules.js');
    const before = await storageSnapshot();
    await runAccountRequest(async () => {
      authorizeAccountScope(a.user.accountId);
      const config = await readSchedulingRules();
      const named = { ...config, names: { ...config.names, 'daily-plan': '普通今日事轮换' }, tags: { ...config.tags, 'daily-plan': ['验收'] } };
      await accountKv.set('ticktick:rules:v1', named);
      const run = {
        version: named.version, scope: 'full', generatedAt: '2027-01-04T04:00:00.000Z',
        order: named.order, groups: named.groups, names: named.names,
        results: [
          { id: 'visibility-location', status: 'success', matched: 2, updated: 1 },
          { id: 'rain-reminder', status: 'failed', matched: 0, updated: 0, reason: '当天降雨预报未确认' },
        ],
      };
      await accountKv.set(RULE_RUN_KEY, run);
      await accountKv.set(PLAN_RUN_KEY, run);
    });
    const afterSeed = await storageSnapshot();
    const ticktick = (await import('./ticktick-trips.js')).default;
    const webRules = await call(ticktick, request('GET', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'rules' }));
    expect(webRules.status).toBe(200);
    const response = await callAgent('query', { module: 'orche', resource: 'rules' }, { wxUin: uinA });
    expect(response.status).toBe(200);
    const data = (response.body as { data: {
      version: number; groups: Array<{ id: string; name: string; rules: string[] }>; order: string[];
      activeOrder: string[]; predecessors: Record<string, string[]>; names: Record<string, string>;
      tags: Record<string, string[]>; definitions: Array<{ id: string; title: string; category: string }>;
      lastRun: { results: Array<Record<string, unknown>> }; progress: { state: string; failed?: string[] };
    } }).data;
    expect(data.version).toBe((webRules.body as { config: { version: number } }).config.version);
    expect(data.groups.length).toBeGreaterThan(0);
    expect(data.groups).toEqual((webRules.body as { config: { groups: unknown } }).config.groups);
    expect(data.order).toEqual((webRules.body as { config: { order: unknown } }).config.order);
    expect(data.activeOrder.length).toBeGreaterThan(0);
    expect(data.predecessors['moving-date']).toContain('template-content');
    expect(data.names['daily-plan']).toBe('普通今日事轮换');
    expect(data.tags['daily-plan']).toEqual(['验收']);
    expect(data.definitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'daily-plan', title: '普通今日事轮换', category: 'date' }),
    ]));
    expect(data.lastRun).toEqual((webRules.body as { lastRun: unknown }).lastRun);
    expect(data.lastRun.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'rain-reminder', status: 'failed', reason: '当天降雨预报未确认' }),
    ]));
    expect(data.progress).toMatchObject({ state: 'partial', failed: expect.arrayContaining(['雨天关窗']) });
    expect(JSON.stringify(response.body)).not.toContain('"inputs"');
    expect(await storageSnapshot()).toBe(afterSeed);
    expect(before).not.toBe(afterSeed);
  });

  it('Orche 已保存每日简报和执行详情与网页同日结果一致且不返回 inputs', async () => {
    const { a, state } = await seedOrche({ selectedIds: ['dated-unscheduled', 'repeat'] });
    const ticktick = (await import('./ticktick-trips.js')).default;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(a.user.accountId);
      const saved = await accountKv.get<{ briefing?: Record<string, unknown> & { selected?: Array<Record<string, unknown>> } }>(DAILY_PLAN_KEY);
      if (saved?.briefing) {
        for (const item of saved.briefing.selected ?? []) if (item.id === 'repeat') item.minutes = 30;
        saved.briefing.inputs = [{ id: 'internal-input', projectId: 'p1', title: '内部 inputs 明细', status: 0 }];
        await accountKv.set(DAILY_PLAN_KEY, saved);
      }
    });
    const before = await storageSnapshot();
    const briefing = await callAgent('query', { module: 'orche', resource: 'briefing', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(briefing.status).toBe(200);
    const data = (briefing.body as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ date: TODAY, planGeneratedAt: '2027-01-04T12:00:00+08:00' });
    expect(data.briefing).toMatchObject({ date: TODAY, generatedAt: '2027-01-04T12:00:00+08:00' });
    expect(JSON.stringify(briefing.body)).not.toContain('"inputs"');
    expect(JSON.stringify(briefing.body)).not.toContain('内部 inputs 明细');
    vi.stubEnv('VERCEL', '');
    try {
      const webBriefing = await call(ticktick, request('GET', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'briefing', format: 'json' }));
      expect(webBriefing.status).toBe(200);
      const webData = webBriefing.body as Record<string, unknown>;
      expect(data.today).toEqual(webData.today);
      expect(data.summary).toEqual(webData.summary);
      expect(data.training).toEqual(webData.training);
      expect(data.warnings).toEqual(webData.warnings);
      expect(data.ready).toBe(webData.ready);
      expect(data.planGeneratedAt).toBe(webData.planGeneratedAt);

      const details = await callAgent('query', { module: 'orche', resource: 'plan-details', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(details.status).toBe(200);
      const detailData = (details.body as { data: Record<string, unknown> }).data;
      expect(detailData).toMatchObject({ date: TODAY, completeness: 'complete', missingSources: [] });
      expect(detailData.details).toMatchObject({ date: TODAY, generatedAt: '2027-01-04T12:00:00+08:00' });
      expect(JSON.stringify(details.body)).not.toContain('"inputs"');
      expect(JSON.stringify(details.body)).not.toContain('内部 inputs 明细');
      const webDetails = await call(ticktick, request('GET', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'plan-details' }));
      expect(webDetails.status).toBe(200);
      // C.1 缺口 1：受限 plan-details 不再回无法确认的身份行（无实时读取→selected 去除），
      // 其余字段与数字仍与本人网页一致。
      expect(detailData.details).toEqual({ ...(webDetails.body as { details: Record<string, unknown> }).details, selected: [] });
      expect(detailData.progress).toEqual((webDetails.body as { progress: unknown }).progress);
    } finally { vi.stubEnv('VERCEL', '1'); }
    expect(state.writes).toHaveLength(0);
    expect(await storageSnapshot()).toBe(before);
  });

  it('Orche 缺简报和缺执行详情返回 partial 与缺失来源，零写入零重排', async () => {
    const { state } = await seedOrche({ planMissing: true });
    const before = await storageSnapshot();
    const briefing = await callAgent('query', { module: 'orche', resource: 'briefing', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(briefing.status).toBe(200);
    expect(briefing.body).toMatchObject({ data: {
      date: TODAY, completeness: 'partial', briefing: null, ready: false,
      missingSources: expect.arrayContaining(['briefing']),
      warnings: expect.arrayContaining(['今日事尚未完成今天的排期，请先刷新简报']),
    } });
    const details = await callAgent('query', { module: 'orche', resource: 'plan-details', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(details.status).toBe(200);
    expect(details.body).toMatchObject({ data: {
      date: TODAY, completeness: 'partial', missingSources: expect.arrayContaining(['orche']), details: null,
    } });
    expect(state.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
    expect(await storageSnapshot()).toBe(before);
  });

  it('Orche 规则、简报和执行详情保持已有模块权限边界', async () => {
    const a = await seed(account('orche-noauth'));
    const { kv: rawKv } = await import('./_storage.js');
    const { wxBindKey } = await import('./_bonfitBind.js');
    const legacySubject = `mt:${APP_LEGACY}:${uinC}`;
    await rawKv.set(wxBindKey(legacySubject), {
      bindingId: 'legacy-orche-binding', bonAccountId: a.user.accountId, status: 'active',
      boundAt: '2026-12-20T00:00:00.000Z', revokedAt: null,
    });
    for (const [resource, extra] of [
      ['rules', {}],
      ['briefing', { date: TODAY, timezone: 'Asia/Shanghai' }],
      ['plan-details', { date: TODAY, timezone: 'Asia/Shanghai' }],
    ] as const) {
      const response = await callAgent('query', { module: 'orche', resource, ...extra }, { wxUin: uinC, appuin: APP_LEGACY });
      expect(response.status).toBe(403);
      expect((response.body as { error: { code: string } }).error.code).toBe('ACCESS');
    }
  });

  it('Orche 8.4 当天简报跟随当前可见待办，保留保存汇总和详情，读取失败不回落旧清单', async () => {
    const { a, state } = await seedOrche({ planMissing: true });
    state.inbox.tasks = [task('unscheduled', 'inbox', '测试未排期待办', {
      priority: 1, isAllDay: true, dueDate: `${TODAY}T00:00:00+0800`,
    })];
    state.tasksByProject.p1 = [
      task('repeat', 'p1', '测试重复待办', {
        priority: 1, repeatFlag: 'RRULE:FREQ=DAILY', isAllDay: false,
        startDate: sh('19:30').replace('+08:00', '+0800'), dueDate: sh('20:00').replace('+08:00', '+0800'), tags: ['hidden'],
      }),
      task('dated-unscheduled', 'p1', '测试有日期但没排进去', {
        priority: 1, isAllDay: true, dueDate: `${TODAY}T00:00:00+0800`,
      }),
      task('done', 'p1', '测试已完成待办', {
        status: 2, completedTime: `${TODAY}T02:00:00.000+0000`, dueDate: `${TODAY}T00:00:00+0800`,
      }),
      task('root', 'p1', '出门todo模版', { isAllDay: true, dueDate: '2027-01-10T00:00:00+0800' }),
    ];
    const ticktick = (await import('./ticktick-trips.js')).default;
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    const { dailyPlanHistoryKey } = await import('./_ticktickPlanDetails.js');
    const { TICKTICK_CONNECTION_KEY } = await import('./_ticktickTrips.js');
    const { createHash } = await import('node:crypto');
    const { writeFileSync } = await import('node:fs');
    const scope = <T>(fn: () => Promise<T>) => runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return fn();
    });
    const savedPlan = {
      date: TODAY, generatedAt: `${TODAY}T12:00:00+08:00`, saveSeq: 1,
      selected: [
        { id: 'dated-unscheduled', projectId: 'p1', title: '测试有日期但没排进去', minutes: 15, priority: 1, reasons: ['尚无匹配的完成记录，优先补齐轮换'], start: `${TODAY}T14:00:00+08:00`, end: `${TODAY}T14:15:00+08:00` },
        { id: 'unscheduled', projectId: 'inbox', title: '测试未排期待办', minutes: 15, priority: 1, reasons: ['尚无匹配的完成记录，优先补齐轮换'], start: `${TODAY}T14:15:00+08:00`, end: `${TODAY}T14:30:00+08:00` },
      ],
      inputs: [{ id: 'internal-input', projectId: 'p1', title: '内部 inputs 明细', status: 0 }],
      breakdown: { remainingWindows: [{ start: `${TODAY}T14:00:00+08:00`, end: `${TODAY}T14:30:00+08:00` }], windowMinutes: 180, occupiedMinutes: 0, freeMinutes: 180, important: [], fixedAdditionalMinutes: 0, afterReservationsMinutes: 180, bufferMinutes: 0, allocationRatio: 1, afterBufferMinutes: 180, dailyLimitMinutes: 180, completedTodayMinutes: 0, dailyLimitReductionMinutes: 0, newTaskCapacityMinutes: 180, cycleTargetMinutes: 30, unallocatedMinutes: 150 },
    };
    const savedSummary = { date: TODAY, todayCount: 2, plannedMinutes: 30, availableMinutes: 180, importantCount: 0, deferredCount: 0, cycleRiskCount: 0, oversizedCount: 0 };
    await scope(async () => {
      const connection = await accountKv.get<{ encryptedToken: { data: string } }>(TICKTICK_CONNECTION_KEY);
      const connectionId = createHash('sha256').update('token-o').digest('hex');
      const trainingConnectionId = createHash('sha256').update(connection!.encryptedToken.data).digest('hex');
      await accountKv.set(DAILY_PLAN_KEY, { connectionId, history: [], deadlines: {}, summary: savedSummary, briefing: savedPlan });
      await accountKv.set('bonlife:training-source:v1', {
        tasks: [], completions: [], hairWash: null, requestedAt: Date.now(),
        syncedAt: new Date().toISOString(), connectionId: trainingConnectionId,
      });
      await accountKv.set(dailyPlanHistoryKey('2027-01-03'), {
        connectionId,
        briefing: {
          date: '2027-01-03', generatedAt: '2027-01-03T12:00:00+08:00', saveSeq: 2,
          selected: [{ id: 'hist', projectId: 'p1', title: '历史排期任务', minutes: 20, priority: 1, reasons: ['历史原因'] }],
        },
      });
    });
    const planSpy = vi.spyOn(await import('./_ticktickDailyPlan.js'), 'planTickTickDay');
    const replanSpy = vi.spyOn(await import('./_ruleReplan.js'), 'runRuleReplan');
    const remainingSpy = vi.spyOn(await import('./_ticktickReplan.js'), 'replanRemainingToday');
    const dispatchSpy = vi.spyOn(await import('./_cloudScheduler.js'), 'dispatchFullReplan');
    const statusSpy = vi.spyOn(await import('./_cloudScheduler.js'), 'readCloudSchedulerStatus');
    const snapshot = async () => JSON.stringify({
      keys: (await client.execute('SELECT key,kind,value,expires_at FROM storage_keys ORDER BY key')).rows,
      hashes: (await client.execute('SELECT key,field,value FROM storage_hash ORDER BY key,field')).rows,
    });
    const apiBriefing = () => callAgent('query', { module: 'orche', resource: 'briefing', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    const webBriefing = async () => {
      vi.stubEnv('VERCEL', '');
      try {
        return await call(ticktick, request('GET', undefined, { cookie: a.cookie, 'x-forwarded-proto': 'https' }, { action: 'briefing', format: 'json' }));
      } finally { vi.stubEnv('VERCEL', '1'); }
    };
    const dataOf = (response: { body: unknown }) => (response.body as { data: Record<string, unknown> }).data;
    const before = await snapshot();
    const evidence: Record<string, unknown> = { ok: false, groups: [], counts: {} };
    try {
      // 1. Baseline: saved plan matches current visible tasks.
      const web1 = await webBriefing();
      const api1 = await apiBriefing();
      expect(web1.status).toBe(200);
      expect(api1.status).toBe(200);
      const apiData1 = dataOf(api1);
      expect(apiData1).toMatchObject({
        date: TODAY, completeness: 'complete', missingSources: [], ready: true, warnings: [], todaySource: 'current',
        planGeneratedAt: `${TODAY}T12:00:00+08:00`, summary: savedSummary,
        briefing: expect.objectContaining({ generatedAt: `${TODAY}T12:00:00+08:00`, saveSeq: 1 }),
      });
      expect(apiData1.today).toEqual((web1.body as Record<string, unknown>).today);
      expect(apiData1.today).toEqual([
        { title: '测试有日期但没排进去', minutes: 15, priority: 1, reasons: ['尚无匹配的完成记录，优先补齐轮换'] },
        { title: '测试未排期待办', minutes: 15, priority: 1, reasons: ['尚无匹配的完成记录，优先补齐轮换'] },
      ]);
      expect(JSON.stringify(api1.body)).not.toContain('"inputs"');
      evidence.groups.push({ name: 'baseline', api: apiData1, webpage: web1.body });

      // 2. Rename one current task, no refresh.
      const renamed = findTask(state, 'p1', 'dated-unscheduled')!;
      renamed.title = '改标题后 45分钟';
      renamed.content = '(45m)';
      const web2 = await webBriefing();
      const api2 = await apiBriefing();
      const apiData2 = dataOf(api2);
      expect(web2.status).toBe(200);
      expect(api2.status).toBe(200);
      expect(apiData2.today).toEqual((web2.body as Record<string, unknown>).today);
      expect(apiData2.today).toEqual([
        { title: '改标题后 45分钟', minutes: 45, priority: 1, reasons: ['TickTick 当前安排在今天；暂无匹配的自动挑选记录'] },
        { title: '测试未排期待办', minutes: 15, priority: 1, reasons: ['尚无匹配的完成记录，优先补齐轮换'] },
      ]);
      expect(apiData2.summary).toEqual(savedSummary);
      expect(apiData2.planGeneratedAt).toBe(`${TODAY}T12:00:00+08:00`);
      // C.1 补测缺口（军师 bde064c）：清单行自身无可见标记，inputs 只有无关条目
      // （internal-input）——缺证据不得当作「未隐藏」：改名后不回旧身份；实时新名
      // 随 today（上方断言），汇总数字保留（summary 断言上方）。
      expect(apiData2.briefing).toMatchObject({ saveSeq: 1, selected: [] });
      evidence.groups.push({ name: 'rename', api: apiData2, webpage: web2.body });

      // 3. Hide the changed current task, no refresh.
      renamed.tags = ['hidden'];
      const web3 = await webBriefing();
      const api3 = await apiBriefing();
      const apiData3 = dataOf(api3);
      expect(web3.status).toBe(200);
      expect(api3.status).toBe(200);
      expect(apiData3.today).toEqual((web3.body as Record<string, unknown>).today);
      expect(apiData3.today).toEqual([
        { title: '测试未排期待办', minutes: 15, priority: 1, reasons: ['尚无匹配的完成记录，优先补齐轮换'] },
      ]);
      expect(apiData3.summary).toEqual(savedSummary);
      evidence.groups.push({ name: 'hide', api: apiData3, webpage: web3.body });

      // 4. Restore repeat visibility, no refresh; hidden dated task stays hidden.
      const repeat = findTask(state, 'p1', 'repeat')!;
      repeat.tags = [];
      const web4 = await webBriefing();
      const api4 = await apiBriefing();
      const apiData4 = dataOf(api4);
      expect(web4.status).toBe(200);
      expect(api4.status).toBe(200);
      expect(apiData4.today).toEqual((web4.body as Record<string, unknown>).today);
      expect(apiData4.today).toEqual([
        { title: '测试未排期待办', minutes: 15, priority: 1, reasons: ['尚无匹配的完成记录，优先补齐轮换'] },
        { title: '测试重复待办', minutes: 30, priority: 1, reasons: ['按 TickTick 中的原定时间执行'] },
      ]);
      expect(apiData4.summary).toEqual(savedSummary);
      expect(apiData4.planGeneratedAt).toBe(`${TODAY}T12:00:00+08:00`);
      evidence.groups.push({ name: 'restore-repeat', api: apiData4, webpage: web4.body });

      // 5. TickTick read failure: no old list/empty list as current result.
      state.fail = { path: '/project/p1/data', status: 503 };
      const webFail = await webBriefing();
      const apiFail = await apiBriefing();
      const apiFailData = dataOf(apiFail);
      expect(webFail.status).toBeGreaterThanOrEqual(500);
      expect(apiFail.status).toBe(200);
      expect(apiFailData).toMatchObject({
        date: TODAY, completeness: 'partial', today: null, todaySource: 'unavailable',
        planGeneratedAt: `${TODAY}T12:00:00+08:00`, summary: savedSummary,
      });
      expect(apiFailData.missingSources).toEqual(expect.arrayContaining(['ticktick']));
      expect(apiFailData.warnings).toEqual(expect.arrayContaining(['待办没查全，请稍后重试']));
      // C.1：实时读取失败＝当前状态无法核实→简报身份行去除（selected 清空）；
      // 保存序号、汇总和明细数字保留；today 仍不回落旧清单（上方断言）。
      expect(apiFailData.briefing).toMatchObject({ saveSeq: 1, selected: [] });
      evidence.groups.push({ name: 'read-failure', api: apiFailData, webpage: { status: webFail.status, body: webFail.body } });

      // 6. Recovery: current visible list returns, saved summary/details unchanged.
      delete state.fail;
      const webRecover = await webBriefing();
      const apiRecover = await apiBriefing();
      const apiRecoverData = dataOf(apiRecover);
      expect(webRecover.status).toBe(200);
      expect(apiRecover.status).toBe(200);
      expect(apiRecoverData.today).toEqual((webRecover.body as Record<string, unknown>).today);
      expect(apiRecoverData).toMatchObject({ completeness: 'complete', missingSources: [], ready: true, todaySource: 'current' });
      expect(apiRecoverData.today).toEqual(apiData4.today);
      evidence.groups.push({ name: 'recovery', api: apiRecoverData, webpage: webRecover.body });

      // Historical date keeps saved briefing list; saved execution details keep the original snapshot.
      const apiHistory = await callAgent('query', { module: 'orche', resource: 'briefing', date: '2027-01-03', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(apiHistory.status).toBe(200);
      const historyData = dataOf(apiHistory);
      expect(historyData).toMatchObject({
        date: '2027-01-03', todaySource: 'saved', planGeneratedAt: '2027-01-03T12:00:00+08:00',
        briefing: expect.objectContaining({ saveSeq: 2 }),
      });
      // C.1 缺口 1：历史回查无实时读取→身份无法确认→today 不再从旧快照生成身份
      // （清空）；保存序号等数字保留（上方 saveSeq 断言），明细数字随投影保留。
      expect(historyData.today).toEqual([]);
      const apiDetails = await callAgent('query', { module: 'orche', resource: 'plan-details', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
      expect(apiDetails.status).toBe(200);
      // C.1 缺口 1：受限 plan-details/execution 无实时读取→selected/important/预留行
      // 身份一律去除；生成时间、保存序号与明细数字保留。
      expect(dataOf(apiDetails).details).toMatchObject({
        generatedAt: `${TODAY}T12:00:00+08:00`, saveSeq: 1, selected: [],
      });
      expect(JSON.stringify(apiDetails.body)).not.toContain('"inputs"');
      evidence.groups.push({ name: 'historical-and-details', briefing: historyData, planDetails: dataOf(apiDetails) });

      const calls = {
        schedule: planSpy.mock.calls.length,
        ruleReplan: replanSpy.mock.calls.length,
        hourlyReplan: remainingSpy.mock.calls.length,
        dispatch: dispatchSpy.mock.calls.length,
        schedulerStatus: statusSpy.mock.calls.length,
      };
      expect(calls).toEqual({ schedule: 0, ruleReplan: 0, hourlyReplan: 0, dispatch: 0, schedulerStatus: 0 });
      expect(state.writes).toHaveLength(0);
      expect(await snapshot()).toBe(before);
      const stored = await scope(() => accountKv.get<{ briefing?: { generatedAt: string; saveSeq?: number; selected?: Array<Record<string, unknown>> } }>(DAILY_PLAN_KEY));
      expect(stored?.briefing).toMatchObject({ generatedAt: `${TODAY}T12:00:00+08:00`, saveSeq: 1 });
      evidence.calls = calls;
      evidence.saved = { generatedAt: stored?.briefing?.generatedAt, saveSeq: stored?.briefing?.saveSeq, selected: stored?.briefing?.selected };
      evidence.storageUnchanged = true;
      evidence.ok = true;
      if (process.env.ORCH84_TODAY_EVIDENCE_FILE) writeFileSync(process.env.ORCH84_TODAY_EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    } catch (error) {
      evidence.error = error instanceof Error ? error.message : String(error);
      if (process.env.ORCH84_TODAY_EVIDENCE_FILE) writeFileSync(process.env.ORCH84_TODAY_EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
      throw error;
    }
  });

});

describe('BonLife 日历只读', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-31T04:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function storageSnapshot() {
    const keys = await client.execute('SELECT key,kind,value,expires_at FROM storage_keys ORDER BY key');
    const hashes = await client.execute('SELECT key,field,value FROM storage_hash ORDER BY key,field');
    return JSON.stringify({ keys: keys.rows, hashes: hashes.rows });
  }

  async function seedCalendar(accountId: string) {
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const shanghai = { name: '上海', latitude: 31.2304, longitude: 121.4737, timezone: 'Asia/Shanghai' };
    const suzhou = { name: '苏州', latitude: 31.2989, longitude: 120.5853, timezone: 'Asia/Shanghai' };
    const fetchedAt = new Date().toISOString();
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await accountKv.set('calendar-tags', {
        tagMap: { '2027-01-04': 'home', '2027-01-31': 'travel' },
        outlookTravelTitles: { '2027-01-31': '上海&苏州' },
        dayOverrides: {},
      });
      await accountKv.set('app-config', { config: { homeCity: shanghai } });
      await accountKv.set('trip-tags', {});
      await accountKv.set('outlook:calendar-connection:v1', { id: 'outlook-cal-1', encrypted: 'synthetic' });
      await accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-cal-1', syncedAt: fetchedAt });
      await accountKv.set('outlook:calendar-snapshots:v1', {
        connectionId: 'outlook-cal-1', requestedAt: Date.now(), policy: 'balanced',
        snapshots: [{
          startDate: '2026-12-21', endDate: '2027-02-05', tags: {},
          events: [{
            uid: 'evt-month-end', calendar: 'calendar', title: '月末会议',
            startDate: '2027-01-31T09:00:00+08:00', endDate: '2027-01-31T10:00:00+08:00',
            allDay: false,
          }],
        }],
      });
      await accountKv.hset('bonclothes:contexts:v1', {
        '2027-01-31': {
          date: '2027-01-31', timezone: 'Asia/Shanghai', revision: 'rev-1', location: null,
          scene: '长时间室外', active: true, manualWeather: null,
        },
      });
      await accountKv.set('weather:destination:v2:上海', { city: { ...shanghai, source: 'calendar' } });
      await accountKv.set('weather:destination:v2:苏州', { city: { ...suzhou, source: 'calendar' } });
      await accountKv.set('weather:daily:v1:31.23:121.474:Asia/Shanghai:2027-01-31', {
        fetchedAt, stale: false,
        days: {
          '2027-01-31': {
            date: '2027-01-31', timezone: 'Asia/Shanghai', latitude: 31.2304, longitude: 121.4737,
            fetchedAt, temperature: 12, apparent: 11, apparentMin: 3, min: 5, max: 12,
            precipitation: 0, wind: 5, code: 0,
          },
        },
      });
    });
    return { fetchedAt };
  }

  it('新授权确认页、绑定列表和实际权限包含 BonCal 只读；旧绑定不自动扩权；撤销后拒读', async () => {
    const a = await seed(account('cal-a'));
    const { kv: rawKv } = await import('./_storage.js');
    const { accountBindKey, wxBindKey } = await import('./_bonfitBind.js');
    const legacySubject = `mt:${APP_LEGACY}:${uinC}`;
    const legacyBindingId = 'legacy-cal-binding-1';
    await rawKv.set(wxBindKey(legacySubject), {
      bindingId: legacyBindingId, bonAccountId: a.user.accountId, status: 'active',
      boundAt: '2026-12-20T00:00:00.000Z', revokedAt: null,
    });
    await rawKv.hset(accountBindKey(a.user.accountId), { [legacySubject]: legacyBindingId });

    const oldStatus = await callAgent('status', {}, { wxUin: uinC, appuin: APP_LEGACY });
    expect(oldStatus.status).toBe(200);
    expect(oldStatus.body).toMatchObject({ data: { connected: true, permissions: { fit: { read: true, write: false } } } });
    expect((oldStatus.body as { data: { permissions: Record<string, unknown> } }).data.permissions.cal).toBeUndefined();
    const oldCalendar = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinC, appuin: APP_LEGACY });
    expect(oldCalendar.status).toBe(403);
    expect((oldCalendar.body as { error: { code: string } }).error.code).toBe('ACCESS');

    const code = await issueSite(a.cookie);
    const preview = await callAgent('bindPreview', { code }, { wxUin: uinA });
    expect(preview.status).toBe(200);
    expect((preview.body as { data: { modules: Array<{ name: string; read: boolean; write: boolean }> } }).data.modules)
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'BonCal', read: true, write: false })]));
    const previewId = (preview.body as { data: { id: string } }).data.id;
    const confirm = await callAgent('bindConfirm', { id: previewId }, { wxUin: uinA });
    expect(confirm.status).toBe(200);

    const bindRoute = (await import('./_bonfitBindRoute.js')).default;
    const listed = await call(bindRoute, request('GET', undefined, { cookie: a.cookie }));
    const rows = (listed.body as { bindings: Array<Record<string, unknown>> }).bindings;
    expect(rows).toHaveLength(2);
    const newRow = rows.find(row => row.bindingId !== legacyBindingId)!;
    const oldRow = rows.find(row => row.bindingId === legacyBindingId)!;
    expect(newRow).toMatchObject({ status: 'active', tool: 'bonlife', accountLabel: 'c***a', writeModules: expect.arrayContaining(['done', 'orche', 'fit', 'well', 'bills', 'clothes', 'log']) });
    expect(newRow.modules).toEqual(expect.arrayContaining(['cal', 'fit', 'done', 'orche']));
    expect(Object.keys(oldRow).sort()).toEqual(['bindingId', 'boundAt', 'status']);

    const newStatus = await callAgent('status', {}, { wxUin: uinA });
    expect(newStatus.body).toMatchObject({ data: { connected: true, permissions: { cal: { read: true, write: false } } } });
    const newCalendar = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(newCalendar.status).toBe(200);

    const binding = await rawKv.get<{ bindingId: string }>(wxBindKey(`mt:${APP_NEW}:${uinA}`));
    const revoked = await call(bindRoute, request('POST', { action: 'revoke', bindingId: binding!.bindingId }, { cookie: a.cookie }));
    expect(revoked.status).toBe(200);
    const afterRevoke = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(afterRevoke.status).toBe(403);
    expect((afterRevoke.body as { error: { code: string } }).error.code).toBe('UNBOUND');
    const oldAfter = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinC, appuin: APP_LEGACY });
    expect(oldAfter.status).toBe(403);
    expect((oldAfter.body as { error: { code: string } }).error.code).toBe('ACCESS');
  });

  it('五模块权限回包样例：旧绑定不扩权、新授权可写五模块、撤权后拒写', async () => {
    const a = await seed(account('five-perm-sample'));
    const { kv: rawKv } = await import('./_storage.js');
    const { wxBindKey, SITE_MODULES } = await import('./_bonfitBind.js');
    // 旧绑定：模拟改动前的全站绑定，writeModules 冻结为 done/orche（不含五模块）。
    await rawKv.set(wxBindKey(`mt:${APP_NEW}:${uinB}`), {
      bindingId: 'old-five-sample-1', bonAccountId: a.user.accountId, status: 'active',
      boundAt: '2026-12-01T00:00:00.000Z', revokedAt: null, tool: 'bonlife',
      modules: [...SITE_MODULES], writeModules: ['done', 'orche'], authVersion: 1, accountLabel: '合成账号',
    });
    const oldStatus = await callAgent('status', {}, { wxUin: uinB });
    expect(oldStatus.status).toBe(200);
    const oldPerms = (oldStatus.body as { data: { permissions: Record<string, { read: boolean; write: boolean }> } }).data.permissions;
    for (const m of ['fit', 'well', 'bills', 'clothes', 'log']) expect(oldPerms[m]).toEqual({ read: true, write: false });

    // 新授权：隔离账号走正常绑定，五模块可写。
    await bindSite(uinA, a.cookie);
    const newStatus = await callAgent('status', {}, { wxUin: uinA });
    expect(newStatus.status).toBe(200);
    const newPerms = (newStatus.body as { data: { permissions: Record<string, { read: boolean; write: boolean }> } }).data.permissions;
    for (const m of ['fit', 'well', 'bills', 'clothes', 'log']) expect(newPerms[m]).toEqual({ read: true, write: true });

    // 撤权后拒写：撤销新绑定，status 不再连接。
    const binding = await rawKv.get<{ bindingId: string }>(wxBindKey(`mt:${APP_NEW}:${uinA}`));
    const bindRoute = (await import('./_bonfitBindRoute.js')).default;
    const revoked = await call(bindRoute, request('POST', { action: 'revoke', bindingId: binding!.bindingId }, { cookie: a.cookie }));
    expect(revoked.status).toBe(200);
    const afterRevoke = await callAgent('status', {}, { wxUin: uinA });
    expect((afterRevoke.body as { data: { connected: boolean } }).data.connected).toBe(false);

    // eslint-disable-next-line no-console
    console.info('FIVE_PERM_SAMPLES ' + JSON.stringify({ oldBinding: oldStatus.body, newAuth: newStatus.body, afterRevoke: afterRevoke.body }));
  });

  it('月末月历包含月末当天城市与日程，非法范围拒绝，查询零写入', async () => {
    const a = await seed(account('cal-month'));
    await bindSite(uinA, a.cookie);
    await seedCalendar(a.user.accountId);
    const before = await storageSnapshot();
    const query = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(query.status).toBe(200);
    const data = (query.body as { data: { completeness: string; records: Array<Record<string, unknown>> } }).data;
    expect(data.completeness).toBe('complete');
    expect(data.records).toHaveLength(31);
    expect(data.records.at(-1)).toMatchObject({
      date: '2027-01-31', scene: '长时间室外', cities: ['上海', '苏州'], recorded: true,
      agenda: [expect.objectContaining({ title: '月末会议', time: '09:00' })],
    });
    const crossMonth = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-31', end: '2027-02-01', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(crossMonth.status).toBe(400);
    const extraField = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai', city: '上海' }, { wxUin: uinA });
    expect(extraField.status).toBe(400);
    expect(await storageSnapshot()).toBe(before);
  });

  it('日程订阅失败返回 partial 保留旧会议；无快照仍 partial；成功空快照才 complete', async () => {
    const a = await seed(account('cal-sub'));
    await bindSite(uinA, a.cookie);
    await seedCalendar(a.user.accountId);
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const inAccount = <T>(fn: () => Promise<T>) => runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return fn();
    });
    const query = () => callAgent('query', {
      module: 'cal', resource: 'calendar', start: '2027-01-01', end: '2027-01-31', timezone: 'Asia/Shanghai',
    }, { wxUin: uinA });
    const monthEnd = (body: unknown) => (body as { data: { records: Array<Record<string, unknown>> } }).data.records.at(-1)!;

    // 1. subscription failure with old snapshot: partial, old meeting preserved.
    await inAccount(() => accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-cal-1', error: '日历读取失败' }));
    const failedOld = await query();
    expect(failedOld.body).toMatchObject({ ok: true, data: { completeness: 'partial' } });
    expect(monthEnd(failedOld.body)).toMatchObject({
      date: '2027-01-31', cities: ['上海', '苏州'],
      agenda: [expect.objectContaining({ title: '月末会议', time: '09:00' })],
    });

    // 2. subscription failure without snapshot: still partial, location retained, agenda empty.
    await inAccount(() => accountKv.del('outlook:calendar-snapshots:v1'));
    const failedNoSnapshot = await query();
    expect(failedNoSnapshot.body).toMatchObject({ ok: true, data: { completeness: 'partial' } });
    expect(monthEnd(failedNoSnapshot.body)).toMatchObject({
      date: '2027-01-31', cities: ['上海', '苏州'], agenda: [],
    });

    // 3. successful sync with empty snapshot covering month: complete and empty agenda.
    await inAccount(async () => {
      await accountKv.set('outlook:calendar-snapshots:v1', {
        connectionId: 'outlook-cal-1', requestedAt: Date.now(), policy: 'balanced',
        snapshots: [{ startDate: '2026-12-21', endDate: '2027-02-05', tags: {}, events: [] }],
      });
      await accountKv.set('outlook:calendar-read-status:v1', { connectionId: 'outlook-cal-1', syncedAt: new Date().toISOString() });
    });
    const successEmpty = await query();
    expect(successEmpty.body).toMatchObject({ ok: true, data: { completeness: 'complete' } });
    expect(monthEnd(successEmpty.body)).toMatchObject({ date: '2027-01-31', cities: ['上海', '苏州'], agenda: [] });

    // 4. successful status but snapshot does not cover selected month: partial.
    await inAccount(() => accountKv.set('outlook:calendar-snapshots:v1', {
      connectionId: 'outlook-cal-1', requestedAt: Date.now(), policy: 'balanced',
      snapshots: [{ startDate: '2026-12-21', endDate: '2027-01-15', tags: {}, events: [] }],
    }));
    const uncovered = await query();
    expect(uncovered.body).toMatchObject({ ok: true, data: { completeness: 'partial' } });
  });

  it('选日天气缺项返回 partial 仅成功城市，保留日历城市与日程，查询零写入', async () => {
    const a = await seed(account('cal-weather'));
    await bindSite(uinA, a.cookie);
    const { fetchedAt } = await seedCalendar(a.user.accountId);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname.endsWith('open-meteo.com')) return new Response('down', { status: 503 });
      return originalFetch(input, init);
    });
    const before = await storageSnapshot();
    const weather = await callAgent('query', { module: 'cal', resource: 'weather', start: '2027-01-31', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(weather.status).toBe(200);
    const data = (weather.body as { data: { completeness: string; records: Array<Record<string, unknown>> } }).data;
    expect(data.completeness).toBe('partial');
    expect(data.records).toEqual([{
      date: '2027-01-31', city: '上海', summary: '晴 · 5–12℃', updatedAt: Date.parse(fetchedAt),
    }]);
    const calendar = await callAgent('query', { module: 'cal', resource: 'calendar', start: '2027-01-31', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(calendar.status).toBe(200);
    expect((calendar.body as { data: { records: Array<Record<string, unknown>> } }).data.records[0]).toMatchObject({
      date: '2027-01-31', cities: ['上海', '苏州'],
      agenda: [expect.objectContaining({ title: '月末会议', time: '09:00' })],
    });
    const range = await callAgent('query', { module: 'cal', resource: 'weather', start: '2027-01-30', end: '2027-01-31', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(range.status).toBe(400);
    expect(await storageSnapshot()).toBe(before);
  });
});

describe('DoneList 完成周本只读查询', () => {
  const TODAY = '2027-01-01';
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  type SeedItem = {
    id: string; taskId: string; projectId: string; title: string; completedAt: string; date: string;
    source: 'ticktick' | 'outlook'; category?: '课' | '活' | '玩' | '未分类'; tags?: string[];
    projectName?: string; durationMinutes?: number; durationBasis?: 'task' | 'default' | 'outlook';
    startedAt?: string; linkedTaskId?: string; linkedProjectId?: string;
  };
  const item = (value: SeedItem): SeedItem => ({
    category: '未分类', tags: [], durationMinutes: 15, durationBasis: 'default', ...value,
  });

  async function seedDone(accountId: string, options: {
    ticktick?: boolean; outlook?: boolean; months?: Record<string, SeedItem[]>;
    outlookMonths?: Record<string, SeedItem[]>; sync?: Record<string, string>; outlookSync?: Record<string, string>;
  }) {
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { doneKey, doneSyncKey, DONE_PROJECT_NAMES_KEY } = await import('./_lifeDone.js');
    const { outlookDoneKey } = await import('./_lifeDoneOutlook.js');
    const { TICKTICK_CONNECTION_KEY } = await import('./_ticktickTrips.js');
    const { OUTLOOK_CONNECTION_KEY } = await import('./_outlookSync.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      if (options.ticktick) {
        await accountKv.set(TICKTICK_CONNECTION_KEY, {
          encryptedToken: { iv: '', tag: '', data: 'synthetic' }, projectId: 'p1', templateRootId: 'root',
          timeZone: 'Asia/Shanghai', connectedAt: '2026-12-01T00:00:00.000Z',
        });
      }
      if (options.outlook) {
        await accountKv.set(OUTLOOK_CONNECTION_KEY, { id: 'outlook-done-1', encrypted: 'synthetic' });
      }
      await accountKv.hset(DONE_PROJECT_NAMES_KEY, { p1: '课', p2: '活', p3: '玩' });
      for (const [month, items] of Object.entries(options.months ?? {})) {
        await accountKv.hset(doneKey(month), Object.fromEntries(items.map(entry => [entry.id, entry])));
        if (options.sync?.[month]) await accountKv.set(doneSyncKey(month), options.sync[month]);
      }
      for (const [month, items] of Object.entries(options.outlookMonths ?? {})) {
        await accountKv.set(outlookDoneKey(month), {
          connectionId: 'outlook-done-1', requestedAt: Date.now(),
          syncedAt: options.outlookSync?.[month] ?? `${month}-01T00:00:00.000Z`, items,
        });
      }
    });
  }

  async function webpageWeek(cookie: string, weekStart: string) {
    const route = (await import('./_bonLifeRoute.js')).default;
    const { doneWeekDates, doneWeekMonths, groupDoneWeek } = await import('../src/utils/lifeDone.js');
    const months = doneWeekMonths(weekStart, TODAY);
    const items: SeedItem[] = [];
    for (const month of months) {
      const [year, number] = month.split('-').map(Number);
      const last = new Date(Date.UTC(year, number, 0)).getUTCDate();
      const from = `${month}-01`;
      const to = `${month}-${String(last).padStart(2, '0')}`;
      const response = await call(route, request('GET', undefined, { cookie, 'x-forwarded-proto': 'https' },
        { view: 'done', year: String(year), month: String(number), from, to }));
      expect(response.status).toBe(200);
      items.push(...(response.body as { items: SeedItem[] }).items);
    }
    return { months, days: groupDoneWeek(items, weekStart, TODAY) };
  }

  it('跨月周合并 TickTick/Outlook 重复项、隐藏 routine，并与网页同周逐项一致，零写入零同步零重排', async () => {
    const a = await seed(account('done-week-a'));
    await bindSite(uinA, a.cookie);
    await seedDone(a.user.accountId, {
      ticktick: true, outlook: true,
      months: {
        '2026-12': [
          item({ id: 'tt-reading', taskId: 'task-reading', projectId: 'p1', title: '阅读(30m)', completedAt: '2026-12-31T01:00:00.000Z', date: '2026-12-31', source: 'ticktick', category: '课', tags: ['课'], projectName: '课', durationMinutes: 30, durationBasis: 'task' }),
          item({ id: 'tt-repeat-a', taskId: 'task-repeat', projectId: 'p2', title: '重复任务', completedAt: '2026-12-31T02:00:00.000Z', date: '2026-12-31', source: 'ticktick', category: '活', tags: ['活'], projectName: '活' }),
          item({ id: 'tt-repeat-b', taskId: 'task-repeat', projectId: 'p2', title: '重复任务', completedAt: '2026-12-31T03:00:00.000Z', date: '2026-12-31', source: 'ticktick', category: '活', tags: ['活'], projectName: '活' }),
        ],
        '2027-01': [
          item({ id: 'tt-routine', taskId: 'task-routine', projectId: 'p2', title: '夜间 routine', completedAt: '2027-01-01T01:00:00.000Z', date: '2027-01-01', source: 'ticktick', category: '活', tags: ['routine', '活'], projectName: '活' }),
          item({ id: 'tt-jan', taskId: 'task-jan', projectId: 'p3', title: '元旦任务', completedAt: '2027-01-01T02:00:00.000Z', date: '2027-01-01', source: 'ticktick', category: '玩', tags: ['玩'], projectName: '玩', durationMinutes: 45, durationBasis: 'task' }),
        ],
      },
      sync: { '2026-12': '2026-12-31T23:00:00.000Z', '2027-01': '2027-01-01T03:00:00.000Z' },
      outlookMonths: {
        '2026-12': [
          item({ id: 'outlook-reading', taskId: 'outlook-reading', projectId: 'outlook', title: '阅读', completedAt: '2026-12-31T01:10:00.000Z', date: '2026-12-31', source: 'outlook', category: '课', projectName: '日历', durationMinutes: 30, durationBasis: 'outlook', startedAt: '2026-12-31T01:00:00.000Z' }),
          item({ id: 'outlook-walk', taskId: 'outlook-walk', projectId: 'outlook', title: '散步', completedAt: '2026-12-31T04:00:00.000Z', date: '2026-12-31', source: 'outlook', category: '活', projectName: '日历', durationMinutes: 20, durationBasis: 'outlook', startedAt: '2026-12-31T03:40:00.000Z' }),
        ],
        '2027-01': [
          item({ id: 'outlook-routine', taskId: 'outlook-routine', projectId: 'outlook', title: '夜间 routine', completedAt: '2027-01-01T01:05:00.000Z', date: '2027-01-01', source: 'outlook', category: '活', projectName: '日历', durationMinutes: 30, durationBasis: 'outlook', startedAt: '2027-01-01T00:35:00.000Z' }),
          item({ id: 'outlook-newyear', taskId: 'outlook-newyear', projectId: 'outlook', title: '元旦日程', completedAt: '2027-01-01T03:00:00.000Z', date: '2027-01-01', source: 'outlook', category: '玩', projectName: '日历', durationMinutes: 60, durationBasis: 'outlook', startedAt: '2027-01-01T02:00:00.000Z' }),
        ],
      },
      outlookSync: { '2026-12': '2026-12-31T23:10:00.000Z', '2027-01': '2027-01-01T03:10:00.000Z' },
    });
    const { writeFileSync } = await import('node:fs');
    const syncDoneSpy = vi.spyOn(await import('./_lifeDone.js'), 'syncDoneMonth');
    const syncRecentSpy = vi.spyOn(await import('./_lifeDone.js'), 'syncRecentLifeDone');
    const syncOutlookSpy = vi.spyOn(await import('./_lifeDoneOutlook.js'), 'syncOutlookDoneMonth');
    const collectSpy = vi.spyOn(await import('./_ticktickCompleted.js'), 'collectCompleted');
    const planSpy = vi.spyOn(await import('./_ticktickDailyPlan.js'), 'planTickTickDay');
    const replanSpy = vi.spyOn(await import('./_ruleReplan.js'), 'runRuleReplan');
    const remainingSpy = vi.spyOn(await import('./_ticktickReplan.js'), 'replanRemainingToday');
    const dispatchSpy = vi.spyOn(await import('./_cloudScheduler.js'), 'dispatchFullReplan');
    const statusSpy = vi.spyOn(await import('./_cloudScheduler.js'), 'readCloudSchedulerStatus');
    const snapshot = async () => JSON.stringify({
      keys: (await client.execute('SELECT key,kind,value,expires_at FROM storage_keys ORDER BY key')).rows,
      hashes: (await client.execute('SELECT key,field,value FROM storage_hash ORDER BY key,field')).rows,
    });
    const before = await snapshot();
    const response = await callAgent('query', { module: 'done', resource: 'week', date: TODAY, timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(response.status).toBe(200);
    const data = (response.body as { data: {
      date: string; today: string; weekStart: string; weekEnd: string; weekNumber: number; months: string[];
      completeness: string; missingSources: string[];
      sources: { ticktick: { connected: boolean; ready: boolean }; outlook: { connected: boolean; ready: boolean } };
      days: Array<{ date: string; future: boolean; pending: boolean; items: Array<Record<string, unknown>> }>;
    } }).data;
    expect(data).toMatchObject({
      date: TODAY, today: TODAY, weekStart: '2026-12-28', weekEnd: '2027-01-03', weekNumber: 53,
      months: ['2026-12', '2027-01'], completeness: 'complete', missingSources: [],
      sources: { ticktick: { connected: true, ready: true }, outlook: { connected: true, ready: true } },
    });
    expect(data.days).toHaveLength(7);
    const dec31 = data.days.find(day => day.date === '2026-12-31')!;
    expect(dec31.items.map(entry => entry.id).sort()).toEqual(['outlook-walk', 'tt-reading', 'tt-repeat-a', 'tt-repeat-b']);
    expect(dec31.items.find(entry => entry.id === 'tt-reading')).toMatchObject({ title: '阅读(30m)', durationMinutes: 30, source: 'ticktick' });
    expect(dec31.items.some(entry => entry.id === 'outlook-reading')).toBe(false);
    expect(dec31.items.filter(entry => entry.id.startsWith('tt-repeat-'))).toHaveLength(2);
    const jan1 = data.days.find(day => day.date === '2027-01-01')!;
    expect(jan1.items.map(entry => entry.id).sort()).toEqual(['outlook-newyear', 'tt-jan']);
    expect(data.days.flatMap(day => day.items).some(entry => String(entry.title).includes('routine'))).toBe(false);
    expect(data.days.find(day => day.date === '2027-01-02')).toMatchObject({ future: true, items: [] });
    expect(data.days.find(day => day.date === '2027-01-03')).toMatchObject({ future: true, items: [] });

    const web = await webpageWeek(a.cookie, '2026-12-28');
    expect(data.days.map(day => ({ date: day.date, items: day.items }))).toEqual(web.days);
    const calls = {
      syncDone: syncDoneSpy.mock.calls.length,
      syncRecent: syncRecentSpy.mock.calls.length,
      syncOutlook: syncOutlookSpy.mock.calls.length,
      collectCompleted: collectSpy.mock.calls.length,
      schedule: planSpy.mock.calls.length,
      ruleReplan: replanSpy.mock.calls.length,
      hourlyReplan: remainingSpy.mock.calls.length,
      dispatch: dispatchSpy.mock.calls.length,
      schedulerStatus: statusSpy.mock.calls.length,
    };
    expect(calls).toEqual({ syncDone: 0, syncRecent: 0, syncOutlook: 0, collectCompleted: 0, schedule: 0, ruleReplan: 0, hourlyReplan: 0, dispatch: 0, schedulerStatus: 0 });
    expect(await snapshot()).toBe(before);
    if (process.env.DONE_WEEK_EVIDENCE_FILE) {
      writeFileSync(process.env.DONE_WEEK_EVIDENCE_FILE, JSON.stringify({ ok: true, api: data, webpageDays: web.days, calls, storageUnchanged: true }, null, 2));
    }
  });

  it('完成周本区分单源缺失、确实为空和无权拒读，保留可用记录且零同步', async () => {
    const outlookOnly = await seed(account('done-week-outlook'));
    await bindSite(uinA, outlookOnly.cookie);
    await seedDone(outlookOnly.user.accountId, {
      outlook: true,
      outlookMonths: {
        '2026-12': [item({ id: 'outlook-only', taskId: 'outlook-only', projectId: 'outlook', title: '仅 Outlook 记录', completedAt: '2026-12-08T02:00:00.000Z', date: '2026-12-08', source: 'outlook', category: '活', projectName: '日历', durationMinutes: 40, durationBasis: 'outlook', startedAt: '2026-12-08T01:20:00.000Z' })],
      },
      outlookSync: { '2026-12': '2026-12-08T03:00:00.000Z' },
    });
    const onlyOutlook = await callAgent('query', { module: 'done', resource: 'week', date: '2026-12-10', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(onlyOutlook.status).toBe(200);
    const onlyOutlookData = (onlyOutlook.body as { data: {
      completeness: string; missingSources: string[]; sources: { ticktick: { connected: boolean; ready: boolean }; outlook: { connected: boolean; ready: boolean } };
      days: Array<{ date: string; items: Array<Record<string, unknown>> }>;
    } }).data;
    expect(onlyOutlookData).toMatchObject({
      completeness: 'partial', missingSources: ['ticktick'],
      sources: { ticktick: { connected: false, ready: false }, outlook: { connected: true, ready: true } },
    });
    expect(onlyOutlookData.days.find(day => day.date === '2026-12-08')?.items.map(entry => entry.id)).toEqual(['outlook-only']);
    const webOutlook = await webpageWeek(outlookOnly.cookie, '2026-12-07');
    expect(onlyOutlookData.days.map(day => ({ date: day.date, items: day.items }))).toEqual(webOutlook.days);

    const tickOnly = await seed(account('done-week-ticktick'));
    await bindSite(uinB, tickOnly.cookie);
    await seedDone(tickOnly.user.accountId, {
      ticktick: true,
      months: {
        '2026-12': [item({ id: 'tick-only', taskId: 'tick-only', projectId: 'p1', title: '仅 TickTick 记录', completedAt: '2026-12-08T02:00:00.000Z', date: '2026-12-08', source: 'ticktick', category: '课', tags: ['课'], projectName: '课', durationMinutes: 25, durationBasis: 'task' })],
      },
      sync: { '2026-12': '2026-12-08T03:00:00.000Z' },
    });
    const onlyTick = await callAgent('query', { module: 'done', resource: 'week', date: '2026-12-10', timezone: 'Asia/Shanghai' }, { wxUin: uinB });
    expect(onlyTick.status).toBe(200);
    expect((onlyTick.body as { data: unknown }).data).toMatchObject({
      completeness: 'partial', missingSources: ['outlook'],
      sources: { ticktick: { connected: true, ready: true }, outlook: { connected: false, ready: false } },
    });
    expect((onlyTick.body as { data: { days: Array<{ date: string; items: Array<Record<string, unknown>> }> } }).data.days
      .find(day => day.date === '2026-12-08')?.items.map(entry => entry.id)).toEqual(['tick-only']);

    const empty = await seed(account('done-week-empty'));
    await bindSite(uinC, empty.cookie);
    await seedDone(empty.user.accountId, {
      ticktick: true, outlook: true,
      months: { '2026-12': [] }, sync: { '2026-12': '2026-12-08T03:00:00.000Z' },
      outlookMonths: { '2026-12': [] }, outlookSync: { '2026-12': '2026-12-08T03:00:00.000Z' },
    });
    const emptyResponse = await callAgent('query', { module: 'done', resource: 'week', date: '2026-12-10', timezone: 'Asia/Shanghai' }, { wxUin: uinC });
    expect(emptyResponse.status).toBe(200);
    const emptyData = (emptyResponse.body as { data: {
      completeness: string; missingSources: string[]; days: Array<{ date: string; items: Array<Record<string, unknown>> }>;
    } }).data;
    expect(emptyData).toMatchObject({ completeness: 'complete', missingSources: [] });
    expect(emptyData.days).toHaveLength(7);
    expect(emptyData.days.every(day => day.items.length === 0)).toBe(true);
    const webEmpty = await webpageWeek(empty.cookie, '2026-12-07');
    expect(emptyData.days.map(day => ({ date: day.date, items: day.items }))).toEqual(webEmpty.days);

    const legacy = await seed(account('done-week-legacy'));
    const { kv: rawKv } = await import('./_storage.js');
    const { wxBindKey } = await import('./_bonfitBind.js');
    const legacySubject = `mt:${APP_LEGACY}:${uinC}`;
    await rawKv.set(wxBindKey(legacySubject), {
      bindingId: 'legacy-done-binding', bonAccountId: legacy.user.accountId, status: 'active',
      boundAt: '2026-12-20T00:00:00.000Z', revokedAt: null,
    });
    const denied = await callAgent('query', { module: 'done', resource: 'week', date: '2026-12-10', timezone: 'Asia/Shanghai' }, { wxUin: uinC, appuin: APP_LEGACY });
    expect(denied.status).toBe(403);
    expect((denied.body as { error: { code: string } }).error.code).toBe('ACCESS');

    if (process.env.DONE_WEEK_EDGE_EVIDENCE_FILE) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(process.env.DONE_WEEK_EDGE_EVIDENCE_FILE, JSON.stringify({
        ok: true,
        outlookOnly: onlyOutlookData,
        tickOnly: (onlyTick.body as { data: unknown }).data,
        empty: emptyData,
        unauthorized: { status: denied.status, body: denied.body },
      }, null, 2));
    }
  });
});

// D.1 首审修正核验（无注入对照）：生产模块无任何注册入口——导出面无注册函数；
// 经 importActual 独立加载（绕开本文件测试替身、等同生产加载）时，即便携带
// 「隔离测试签发方」的结构有效证明，也因注册表恒空被拒（默认拒绝，不得靠填入
// 名称开放；真实签发方须按 D.1 第 1 步独立核验受保护确认界面与可核验结果）。
describe('D.1 签发方隔离（无注入对照）', () => {
  it('生产模块导出面无注册入口，隔离签发方证明在无注入时仍被拒绝', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('./_personalConfirmation.js');
    expect(Object.keys(actual).sort()).toEqual(['previewContentHash', 'proofShapeIsValid', 'verifyPersonalConfirmation']);
    expect((actual as Record<string, unknown>).registerTrustedIssuerForIsolatedTests).toBeUndefined();
    const proof = {
      issuer: ISOLATED_ISSUER, action: 'commit' as const,
      subject: 'mt:3330000001:1000000000000000042',
      previewId: '00000000-0000-0000-0000-000000000000',
      contentHash: 'a'.repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
    };
    const verdict = (actual.verifyPersonalConfirmation as unknown as
      (value: unknown, ctx: unknown) => { ok: boolean; reason?: string })(proof, {
      action: 'commit', subject: proof.subject, previewId: proof.previewId,
      kind: 'action', record: { status: 'pending', expiresAt: proof.expiresAt + 60_000 }, now: proof.issuedAt,
    });
    expect(verdict).toEqual({ ok: false, reason: 'UNTRUSTED_ISSUER' });
  });
});
