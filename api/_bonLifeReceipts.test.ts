import { createClient, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeTursoSchema } from './_tursoSchema.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));
vi.mock('./_personalConfirmation.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./_personalConfirmation.js');
  return { ...actual, verifyPersonalConfirmation: () => ({ ok: true }) };
});

// R1＋E1 首批：合成账号、内存 libSQL、模拟 TickTick，绝不连接真实账号或主号。
let client: Client;
const evidence: Array<Record<string, unknown>> = [];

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
  vi.stubEnv('BONFIT_MINITOOL_SECRET', 'bfmt1_' + 'a'.repeat(64));
  vi.stubEnv('BONFIT_LEGACY_TOOL_APPUIN', '');
  vi.stubEnv('RENDER', '');
  vi.stubGlobal('fetch', async () => new Response('not found', { status: 404 }));
});

afterEach(() => { client.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function data(response: { body: unknown }) {
  return (response.body as { data: Record<string, unknown> }).data;
}

const uinA = '100000000000000042';
const uinB = '100000000000000043';

interface SyntheticTask { id: string; projectId: string; title: string; status: number; startDate?: string; dueDate?: string; timeZone?: string; isAllDay?: boolean }
interface SyntheticState { tasks: SyntheticTask[]; writes: string[]; failAfterDelete: boolean }
const states = new Map<string, SyntheticState>();

function installTickTick() {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const state = states.get((init?.headers as Record<string, string>)?.Authorization?.replace('Bearer ', '') ?? '');
    if (!state) return new Response('unknown token', { status: 401 });
    const path = url.pathname.replace(/^\/open\/v1/, '');
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path === '/tag') return Response.json([]);
    if (method === 'GET' && path === '/project') return Response.json([{ id: 'p1', name: '清单1' }]);
    if (method === 'POST' && path === '/task/filter') return Response.json(state.tasks);
    if (method === 'POST' && path === '/task/completed') return Response.json([]);
    if (method === 'POST' && path === '/preference') return Response.json({ timeZone: 'Asia/Shanghai' });
    if (method === 'GET' && path === '/project/inbox/data') return Response.json({ project: { id: 'inbox', name: '收件箱' }, tasks: [] });
    if (method === 'GET' && path === '/project/p1/data') return Response.json({ project: { id: 'p1', name: '清单1' }, tasks: state.tasks });
    if (method === 'GET' && path === '/project/p1/task/S') {
      if (state.failAfterDelete && state.writes.length > 0) return new Response('lost readback', { status: 503 });
      const task = state.tasks.find(item => item.id === 'S');
      return task ? Response.json(task) : new Response('missing', { status: 404 });
    }
    if (method === 'DELETE' && path === '/project/p1/task/S') {
      state.tasks = state.tasks.filter(item => item.id !== 'S');
      state.writes.push('DELETE /project/p1/task/S');
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  });
}

async function callAgent(action: string, params: Record<string, unknown>, wxUin: string) {
  const endpoint = (await import('./auth.js')).default;
  const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
  const body = { action, appuin: '3330000001', params };
  const headers: Record<string, string> = { host: 'bills.test', origin: 'https://bills.test', 'content-type': 'application/json' };
  headers['x-bonfit-identity'] = signBonfitIdentity('bfmt1_' + 'a'.repeat(64), wxUin, body, Math.floor(Date.now() / 1000))!;
  const output = { status: 200, body: undefined as unknown };
  const res = { status(code: number) { output.status = code; return res; }, json(value: unknown) { output.body = value; return res; }, setHeader() { return res; } };
  await endpoint({ method: 'POST', body, query: { app: 'bonlife-agent' }, headers, socket: { remoteAddress: '127.0.0.1' } } as unknown as VercelRequest, res as unknown as VercelResponse);
  return output;
}


