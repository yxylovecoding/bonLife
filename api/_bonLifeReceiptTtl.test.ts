import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { initializeTursoSchema } from './_tursoSchema.js';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));

// Fixed-clock receipt retention proof. All data and clocks are synthetic.
vi.mock('./_personalConfirmation.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./_personalConfirmation.js');
  return { ...actual, verifyPersonalConfirmation: () => ({ ok: true }) };
});

const evidence: Array<Record<string, unknown>> = [];
let client: Client;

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
  vi.stubEnv('BONFIT_MINITOOL_SECRET', 'bfmt1_' + 'a'.repeat(64));
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', '');
  vi.useFakeTimers();
});
afterEach(() => { client.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

async function setup() {
  const { randomBytes } = await import('node:crypto');
  const { kv } = await import('./_storage.js');
  const { toolSubject } = await import('./_bonLifeAgent.js');
  const { wxBindKey } = await import('./_bonfitBind.js');
  const accountId = 'a1'.repeat(16);
  const bindingId = randomBytes(16).toString('hex');
  const uin = '100000000000000042';
  const subject = toolSubject('3330000001', uin)!;
  await kv.set(wxBindKey(subject), { bindingId, bonAccountId: accountId, status: 'active', boundAt: '2027-01-01T00:00:00.000Z', revokedAt: null,
    modules: ['well', 'done'], writeModules: ['well', 'done'], authVersion: 1, accountLabel: '合成账号' });
  const { runAccountRequest, authorizeAccountScope } = await import('./_accountScope.js');
  const { kv: accountKv } = await import('./_accountKv.js');
  const { encryptTickTickToken, TICKTICK_CONNECTION_KEY } = await import('./_ticktickTrips.js');
  await runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    await accountKv.set(TICKTICK_CONNECTION_KEY, { encryptedToken: encryptTickTickToken('ttl-token', 'synthetic-sync-secret'), projectId: 'p1', timeZone: 'Asia/Shanghai' });
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/open\/v1/, '');
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path === '/project') return Response.json([{ id: 'p1', name: '清单1' }]);
    if (method === 'GET' && path === '/project/inbox/data') return Response.json({ project: { id: 'inbox', name: '收件箱' }, tasks: [] });
    if (method === 'GET' && path === '/project/p1/data') return Response.json({ project: { id: 'p1', name: '清单1' }, tasks: [] });
    if (method === 'POST' && path === '/task/filter') return Response.json([]);
    if (method === 'POST' && path === '/task/completed') return Response.json([]);
    if (method === 'POST' && path === '/preference') return Response.json({ timeZone: 'Asia/Shanghai' });
    if (method === 'GET' && path === '/project/p1/task/S') return new Response('missing', { status: 404 });
    if (method === 'DELETE' && path === '/project/p1/task/S') return new Response(null, { status: 204 });
    return new Response('not found', { status: 404 });
  });
  return { accountId, bindingId, subject, uin };
}

async function seedOperation(uin: string, module: 'done' | 'well', bindingId: string, retainUntil: number) {
  const { bonlifePreviewKey } = await import('./_bonfitBind.js');
  const { kv } = await import('./_storage.js');
  const id = module === 'done' ? '00000000-0000-4000-8000-000000000010' : '00000000-0000-4000-8000-000000000020';
  const date = '2027-01-04';
  const target = module === 'done' ? { projectId: 'p1', projectName: '清单1', taskId: 'S', title: '删除项', date } : { projectId: date, projectName: '眼睛', resource: 'eyes', date, title: '眼睛' };
  const record = {
    previewId: id, kind: 'action', subject: `mt:3330000001:${uin}`, appuin: '3330000001', wxUin: uin, bonAccountId: 'a1'.repeat(16),
    bindingId, authVersion: 1, module, action: module === 'done' ? 'delete' : 'add', target,
    changes: module === 'done' ? { taskId: 'S' } : { resource: 'eyes', recordId: date, date, fields: { text: '今天眼睛有点干' } },
    before: module === 'done' ? { taskId: 'S', projectId: 'p1', projectName: '清单1', title: '删除项', date } : null,
    after: module === 'done' ? null : { id: date, date, text: '今天眼睛有点干' },
    external: {}, connectionId: '', status: 'done', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
    expiresAt: retainUntil - 6_000_000, retainUntil,
    result: module === 'done' ? { taskId: 'S', projectId: 'p1', projectName: '清单1', deleted: true } : { recordId: date, operation: 'add', module: 'well', resource: 'eyes', record: { id: date, date, text: '今天眼睛有点干' }, readback: { id: date, date, text: '今天眼睛有点干' }, readbackVerified: true },
  };
  await kv.set(bonlifePreviewKey(id), record, { px: Math.max(1, retainUntil - Date.now()) });
  await kv.hset(`auth:bonlife-pending-ops:v1:${bindingId}`, { [id]: { previewId: id, module, action: record.action, retainUntil } });
  await client.execute('UPDATE storage_keys SET expires_at=? WHERE key=?', [retainUntil, `auth:bonlife-pending-ops:v1:${bindingId}`]);
  return { id, key: bonlifePreviewKey(id), record };
}

