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

async function callAgent(action: string, params: Record<string, unknown>, options: { wxUin: string; appuin?: string; bodyExtra?: Record<string, unknown>; bodyChange?: Record<string, unknown> }) {
  const auth = (await import('./auth.js')).default;
  const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
  const appuin = options.appuin ?? APP_NEW;
  const body = { action, appuin, params, ...(options.bodyExtra ?? {}) };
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
  fail?: { path: string; status: number };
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
  };
}

function findTask(state: TickState, projectId: string, taskId: string) {
  const list = projectId === 'inbox' ? state.inbox.tasks : state.tasksByProject[projectId] ?? [];
  return list.find(item => item.id === taskId);
}

function installFetch() {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const token = (init?.headers as Record<string, string>)?.Authorization?.replace('Bearer ', '') ?? '';
    const state = tickStates.get(token);
    if (!state) return new Response('unknown token', { status: 401 });
    const path = url.pathname.replace(/^\/open\/v1/, '');
    if (state.fail && path === state.fail.path) return new Response('down', { status: state.fail.status });
    const method = init?.method ?? 'GET';
    if (method !== 'GET' && !(method === 'POST' && ['/task/filter', '/task/completed', '/preference'].includes(path))) {
      state.writes.push({ method, path });
    }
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
      const found = findTask(state, projectId, taskId);
      return found ? Response.json(found) : new Response('missing', { status: 404 });
    }
    if (method === 'POST' && path === '/task') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const created = { ...body, id: `new-${state.created.length + 1}`, status: 0 };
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
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      for (const list of [state.inbox.tasks, ...Object.values(state.tasksByProject)]) {
        const index = list.findIndex(item => item.id === taskId);
        if (index >= 0) {
          const next = { ...list[index], ...body, id: taskId };
          list[index] = next;
          return Response.json(next);
        }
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
  it('全站码绑定、重开免码、错工具隔离且旧 BonFit 绑定不变', async () => {
    const a = await seed(account('site-a'));
    const b = await seed(account('site-b'));
    const codeA = await issueSite(a.cookie);
    const previewA = await callAgent('bindPreview', { code: codeA }, { wxUin: uinA });
    expect(previewA.status).toBe(200);
    expect(previewA.body).toMatchObject({ data: {
      account: 's***a', expiresAt: expect.any(Number),
      modules: expect.arrayContaining([expect.objectContaining({ name: 'BonFit', read: true, write: false }),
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
    expect(statusData.permissions.fit).toEqual({ read: true, write: false });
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
    expect(states.filter(value => value === 'completed')).toHaveLength(1);
    expect(states.some(value => value === 'pending' || value === 'completed')).toBe(true);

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
  async function seedOrche() {
    const a = await seed(account('orche-a'));
    await bindSite(uinA, a.cookie);
    const state = makeTickState();
    state.inbox.tasks = [
      task('U', 'inbox', '未排期待办 60分钟', { priority: 1 }),
      task('R', 'inbox', '重复待办 60分钟', { priority: 1, repeatFlag: 'RRULE:FREQ=DAILY', dueDate: '2026-12-21T00:00:00.000+0800', isAllDay: true }),
    ];
    state.tasksByProject = {
      p1: [
        task('T1', 'p1', '今日任务A 60分钟', { priority: 1, dueDate: '2026-12-21T00:00:00.000+0800', isAllDay: true }),
        task('T2', 'p1', '今日任务B 60分钟', { priority: 1, dueDate: '2026-12-21T00:00:00.000+0800', isAllDay: true }),
        task('C', 'p1', '已完成待办 30分钟', { status: 2, completedTime: '2026-12-21T02:00:00.000+0000' }),
      ],
      p2: [],
    };
    tickStates.set('token-o', state);
    await attachConnection(a.user.accountId, 'token-o');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { kv: accountKv } = await import('./_accountKv.js');
    const { DAILY_PLAN_SETTINGS_KEY } = await import('./_ticktickDailyPlan.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(a.user.accountId);
      await accountKv.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 180 });
      await accountKv.set('outlook:calendar-snapshots:v1', {
        connectionId: 'outlook-1', requestedAt: Date.parse('2026-12-21T08:00:00Z'),
        snapshots: [{
          startDate: '2026-12-07', endDate: '2027-01-21',
          availability: {
            startDate: '2026-12-07', endDate: '2027-01-21',
            events: [{ title: '冲突会议', start: '2026-12-21T09:30:00.000Z', end: '2026-12-21T10:30:00.000Z' }],
          },
        }],
      });
    });
    return { a, state };
  }

  it('今日视图和重排试算不写入、不调用正式重排；确认前变化会拒绝，确认后只写一次', async () => {
    const { a, state } = await seedOrche();
    const { kv: accountKv } = await import('./_accountKv.js');
    const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
    const { DAILY_PLAN_KEY } = await import('./_ticktickDailyPlan.js');
    const beforePlan = await runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return accountKv.get(DAILY_PLAN_KEY);
    });
    const today = await callAgent('query', { module: 'orche', resource: 'today', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect(today.status).toBe(200);
    const view = (today.body as { data: {
      scope: string; completeness: string; date: string;
      schedule: Array<{ id: string; title: string; minutes: number }>;
      events: Array<{ title: string }>;
      unscheduled: Array<{ id: string; title: string }>;
      completedToday: Array<{ id: string }>;
      timeAllocation: { availableMinutes: number; plannedMinutes: number; remainingWindows: unknown[] };
      external: { ticktick: boolean; outlook: boolean; outlookUpdatedAt: string | null };
    } }).data;
    expect(view.completeness).toBe('complete');
    expect(view.date).toBe('2026-12-21');
    expect(view.schedule.map(item => item.id).sort()).toEqual(['R', 'T1', 'T2']);
    expect(view.events.map(item => item.title)).toEqual(['冲突会议']);
    expect(view.unscheduled.map(item => item.id)).toEqual(['U']);
    expect(view.completedToday.map(item => item.id)).toEqual(['C']);
    expect(view.timeAllocation.availableMinutes).toBeGreaterThan(0);
    expect(view.external).toMatchObject({ ticktick: true, outlook: true, outlookUpdatedAt: '2026-12-21T08:00:00.000Z' });
    expect(view.scope).toMatch(/^bl1_/);

    // 试算：只读，不写 TickTick、不写计划、不调用重排
    const trial = await callAgent('preview', { module: 'orche', action: 'replan', change: { reserveMinutes: 30, title: '运动' } }, { wxUin: uinA });
    expect(trial.status).toBe(200);
    const offer = (trial.body as { data: {
      id: string; scope: string; operation: string; target: string; date: string; expiresAt: number;
      before: { todayCount: number; plannedMinutes: number; availableMinutes: number };
      after: { todayCount: number; plannedMinutes: number; availableMinutes: number };
      changes: Array<{ id: string; from: string | null; to: string | null }>;
      unfitted: Array<{ id: string }>; impact: string;
    } }).data;
    expect(offer).toMatchObject({ scope: view.scope, operation: 'replan', target: '今日安排', date: '2026-12-21' });
    expect(offer.expiresAt).toBeGreaterThan(Date.now());
    expect(offer.after.availableMinutes).toBeLessThan(offer.before.availableMinutes);
    expect(offer.changes.length).toBeGreaterThan(0);
    expect(offer.impact).toContain('调整');
    expect(state.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);
    const planAfterPreview = await runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return accountKv.get(DAILY_PLAN_KEY);
    });
    expect(planAfterPreview).toEqual(beforePlan);

    // 取消零写入
    const cancelled = await callAgent('cancel', { id: offer.id }, { wxUin: uinA });
    expect(cancelled.body).toMatchObject({ ok: true, data: { scope: offer.scope, state: 'cancelled' } });
    expect(state.writes).toHaveLength(0);
    expect(state.created).toHaveLength(0);

    // 确认前数据变化：拒绝且零写入
    const stale = await callAgent('preview', { module: 'orche', action: 'replan', change: { reserveMinutes: 30, title: '运动' } }, { wxUin: uinA });
    const staleId = (stale.body as { data: { id: string } }).data.id;
    state.tasksByProject.p1[0].title = '今日任务A 已被网页修改';
    const conflict = await callAgent('commit', { id: staleId }, { wxUin: uinA });
    expect(conflict.body).toMatchObject({ data: { state: 'conflict', result: { code: 'CHANGED' } } });
    expect(state.writes).toHaveLength(0);

    // 重新试算并确认：只写一次，回读一致
    const fresh = await callAgent('preview', { module: 'orche', action: 'replan', change: { reserveMinutes: 30, title: '运动' } }, { wxUin: uinA });
    expect(fresh.status).toBe(200);
    const freshOffer = (fresh.body as { data: { id: string; changes: Array<{ id: string; from: string | null; to: string | null }> } }).data;
    const commit = await callAgent('commit', { id: freshOffer.id }, { wxUin: uinA });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({ ok: true, data: { state: 'completed' } });
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(freshOffer.changes.length);
    const repeat = await callAgent('commit', { id: freshOffer.id }, { wxUin: uinA });
    expect(repeat.body).toMatchObject({ data: { state: 'completed' } });
    expect(state.writes.filter(item => item.method === 'POST' && /^\/task\/[^/]+$/.test(item.path))).toHaveLength(freshOffer.changes.length);
    const savedPlan = await runAccountRequest(() => {
      authorizeAccountScope(a.user.accountId);
      return accountKv.get<{ briefing?: { date: string; generatedAt: string; selected: unknown[] } }>(DAILY_PLAN_KEY);
    });
    expect(savedPlan?.briefing?.date).toBe('2026-12-21');
    const afterView = await callAgent('query', { module: 'orche', resource: 'today', timezone: 'Asia/Shanghai' }, { wxUin: uinA });
    expect((afterView.body as { data: { planGeneratedAt: string | null } }).data.planGeneratedAt).toBe(savedPlan?.briefing?.generatedAt);
  });
});