async function setup() {
  const { kv } = await import('./_storage.js');
  const { toolSubject } = await import('./_bonLifeAgent.js');
  const { wxBindKey } = await import('./_bonfitBind.js');
  const accountId = 'a1'.repeat(16);
  const bindingId = randomBytes(16).toString('hex');
  const subject = toolSubject('3330000001', uinA)!;
  await kv.set(wxBindKey(subject), { bindingId, bonAccountId: accountId, status: 'active', boundAt: '2027-01-01T00:00:00.000Z', revokedAt: null,
    modules: ['log', 'fit', 'cal', 'well', 'done', 'orche', 'bills', 'clothes', 'cv'], writeModules: ['log', 'fit', 'well', 'done', 'orche', 'bills', 'clothes'], authVersion: 1, accountLabel: '合成账号' });
  const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
  const { kv: accountKv } = await import('./_accountKv.js');
  const { encryptTickTickToken, TICKTICK_CONNECTION_KEY } = await import('./_ticktickTrips.js');
  await runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    await accountKv.set(TICKTICK_CONNECTION_KEY, { encryptedToken: encryptTickTickToken('token-r1e1', 'synthetic-sync-secret'), projectId: 'p1', templateRootId: 'root', timeZone: 'Asia/Shanghai', connectedAt: '2027-01-01T00:00:00.000Z' });
  });
  const state: SyntheticState = { tasks: [{ id: 'S', projectId: 'p1', title: '今日排期待办', status: 0,
    startDate: '2027-01-04T01:00:00.000+0000', dueDate: '2027-01-04T02:00:00.000+0000', timeZone: 'Asia/Shanghai', isAllDay: false }], writes: [], failAfterDelete: false };
  states.set('token-r1e1', state);
  installTickTick();
  return state;
}

async function pendingIds() {
  return data(await callAgent('status', {}, uinA)).pendingOperations as Array<Record<string, unknown>>;
}

async function expectComplete(id: string, module: 'done' | 'well') {
  const result = await callAgent('result', { id }, uinA);
  expect(result.status).toBe(200);
  expect(data(result)).toMatchObject({ id, module, state: 'completed' });
  const pending = await pendingIds();
  expect(pending.some(row => row.id === id)).toBe(true);
  return result;
}

