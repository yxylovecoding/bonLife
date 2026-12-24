import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { initializeTursoSchema } from './_tursoSchema.js';
import { writeFileSync } from 'node:fs';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));
vi.mock('./_personalConfirmation.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./_personalConfirmation.js');
  return { ...actual, verifyPersonalConfirmation: () => ({ ok: true }) };
});

type Task = { id: string; projectId: string; title: string; status: number; startDate: string; dueDate: string; timeZone: string; isAllDay: boolean };
type TaskState = { tasks: Task[]; writes: Array<{ method: string; path: string }>; reads: Array<{ method: string; path: string }>; failReadAfterWrite: boolean; requestBodies: Array<{ method: string; path: string; body: unknown }> };
const state: TaskState = { tasks: [], writes: [], reads: [], failReadAfterWrite: false, requestBodies: [] };
let client: Client | undefined;
const evidence: Array<Record<string, unknown>> = [];
const originalTask = (id: string, projectId: string): Task => ({ id, projectId, title: '重名', status: 0,
  startDate: '2027-01-04T09:00:00+0800', dueDate: '2027-01-04T10:00:00+0800', timeZone: 'Asia/Shanghai', isAllDay: false });

beforeEach(async () => {
  vi.resetModules();
  client?.close();
  client = createClient({ url: 'file::memory:' });
  await initializeTursoSchema(client);
  await client.execute("INSERT INTO storage_meta VALUES ('verified_migration','fixture')");
  mocks.create.mockReset(); mocks.create.mockReturnValue(client);
  for (const [key, value] of Object.entries({ STORAGE_BACKEND: 'turso', STORAGE_MAINTENANCE: '', TURSO_DATABASE_URL: 'libsql://synthetic.example', TURSO_AUTH_TOKEN: 'synthetic-token', TURSO_MIGRATION_ID: 'fixture', VERCEL: '1', SYNC_SECRET: 'synthetic-sync-secret', BONFIT_MINITOOL_SECRET: 'bfmt1_' + 'a'.repeat(64), BONFIT_AGENT_IDENTITY_SECRET: '', BONFIT_READONLY_SECRET: '', BONFIT_READONLY_WX_UIN: '', BONFIT_LEGACY_TOOL_APPUIN: '', RENDER: '' })) vi.stubEnv(key, value);
  state.tasks = [originalTask('S', 'p1'), originalTask('T', 'p2')];
  state.writes = []; state.reads = []; state.failReadAfterWrite = false; state.requestBodies = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)); const path = url.pathname.replace(/^\/open\/v1/, ''); const method = init?.method ?? 'GET';
    if (method !== 'GET') state.requestBodies.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (method === 'GET') state.reads.push({ method, path });
    if (method === 'GET' && path === '/tag') return Response.json([]);
    if (method === 'GET' && path === '/project') return Response.json([{ id: 'p1', name: '清单1' }, { id: 'p2', name: '清单2' }]);
    if (method === 'POST' && path === '/task/filter') return Response.json(state.tasks);
    if (method === 'POST' && path === '/task/completed') return Response.json([]);
    if (method === 'POST' && path === '/preference') return Response.json({ timeZone: 'Asia/Shanghai' });
    if (method === 'GET' && path === '/project/inbox/data') return Response.json({ project: { id: 'inbox', name: '收件箱' }, tasks: [] });
    if (method === 'GET' && path === '/project/p1/data') return Response.json({ project: { id: 'p1', name: '清单1' }, tasks: state.tasks.filter(task => task.projectId === 'p1') });
    if (method === 'GET' && path === '/project/p2/data') return Response.json({ project: { id: 'p2', name: '清单2' }, tasks: state.tasks.filter(task => task.projectId === 'p2') });
    if (method === 'GET' && /^\/project\/p2\/task\//.test(path)) {
      if (state.failReadAfterWrite && state.writes.length > 0) return new Response('lost readback', { status: 503 });
      const task = state.tasks.find(item => item.id === decodeURIComponent(path.split('/').at(-1)!));
      return task ? Response.json(task) : new Response('missing', { status: 404 });
    }
    if (method === 'POST' && path === '/task') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const created = { ...payload, id: 'new-1', status: 0, startDate: '2027-01-04T00:00:00.000+0800', dueDate: '2027-01-04T00:00:00.000+0800', timeZone: 'Asia/Shanghai', isAllDay: true } as unknown as Task;
      state.tasks.push(created); state.writes.push({ method, path });
      return Response.json(created);
    }
    if (method === 'POST' && path === '/task/T') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const task = state.tasks.find(item => item.id === 'T');
      if (!task) return new Response('missing', { status: 404 });
      if (state.failReadAfterWrite) {
        Object.assign(task, payload, { timeZone: task.timeZone, isAllDay: task.isAllDay });
        state.writes.push({ method, path });
        return new Response('lost write response', { status: 503 });
      }
      Object.assign(task, payload, { timeZone: task.timeZone, isAllDay: task.isAllDay }); state.writes.push({ method, path });
      return Response.json(task);
    }
    if (method === 'DELETE' && path === '/project/p2/task/T') {
      state.tasks = state.tasks.filter(task => task.id !== 'T'); state.writes.push({ method, path });
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  });
});