async function expiryRows(keys: string[]) {
  const rows = await client.execute(`SELECT key,expires_at FROM storage_keys WHERE key IN (${keys.map(() => '?').join(',')}) ORDER BY key`, keys);
  return rows.rows;
}

describe('R1＋E1 固定时钟保留期', () => {
  it('E＋T 临界前/恰到期/到期后，索引、预览与防重记录期限均不被收讫改写', async () => {
    const created = Date.parse('2027-01-01T00:00:00.000Z');
    const retainUntil = created + 7 * 86_400_000;
    vi.setSystemTime(created);
    const { bindingId, uin } = await setup();
    const todo = await seedOperation(uin, 'done', bindingId, retainUntil);
    const eye = await seedOperation(uin, 'well', bindingId, retainUntil);
    const indexKey = `auth:bonlife-pending-ops:v1:${bindingId}`;
    const receiptKey = `auth:bonlife-receipt:v1:${bindingId}:${todo.id}`;
    const { kv } = await import('./_storage.js');
    const { bonlifeStatus, bonlifeResult, bonlifeAckResult } = await import('./_bonLifeAgent.js');
    const { toolSubject } = await import('./_bonLifeAgent.js');
    const subject = toolSubject('3330000001', uin)!;
    const receiptScope = dataValue(await bonlifeStatus(subject, uin)).scope as string;
    await kv.set(receiptKey, receiptScope, { ex: 7 * 86_400 });
    const before = await expiryRows([indexKey, todo.key, eye.key, receiptKey]);
    vi.setSystemTime(retainUntil - 1);
    const statusBefore = await bonlifeStatus(subject, uin);
    const resultBefore = await bonlifeResult(subject, { id: todo.id });
    console.info('TTL_AFTER_RESULT', JSON.stringify(await expiryRows([indexKey, todo.key, eye.key, receiptKey])));
    const ack1 = await bonlifeAckResult(subject, { id: todo.id });
    console.info('TTL_AFTER_ACK1', JSON.stringify(await expiryRows([indexKey, todo.key, eye.key, receiptKey])));
    const ack2 = await bonlifeAckResult(subject, { id: todo.id });
    console.info('TTL_AFTER_ACK2', JSON.stringify(await expiryRows([indexKey, todo.key, eye.key, receiptKey])));
    const afterFirst = await expiryRows([indexKey, todo.key, eye.key, receiptKey]);
    expect(ack1.body).toMatchObject({ data: { id: todo.id, state: 'acked' } });
    expect(ack2.body).toMatchObject({ data: { id: todo.id, state: 'acked' } });
    expect(afterFirst).toEqual(before);
    expect((await kv.hget(indexKey, eye.id))).not.toBeNull();
    expect(dataValue(resultBefore)).toMatchObject({ id: todo.id, state: 'completed' });
    evidence.push({ phase: 'before-expiry', status: statusBefore.body, result: resultBefore.body, ack1: ack1.body, ack2: ack2.body, before, after: afterFirst, businessWrites: 0 });

    vi.setSystemTime(retainUntil);
    const statusAt = await bonlifeStatus(subject, uin);
    const resultAt = await bonlifeResult(subject, { id: eye.id });
    const ackAt = await bonlifeAckResult(subject, { id: eye.id });
    const afterAt = await expiryRows([indexKey, todo.key, eye.key, receiptKey]);
    expect(resultAt.status).toBe(404);
    expect(dataValue(ackAt)).toMatchObject({ id: eye.id, state: 'rejected' });
    expect(afterAt).toEqual(before);
    expect((await kv.hget(indexKey, eye.id))).toBeNull();
    evidence.push({ phase: 'at-expiry', status: statusAt.body, result: resultAt.body, ack: ackAt.body, before, after: afterAt, businessWrites: 0 });

    vi.setSystemTime(retainUntil + 1);
    const statusAfter = await bonlifeStatus(subject, uin);
    const resultAfter = await bonlifeResult(subject, { id: eye.id });
    const ackAfter = await bonlifeAckResult(subject, { id: eye.id });
    const ackRepeated = await bonlifeAckResult(subject, { id: todo.id });
    console.info('TTL_RECEIPT_VALUES', JSON.stringify({ scope: receiptScope, stored: await kv.get(receiptKey), history: await kv.hgetall(`auth:bonlife-receipt-history:v1:${bindingId}`), ackRepeated, allKeys: (await client.execute('SELECT key FROM storage_keys')).rows }));
    const afterAll = await expiryRows([indexKey, todo.key, eye.key, receiptKey]);
    expect(resultAfter.status).toBe(404);
    expect(dataValue(ackAfter)).toMatchObject({ id: eye.id, state: 'rejected' });
    expect(dataValue(ackRepeated)).toMatchObject({ id: todo.id, state: 'rejected' });
    expect(afterAll).toEqual(before);
    expect((await kv.hget(indexKey, eye.id))).toBeNull();
    evidence.push({ phase: 'after-expiry', status: statusAfter.body, result: resultAfter.body, ack: ackAfter.body, repeatedAck: ackRepeated.body, before, after: afterAll, businessWrites: 0 });
    console.info('R1E1_TTL_PACKET ' + JSON.stringify(evidence));
  });
});

function dataValue(response: { body: unknown }) {
  return (response.body as { data: Record<string, unknown> }).data;
}