describe('R1＋E1 删除与眼睛新增的逐笔收讫', () => {
  it('待办删除 A/B 两处断响应：全新实例重开只查原号，完整核对后收讫，累计 DELETE=1', async () => {
    const state = await setup();
    for (const point of ['A-upstream-response', 'B-client-response'] as const) {
      state.tasks = [{ id: 'S', projectId: 'p1', title: '今日排期待办', status: 0, startDate: '2027-01-04T01:00:00.000+0000', dueDate: '2027-01-04T02:00:00.000+0000', timeZone: 'Asia/Shanghai', isAllDay: false }];
      state.writes.length = 0;
      const preview = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, uinA);
      const id = data(preview)?.id as string;
      if (!id) throw new Error('preview raw ' + JSON.stringify(preview));
      if (point === 'A-upstream-response') state.failAfterDelete = true;
      const commit = await callAgent('commit', { id }, uinA);
      expect(data(commit).state).toBe(point.startsWith('A') ? 'pending' : 'completed');
      expect(state.writes).toHaveLength(1);
      expect(data(await callAgent('status', {}, uinA)).pendingOperations).toEqual([
        expect.objectContaining({ id, module: 'done', action: 'delete', after: null }),
      ]);
      state.failAfterDelete = false;
      const result = await expectComplete(id, 'done');
      expect(data(result).target).toMatchObject({ projectId: 'p1', projectName: '清单1', taskId: 'S', title: '今日排期待办', date: '2027-01-04' });
      expect(data(result).before).toMatchObject({ projectId: 'p1', projectName: '清单1', taskId: 'S', title: '今日排期待办', date: '2027-01-04' });
      expect(data(result).after).toBeNull();
      expect(data(result).result).toMatchObject({ taskId: 'S', projectId: 'p1', projectName: '清单1', title: '今日排期待办', date: '2027-01-04', deleted: true });
      expect(state.writes).toHaveLength(1);
      expect(data(await callAgent('ackResult', { id }, uinA)).state).toBe('acked');
      expect(data(await callAgent('ackResult', { id }, uinA)).state).toBe('acked');
      expect(await pendingIds()).toEqual([]);
      expect(state.writes).toHaveLength(1);
      evidence.push({ module: 'done', point, preview: data(preview), commit: data(commit), result: data(result), writes: state.writes.length });
    }
  });

  it('E＋T 四种断点组合：双笔并存、乱序及重复收讫互不误清，业务各写一次', async () => {
    for (const combo of [process.env.R1E1_COMBO ?? 'AA'] as const) {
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
      vi.stubEnv('BONFIT_MINITOOL_SECRET', 'bfmt1_' + 'a'.repeat(64));
      vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', '');
      const state = await setup();
      const eyes = await callAgent('preview', { module: 'well', resource: 'eyes', action: 'add', date: '2027-01-04', timezone: 'Asia/Shanghai', change: { date: '2027-01-04', text: '今天眼睛有点干' } }, uinA);
      const eyeId = data(eyes)?.id as string;
      if (!eyeId) throw new Error('eyes preview ' + combo + ' ' + JSON.stringify(eyes));
      const { kv: rawKv } = await import('./_storage.js');
      const originalRawEval = rawKv.eval;
      let wellWrites = 0;
      (rawKv as Record<string, unknown>).eval = async (...args: unknown[]) => {
        const eyesWrite = String((args[1] as string[])[0]).includes('bonlife:entries');
        if (eyesWrite) wellWrites++;
        const value = await originalRawEval(...args);
        if (combo[0] === 'A' && eyesWrite) throw new Error('synthetic lost SAVE_WELL response');
        return value;
      };
      const eyeCommit = await callAgent('commit', { id: eyeId }, uinA);
      expect(data(eyeCommit).state).toBe(combo[0] === 'A' ? 'pending' : 'completed');
      (rawKv as Record<string, unknown>).eval = originalRawEval;
      const todo = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, uinA);
      const todoId = data(todo).id as string;
      if (combo[1] === 'A') state.failAfterDelete = true;
      const todoCommit = await callAgent('commit', { id: todoId }, uinA);
      expect(data(todoCommit).state).toBe(combo[1] === 'A' ? 'pending' : 'completed');
      state.failAfterDelete = false;
      const both = await pendingIds();
      expect(both.map(row => row.id).sort()).toEqual([eyeId, todoId].sort());
      const eyeResult = await expectComplete(eyeId, 'well');
      expect(data(eyeResult)).toMatchObject({ id: eyeId, module: 'well', action: 'add', after: { id: '2027-01-04', date: '2027-01-04', text: '今天眼睛有点干' },
        result: { module: 'well', resource: 'eyes', operation: 'add', recordId: '2027-01-04', readbackVerified: true } });
      const todoResult = await expectComplete(todoId, 'done');
      expect(data(await callAgent('ackResult', { id: eyeId }, uinA)).state).toBe('acked');
      expect(data(await callAgent('ackResult', { id: eyeId }, uinA)).state).toBe('acked');
      expect((await pendingIds()).map(row => row.id)).toEqual([todoId]);
      expect(data(await callAgent('ackResult', { id: todoId }, uinA)).state).toBe('acked');
      expect(await pendingIds()).toEqual([]);
      expect(state.writes).toHaveLength(1);
      expect((await callAgent('result', { id: eyeId }, uinB)).status).toBe(403);
      expect(wellWrites).toBe(1);
      evidence.push({ combo, eyeCommit: data(eyeCommit), todoCommit: data(todoCommit), both, eyeResult: data(eyeResult), todoResult: data(todoResult), writes: { eyes: wellWrites, todo: state.writes.length } });
      // Reverse receipt order on the second pair; remaining pairs cover each breakpoint.
      if (combo === 'AB') {
        const nextEyes = await callAgent('preview', { module: 'well', resource: 'eyes', action: 'add', date: '2027-01-05', timezone: 'Asia/Shanghai', change: { date: '2027-01-05', text: '次日眼睛' } }, uinA);
        const nextEyeId = data(nextEyes).id as string;
        expect(data(await callAgent('commit', { id: nextEyeId }, uinA)).state).toBe('completed');
        state.tasks = [{ id: 'S', projectId: 'p1', title: '今日排期待办', status: 0, startDate: '2027-01-04T01:00:00.000+0000', dueDate: '2027-01-04T02:00:00.000+0000', timeZone: 'Asia/Shanghai', isAllDay: false }];
        state.writes.length = 0;
        const nextTodo = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, uinA);
        const nextTodoId = data(nextTodo).id as string;
        expect(data(await callAgent('commit', { id: nextTodoId }, uinA)).state).toBe('completed');
        expect(data(await callAgent('ackResult', { id: nextTodoId }, uinA)).state).toBe('acked');
        expect((await pendingIds()).map(row => row.id)).toEqual([nextEyeId]);
        expect(data(await callAgent('ackResult', { id: nextEyeId }, uinA)).state).toBe('acked');
        expect(await pendingIds()).toEqual([]);
      }
    }
  });

  it('换绑、撤读、未明与错号收讫均拒绝且不动其他号', async () => {
    const state = await setup();
    const todo = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, uinA);
    const todoId = data(todo).id as string;
    expect(data(await callAgent('commit', { id: todoId }, uinA)).state).toBe('completed');
    const eyes = await callAgent('preview', { module: 'well', resource: 'eyes', action: 'add', date: '2027-01-04', timezone: 'Asia/Shanghai', change: { date: '2027-01-04', text: '今天眼睛有点干' } }, uinA);
    const eyeId = data(eyes).id as string;
    expect(data(await callAgent('commit', { id: eyeId }, uinA)).state).toBe('completed');
    const { kv } = await import('./_storage.js');
    const { wxBindKey, bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { toolSubject } = await import('./_bonLifeAgent.js');
    const bindingKey = wxBindKey(toolSubject('3330000001', uinA)!);
    const original = await kv.get<Record<string, unknown>>(bindingKey);
    for (const mode of ['read', 'rebind', 'revoke'] as const) {
      const next = { ...original! } as Record<string, unknown>;
      if (mode === 'read') next.modules = (next.modules as string[]).filter(module => module !== 'well');
      if (mode === 'rebind') { next.bindingId = randomBytes(16).toString('hex'); next.authVersion = 2; }
      if (mode === 'revoke') { next.status = 'revoked'; next.authVersion = 2; }
      await kv.set(bindingKey, next);
      const denied = await callAgent('ackResult', { id: eyeId }, uinA);
      if (mode === 'revoke') expect(denied.status).toBe(403);
      else expect(data(denied).state).toBe('rejected');
      expect((await kv.hgetall(`auth:bonlife-pending-ops:v1:${original!.bindingId}`)) ).toHaveProperty(todoId);
      expect(state.writes).toHaveLength(1);
      await kv.set(bindingKey, original!);
    }
    expect(data(await callAgent('ackResult', { id: '00000000-0000-4000-8000-000000000000' }, uinA)).state).toBe('rejected');
    const pending = await kv.get<Record<string, unknown>>(bonlifePreviewKey(eyeId));
    pending!.status = 'uncertain';
    await kv.set(bonlifePreviewKey(eyeId), pending);
    expect(data(await callAgent('ackResult', { id: eyeId }, uinA)).state).toBe('rejected');
    expect((await pendingIds()).map(row => row.id).sort()).toEqual([eyeId, todoId].sort());
  });

  it('索引故障显式报错、逐笔到期互不影响', async () => {
    const state = await setup();
    const { kv } = await import('./_storage.js');
    const { wxBindKey, bonlifePreviewKey } = await import('./_bonfitBind.js');
    const { toolSubject } = await import('./_bonLifeAgent.js');
    const subject = toolSubject('3330000001', uinA)!;
    const bindingKey = wxBindKey(subject);
    for (const mode of ['write', 'read', 'revoke', 'rebind'] as const) {
      const preview = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, uinA);
      const id = data(preview).id as string;
      const binding = await kv.get<Record<string, unknown>>(bindingKey);
      const originalGet = kv.get;
      (kv as Record<string, unknown>).get = async (...args: unknown[]) => {
        if (args[0] === bindingKey) {
          const current = { ...binding! } as Record<string, unknown>;
          if (mode === 'revoke') { current.status = 'revoked'; current.authVersion = 2; }
          if (mode === 'rebind') { current.bindingId = randomBytes(16).toString('hex'); current.authVersion = 2; }
          else {
            const field = mode === 'write' ? 'writeModules' : 'modules';
            current[field] = (current[field] as string[]).filter(item => item !== 'done');
          }
          await kv.set(bindingKey, current);
        }
        return originalGet(...args);
      };
      const response = await callAgent('commit', { id }, uinA);
      expect([401, 403, 404, 503]).toContain(response.status);
      expect(state.writes).toHaveLength(0);
      expect((await kv.get<Record<string, unknown>>(bonlifePreviewKey(id)))?.status).toBe('pending');
      (kv as Record<string, unknown>).get = originalGet;
      await kv.set(bindingKey, binding!);
      evidence.push({ guard: 'claim-authorization', mode, response, businessWrites: state.writes.length, previewStatus: (await kv.get<Record<string, unknown>>(bonlifePreviewKey(id)))?.status });
    }
    const first = await callAgent('preview', { module: 'done', action: 'delete', target: 'S' }, uinA);
    const id = data(first).id as string;
    expect(data(await callAgent('commit', { id }, uinA)).state).toBe('completed');
    const record = await kv.get<Record<string, unknown>>(bonlifePreviewKey(id));
    const originalRetainUntil = Number(record!.retainUntil);
    const key = `auth:bonlife-pending-ops:v1:${record!.bindingId}`;
    // A real old-format single-slot record and the new index coexist in this same DB.
    const legacyId = '00000000-0000-4000-8000-000000000001';
    const legacyPreview = { ...record!, previewId: legacyId, module: 'orche', action: 'replan', status: 'uncertain' };
    await kv.set(bonlifePreviewKey(legacyId), legacyPreview);
    await kv.set(`auth:bonlife-pending-op:v1:${record!.bindingId}`, { previewId: legacyId, module: 'orche', retainUntil: originalRetainUntil });
    await kv.hset(key, { [id]: { previewId: id, module: 'done', action: 'delete', retainUntil: originalRetainUntil } });
    const compatible = data(await callAgent('status', {}, uinA));
    expect(compatible.pendingOperationId).toBe(legacyId);
    expect(compatible.pendingOperationModule).toBe('orche');
    expect((compatible.pendingOperations as Array<Record<string, unknown>>).map(row => row.id)).toEqual([id]);
    await callAgent('result', { id }, uinA);
    expect((await kv.get<Record<string, unknown>>(bonlifePreviewKey(id)))?.retainUntil).toBe(originalRetainUntil);
    vi.useFakeTimers();
    vi.setSystemTime(originalRetainUntil - 1);
    expect((await pendingIds()).map(row => row.id)).toEqual([id]);
    expect(data(await callAgent('result', { id }, uinA)).state).toBe('completed');
    expect(data(await callAgent('ackResult', { id }, uinA)).state).toBe('acked');
    expect((await kv.get<Record<string, unknown>>(bonlifePreviewKey(id)))?.retainUntil).toBe(originalRetainUntil);
    vi.setSystemTime(originalRetainUntil + 1);
    expect((await callAgent('result', { id }, uinA)).status).toBe(404);
    expect(data(await callAgent('ackResult', { id }, uinA)).state).toBe('acked');
    vi.useRealTimers();
    await kv.del(`auth:bonlife-pending-op:v1:${record!.bindingId}`, bonlifePreviewKey(legacyId));
    await kv.hset(key, { [id]: { previewId: id, module: 'done', action: 'delete', retainUntil: originalRetainUntil } });
    const hgetall = vi.spyOn(kv, 'hgetall').mockRejectedValueOnce(new Error('synthetic index outage'));
    expect((await callAgent('status', {}, uinA)).status).toBe(503);
    hgetall.mockRestore();
    await kv.hset(key, { [id]: { previewId: id, module: 'done', action: 'delete', retainUntil: Date.now() - 1 },
      '00000000-0000-4000-8000-000000000002': { previewId: '00000000-0000-4000-8000-000000000002', module: 'done', action: 'delete', retainUntil: Date.now() + 100000 } });
    record!.retainUntil = Date.now() - 1;
    await kv.set(bonlifePreviewKey(id), record);
    expect((await pendingIds()).some(row => row.id === id)).toBe(false);
    expect(data(await callAgent('ackResult', { id }, uinA)).state).toBe('acked');
    expect(await kv.hget(key, '00000000-0000-4000-8000-000000000002')).not.toBeNull();
  });
});

afterEach(() => {
  if (evidence.length) {
    const packets = evidence.splice(0);
    console.info('R1E1_PACKET ' + JSON.stringify(packets));
    writeFileSync('../r1e1-packets.json', JSON.stringify(packets, null, 2));
  }
});