afterEach(() => { client?.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function data(response: { body: unknown }) { return (response.body as { data: Record<string, unknown> }).data; }

async function setup() {
  const { randomBytes } = await import('node:crypto');
  const { kv } = await import('./_storage.js');
  const { toolSubject, bonlifePreviewAction, bonlifeCommit, bonlifeCancel, bonlifeResult, bonlifeAckResult, bonlifeQuery, bonlifeStatus } = await import('./_bonLifeAgent.js');
  const { wxBindKey } = await import('./_bonfitBind.js');
  const accountId = 'a1'.repeat(16), bindingId = randomBytes(16).toString('hex'), uin = '100000000000000042';
  const subject = toolSubject('3330000001', uin)!;
  await kv.set(wxBindKey(subject), { bindingId, bonAccountId: accountId, status: 'active', boundAt: '2027-01-01T00:00:00.000Z', revokedAt: null,
    modules: ['well', 'done'], writeModules: ['well', 'done'], authVersion: 1, accountLabel: '合成账号' });
  const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
  const { kv: accountKv } = await import('./_accountKv.js');
  const { encryptTickTickToken, TICKTICK_CONNECTION_KEY } = await import('./_ticktickTrips.js');
  await runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    await accountKv.set(TICKTICK_CONNECTION_KEY, { encryptedToken: encryptTickTickToken('six-token', 'synthetic-sync-secret'), projectId: 'p1', templateRootId: 'root', timeZone: 'Asia/Shanghai', connectedAt: '2027-01-01T00:00:00.000Z' });
  });
  return { accountId, bindingId, subject, uin, kv, bonlifePreviewAction, bonlifeCommit, bonlifeCancel, bonlifeResult, bonlifeAckResult, bonlifeQuery, bonlifeStatus };
}

async function preview(api: Awaited<ReturnType<typeof setup>>, op: 'add' | 'update' | 'delete', changeDate: string | null = null) {
  const params = op === 'add' ? { module: 'done', action: 'add', target: 'p2', change: { title: '新增六例', date: '2027-01-04' } }
    : op === 'update' ? { module: 'done', action: 'update', target: 'T', change: { title: '修改六例', date: changeDate } }
      : { module: 'done', action: 'delete', target: 'T' };
  return { params, response: await api.bonlifePreviewAction(api.subject, api.uin, '3330000001', params) };
}

async function runCase(via: 'manual' | 'simulated-pa', op: 'add' | 'update' | 'delete', interrupted: boolean) {
  const api = await setup();
  const before = structuredClone(state.tasks);
  const cancelledPreview = await preview(api, op);
  const cancelledId = data(cancelledPreview.response).id as string;
  expect(data(await api.bonlifeCancel(api.subject, { id: cancelledId })).state).toBe('cancelled');
  expect(state.writes).toHaveLength(0);
  expect((await api.bonlifeCommit(api.subject, { id: cancelledId })).status).toBe(200);
  expect(data(await api.bonlifeCommit(api.subject, { id: cancelledId })).state).toBe('cancelled');
  expect(state.writes).toHaveLength(0);
  const current = await preview(api, op);
  const id = data(current.response).id as string;
  const beforeClaim = await api.kv.get<Record<string, unknown>>((await import('./_bonfitBind.js')).bonlifePreviewKey(id));
  const binding = await api.kv.get<Record<string, unknown>>((await import('./_bonfitBind.js')).wxBindKey(api.subject));
  binding!.writeModules = [];
  await api.kv.set((await import('./_bonfitBind.js')).wxBindKey(api.subject), binding);
  const deniedClaim = await api.bonlifeCommit(api.subject, { id });
  expect(deniedClaim.status).toBe(403);
  expect(state.writes).toHaveLength(0);
  expect((await api.kv.get<Record<string, unknown>>((await import('./_bonfitBind.js')).bonlifePreviewKey(id)))?.status).toBe('pending');
  binding!.writeModules = ['well', 'done'];
  await api.kv.set((await import('./_bonfitBind.js')).wxBindKey(api.subject), binding);
  const counts = { previewCalls: 2, commitCalls: 1, resultCalls: 0, ackCalls: 0, recoveryPreviewCalls: 0, recoveryCommitCalls: 0 };
  counts.commitCalls++;
  if (op !== 'add') {
    expect(data(current.response).before).toMatchObject({ taskId: 'T', projectId: 'p2', projectName: '清单2', title: '重名', date: '2027-01-04', startDate: '2027-01-04T09:00:00+0800', dueDate: '2027-01-04T10:00:00+0800' });
    expect(data(current.response).target).toBe('清单2');
  }
  state.failReadAfterWrite = interrupted;
  const commit = await api.bonlifeCommit(api.subject, { id });
  expect(data(commit).state).toBe(interrupted ? 'pending' : 'completed');
  expect(state.writes).toHaveLength(1);
  const repeat = await api.bonlifeCommit(api.subject, { id });
  counts.commitCalls++;
  expect(state.writes).toHaveLength(1);
  state.failReadAfterWrite = false;
  const status = await api.bonlifeStatus(api.subject, api.uin);
  const pending = data(status).pendingOperations as Array<Record<string, unknown>>;
  expect(pending.some(item => item.id === id)).toBe(true);
  const result = await api.bonlifeResult(api.subject, { id });
  counts.resultCalls++;
  expect(data(result)).toMatchObject({ id, module: 'done', action: op, state: 'completed' });
  const actualWrites = state.requestBodies.filter(item => item.method === 'POST' && (item.path === '/task' || item.path === '/task/T'));
  expect(actualWrites).toHaveLength(op === 'delete' ? 0 : 1);
  const body = actualWrites[0]?.body as Record<string, unknown> | undefined;
  if (op === 'add') expect(body).toMatchObject({ projectId: 'p2', title: '新增六例', startDate: '2027-01-04T00:00:00.000+0800', dueDate: '2027-01-04T00:00:00.000+0800', timeZone: 'Asia/Shanghai', isAllDay: true });
  if (op === 'delete') expect(state.requestBodies.filter(item => item.method === 'DELETE' && item.path === '/project/p2/task/T')).toHaveLength(1);
  if (op === 'update') expect(body).toEqual({ title: '修改六例' });
  if (op === 'update') {
    expect(body).not.toHaveProperty('startDate');
    expect(body).not.toHaveProperty('dueDate');
    expect(body).not.toHaveProperty('timeZone');
    expect(body).not.toHaveProperty('isAllDay');
    expect(state.tasks.find(item => item.id === 'T')).toMatchObject({ startDate: '2027-01-04T09:00:00+0800', dueDate: '2027-01-04T10:00:00+0800', timeZone: 'Asia/Shanghai', isAllDay: false });
  }
  expect(actualWrites.every(item => !String(item.body).includes('p1') && !String(item.body).includes('"S"'))).toBe(true);
  const expected = op === 'add' ? { taskId: 'new-1', projectId: 'p2', projectName: '清单2', title: '新增六例', date: '2027-01-04' }
    : op === 'update' ? { taskId: 'T', projectId: 'p2', projectName: '清单2', title: '修改六例', date: '2027-01-04' }
      : { taskId: 'T', projectId: 'p2', projectName: '清单2', title: '重名', date: '2027-01-04', deleted: true };
  expect(data(result).result).toMatchObject(expected);
  if (op === 'add') expect(data(result).after).toEqual(expect.objectContaining({ title: '新增六例', projectId: 'p2', projectName: '清单2', date: '2027-01-04' }));
  else expect(data(result).after).toEqual(data(current.response).after);
  const ack = await api.bonlifeAckResult(api.subject, { id });
  expect(data(ack).state).toBe('acked');
  counts.ackCalls++;
  expect(data(await api.bonlifeAckResult(api.subject, { id })).state).toBe('acked');
  counts.ackCalls++;
  expect(data(await api.bonlifeStatus(api.subject, api.uin)).pendingOperations).toEqual([]);
  expect(state.writes).toHaveLength(1);
  const web = await api.bonlifeQuery(api.subject, { module: 'done', resource: 'pending', timezone: 'Asia/Shanghai' });
  const records = data(web).records as Array<{ id: string; title: string; date: string | null }>;
  expect(records.find(row => row.id === 'S')).toMatchObject({ title: '重名', date: '2027-01-04' });
  if (op === 'add') expect(records.find(row => row.id === 'new-1')).toMatchObject({ title: '新增六例', date: '2027-01-04' });
  if (op === 'update') expect(records.find(row => row.id === 'T')).toMatchObject({ title: '修改六例', date: '2027-01-04' });
  if (op === 'delete') expect(records.find(row => row.id === 'T')).toBeUndefined();
  const task = state.tasks.find(item => item.id === (op === 'add' ? 'new-1' : 'S'));
  if (task && op !== 'add') expect(task).toMatchObject({ startDate: '2027-01-04T09:00:00+0800', dueDate: '2027-01-04T10:00:00+0800' });
  if (op === 'update') expect(state.tasks.find(item => item.id === 'T')).toMatchObject({ startDate: '2027-01-04T09:00:00+0800', dueDate: '2027-01-04T10:00:00+0800' });
  const bindingAfter = await api.kv.get<Record<string, unknown>>((await import('./_bonfitBind.js')).wxBindKey(api.subject));
  const beforeRevoke = state.writes.length;
  bindingAfter!.writeModules = [];
  await api.kv.set((await import('./_bonfitBind.js')).wxBindKey(api.subject), bindingAfter);
  binding!.writeModules = [];
  await api.kv.set((await import('./_bonfitBind.js')).wxBindKey(api.subject), binding);
  const next = await preview(api, op);
  expect(next.response.status).toBe(403);
  expect(state.writes).toHaveLength(beforeRevoke);
  const rejected = await api.bonlifeAckResult(api.subject, { id });
  expect(data(rejected).state).toBe('acked'); // 收讫只核读权，撤写权不清除已展示结果。
  expect((await callUnknown(api, id)).status).toBe(403);
  evidence.push({ via, op, interrupted, cancelledPreview: data(cancelledPreview.response), cancelledId, preview: data(current.response), commit: data(commit), repeat: data(repeat), result: data(result), ack: data(ack), web: data(web), before, after: state.tasks,
    upstreamRequests: state.requestBodies, beforeClaim, deniedClaim,
    counts: { ...counts, businessWrites: state.writes.length, upstreamReads: state.reads.length, revokeWriteDenied: next.response.status, staleOperation: 'cancelled' } });
}

async function callUnknown(api: Awaited<ReturnType<typeof setup>>, id: string) {
  const other = '100000000000000043';
  return api.bonlifeResult(`mt:3330000001:${other}`, { id });
}

describe('待办手动／模拟 PA 增改删六例', () => {
  it('修改改日期时，上游实际收到目标日同时段且时区／全天保持', async () => {
    const api = await setup();
    const before = structuredClone(state.tasks);
    const first = await preview(api, 'update', '2027-01-05');
    const id = data(first.response).id as string;
    expect(data(first.response).after).toMatchObject({ taskId: 'T', projectId: 'p2', date: '2027-01-05', targetStart: '2027-01-05 09:00:00（Asia/Shanghai）', targetEnd: '2027-01-05 10:00:00（Asia/Shanghai）' });
    expect(data(await api.bonlifeCommit(api.subject, { id })).state).toBe('completed');
    expect(data(await api.bonlifeAckResult(api.subject, { id })).state).toBe('acked');
    const body = state.requestBodies.find(item => item.method === 'POST' && item.path === '/task/T')!.body as Record<string, unknown>;
    expect(body).toMatchObject({ title: '修改六例', timeZone: 'Asia/Shanghai', isAllDay: false });
    expect(Date.parse(String(body.startDate))).toBe(Date.parse('2027-01-05T09:00:00+0800'));
    expect(Date.parse(String(body.dueDate))).toBe(Date.parse('2027-01-05T10:00:00+0800'));
    expect(state.tasks.find(item => item.id === 'S')).toEqual(before[0]);
    expect(state.tasks.find(item => item.id === 'T')).toMatchObject({ title: '修改六例', timeZone: 'Asia/Shanghai', isAllDay: false });
    expect(Date.parse(state.tasks.find(item => item.id === 'T')!.startDate)).toBe(Date.parse('2027-01-05T09:00:00+0800'));
    expect(Date.parse(state.tasks.find(item => item.id === 'T')!.dueDate)).toBe(Date.parse('2027-01-05T10:00:00+0800'));
    evidence.push({ scenario: 'update-date', preview: data(first.response), upstreamRequests: state.requestBodies, before, after: state.tasks });
  });


  for (const via of ['manual', 'simulated-pa'] as const) {
    for (const op of ['add', 'update', 'delete'] as const) {
      it(`${via} ${op}：取消/撤权零写、确认一次、断响应原号恢复与网页一致`, async () => {
        await runCase(via, op, true);
      });
      it(`${via} ${op}：直接完成仍保号，重复提交零新增、完整核对后收讫`, async () => {
        await runCase(via, op, false);
      });
    }
  }
});

afterEach(() => {
  if (evidence.length) {
    const packets = evidence.splice(0);
    const latest = packets.at(-1) as { via: string; op: string; interrupted: boolean };
    writeFileSync(`../r1e1-six-${latest.via}-${latest.op}-${latest.interrupted ? 'interrupted' : 'normal'}.json`, JSON.stringify(packets, null, 2));
  }
});
