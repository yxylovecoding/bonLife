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

async function callAgent(endpoint: (req: VercelRequest, res: VercelResponse, wxUin: string) => Promise<unknown>, req: VercelRequest, wxUin: string) {
  const { res, result } = response();
  await endpoint(req, res, wxUin);
  return result;
}

async function load() {
  const storage = await import('./_storage.js');
  const auth = (await import('./auth.js')).default;
  const bind = (await import('./_bonfitBindRoute.js')).default;
  const agentRoute = await import('./_bonfitAgentRoute.js');
  const core = await import('./_bonfitBind.js');
  return { kv: storage.kv, auth, bind, agent: agentRoute.default, handle: agentRoute.handleBonfitAgent, ...core };
}

async function seed(kv: Awaited<ReturnType<typeof load>>['kv'], user = account('bon-user')) {
  const token = randomBytes(32).toString('hex');
  await kv.set(`auth:account:v2:${createHash('sha256').update(user.username).digest('hex')}`, user);
  await kv.set(`auth:session:${createHash('sha256').update(token).digest('hex')}`, {
    kind: 'account', accountId: user.accountId, username: user.username, version: version(user),
    expiresAt: Date.now() + 86_400_000,
  });
  return { user, cookie: `bonbills-session=${token}` };
}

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
  vi.stubEnv('SYNC_SECRET', '');
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', '');
  vi.stubEnv('BONFIT_READONLY_SECRET', '');
  vi.stubEnv('BONFIT_READONLY_WX_UIN', '');
  vi.stubEnv('BONFIT_MINITOOL_SECRET', '');
  vi.stubEnv('RENDER', '');
});

afterEach(() => {
  client.close();
  vi.unstubAllEnvs();
});

describe('BonFit 微信绑定', () => {
  it('未登录、跨站和错误方法不能签发或列出绑定', async () => {
    const { bind } = await load();
    expect((await call(bind, request('GET', undefined, { cookie: '' }))).status).toBe(401);
    expect((await call(bind, request('POST', { action: 'issue' }, { origin: 'https://evil.test' }))).status).toBe(403);
    const method = await call(bind, request('DELETE'));
    expect(method.status).toBe(405);
    expect(method.headers.Allow).toBe('GET, POST');
  });

  it('登录后签发一次性绑定码，库存只有哈希', async () => {
    const api = await load();
    const { user, cookie } = await seed(api.kv);
    const issued = await call(api.auth, request('POST', { action: 'issue' }, { cookie }, { app: 'bonfit-bind' }));
    expect(issued.status).toBe(200);
    const body = issued.body as { code: string; expiresAt: string };
    expect(body.code).toMatch(/^[a-f0-9]{32}$/);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(500_000);
    const stored = await api.kv.get(api.bindCodeKey(body.code));
    expect(stored).toMatchObject({ bonAccountId: user.accountId });
    const saved = await client.execute('SELECT key, value FROM storage_keys');
    const packed = JSON.stringify(saved.rows);
    expect(packed).not.toContain(body.code);
    expect(packed).toContain(api.bindCodeKey(body.code));
    const listed = await call(api.bind, request('GET', undefined, { cookie }));
    expect(listed.body).toEqual({ bindings: [] });
  });

  it('服务身份未配置时拒绝消费，即使请求体带 wx_uin 和会话', async () => {
    const api = await load();
    const { cookie } = await seed(api.kv);
    const issued = await call(api.bind, request('POST', { action: 'issue' }, { cookie }));
    const code = (issued.body as { code: string }).code;
    const rejected = await call(api.agent, request('POST', { action: 'consume-bind', code, wx_uin: uinA }, { cookie, authorization: 'Bearer legacy-secret' }, { wx_uin: uinB }));
    expect(rejected.status).toBe(401);
    expect(rejected.body).toEqual({ error: '服务身份未配置' });
    expect(JSON.stringify(rejected.body)).not.toContain(uinA);
    expect(await api.kv.get(api.bindCodeKey(code))).toMatchObject({ bonAccountId: expect.any(String) });
    expect((await call(api.auth, request('GET', undefined, {}, { app: 'bonfit-agent' }))).status).toBe(405);
  });

  it('只接受验票后的服务身份，不采用请求体、查询或 Cookie 里的 uin', async () => {
    const secret = 'synthetic-bonfit-identity-secret-32b';
    vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
    vi.stubEnv('SYNC_SECRET', 'legacy-secret');
    const api = await load();
    const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
    const { user, cookie } = await seed(api.kv);
    const code = ((await call(api.bind, request('POST', { action: 'issue' }, { cookie }))).body as { code: string }).code;
    const now = Math.floor(Date.now() / 1000);
    const body = { action: 'consume-bind', code };
    const token = signBonfitIdentity(secret, uinA, body, now);
    const accepted = await call(api.agent, request('POST', body, {
      cookie, authorization: 'Bearer legacy-secret', 'x-bonfit-identity': token!,
    }, { wx_uin: uinB }));
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ bound: true });
    expect(JSON.stringify(accepted.body)).not.toContain(uinA);
    expect(JSON.stringify(accepted.body)).not.toContain(secret);
    expect(await api.kv.get(api.wxBindKey(uinA))).toMatchObject({ bonAccountId: user.accountId, status: 'active' });
    expect(await api.kv.get(api.wxBindKey(uinB))).toBeNull();

    const other = ((await call(api.bind, request('POST', { action: 'issue' }, { cookie }))).body as { code: string }).code;
    const forgedBody = { action: 'consume-bind', code: other, wx_uin: uinB };
    const forged = await call(api.agent, request('POST', forgedBody, {
      'x-bonfit-identity': signBonfitIdentity(secret, uinA, { action: 'consume-bind', code: other }, now)!,
    }));
    expect(forged.status).toBe(401);
    expect(forged.body).toEqual({ error: '服务身份无效' });
    expect(await api.kv.get(api.bindCodeKey(other))).toMatchObject({ bonAccountId: user.accountId });

    const raw = `{"action":"consume-bind","code":"${other}"}`;
    const fromRaw = await call(api.agent, request('POST', raw, {
      'x-bonfit-identity': signBonfitIdentity(secret, uinB, raw, now)!,
    }, { uin: uinA }));
    expect(fromRaw.status).toBe(200);
    expect(await api.kv.get(api.wxBindKey(uinB))).toMatchObject({ status: 'active' });
    expect((await call(api.agent, request('POST', { action: 'revoke-self' }, {
      'x-bonfit-identity': signBonfitIdentity(secret, uinA, { action: 'revoke-self' }, now - 121)!,
    }))).body).toEqual({ error: '服务身份无效' });
    expect((await api.kv.get(api.wxBindKey(uinA)) as { status: string }).status).toBe('active');
  });

  it('可信 uin 消费绑定码后可列出摘要，不能从响应看到 uin', async () => {
    const api = await load();
    const { user, cookie } = await seed(api.kv);
    const code = (await call(api.bind, request('POST', { action: 'issue' }, { cookie }))).body as { code: string };
    const bound = await callAgent(api.handle, request('POST', { action: 'consume-bind', code: code.code }), uinA);
    expect(bound.status).toBe(200);
    expect(bound.body).toEqual({ bound: true });
    const listed = await call(api.bind, request('GET', undefined, { cookie }));
    const bindings = (listed.body as { bindings: Array<Record<string, string>> }).bindings;
    expect(bindings).toHaveLength(1);
    expect(Object.keys(bindings[0]).sort()).toEqual(['bindingId', 'boundAt', 'status']);
    expect(bindings[0].status).toBe('active');
    expect(JSON.stringify(listed.body)).not.toContain(uinA);
    expect(await api.kv.get(api.wxBindKey(uinA))).toMatchObject({ bonAccountId: user.accountId, status: 'active', bindingId: bindings[0].bindingId });
    const again = await callAgent(api.handle, request('POST', { action: 'consume-bind', code: code.code }), uinB);
    expect(again.status).toBe(400);
  });

  it('已生效的 uin 不消费新绑定码，撤销后另一个账号才能绑上', async () => {
    const api = await load();
    const first = await seed(api.kv, account('first-user'));
    const second = await seed(api.kv, account('second-user'));
    const firstCode = ((await call(api.bind, request('POST', { action: 'issue' }, { cookie: first.cookie }))).body as { code: string }).code;
    const secondCode = ((await call(api.bind, request('POST', { action: 'issue' }, { cookie: second.cookie }))).body as { code: string }).code;
    expect((await callAgent(api.handle, request('POST', { action: 'consume-bind', code: firstCode }), uinA)).status).toBe(200);
    const conflict = await callAgent(api.handle, request('POST', { action: 'consume-bind', code: secondCode }), uinA);
    expect(conflict.status).toBe(409);
    expect(await api.kv.get(api.bindCodeKey(secondCode))).toMatchObject({ bonAccountId: second.user.accountId });
    expect((await api.kv.get(api.wxBindKey(uinA)) as { bonAccountId: string }).bonAccountId).toBe(first.user.accountId);
    const bindingId = (await api.listBindings(first.user.accountId))[0].bindingId;
    expect((await call(api.bind, request('POST', { action: 'revoke', bindingId }, { cookie: second.cookie }))).status).toBe(404);
    expect((await call(api.bind, request('POST', { action: 'revoke', bindingId }, { cookie: first.cookie }))).body).toEqual({ revoked: true });
    const afterRevoke = (await call(api.bind, request('GET', undefined, { cookie: first.cookie }))).body as { bindings: Array<{ status: string }> };
    expect(afterRevoke.bindings.map(item => item.status)).toEqual(['revoked']);
    expect((await callAgent(api.handle, request('POST', { action: 'consume-bind', code: secondCode }), uinA)).status).toBe(200);
    expect(await api.listBindings(first.user.accountId)).toEqual([]);
    const moved = await api.listBindings(second.user.accountId);
    expect(moved).toMatchObject([{ status: 'active' }]);
    expect(JSON.stringify(moved)).not.toContain(uinA);
  });

  it('同一 Bon 账号可以绑定两个 uin，撤销其中一个不影响另一个', async () => {
    const api = await load();
    const { cookie } = await seed(api.kv);
    const codes = [];
    for (let index = 0; index < 2; index++) {
      codes.push(((await call(api.bind, request('POST', { action: 'issue' }, { cookie }))).body as { code: string }).code);
    }
    expect((await callAgent(api.handle, request('POST', { action: 'consume-bind', code: codes[0] }), uinA)).status).toBe(200);
    expect((await callAgent(api.handle, request('POST', { action: 'consume-bind', code: codes[1] }), uinB)).status).toBe(200);
    const self = await callAgent(api.handle, request('POST', { action: 'revoke-self' }), uinA);
    expect(self.status).toBe(200);
    expect(self.body).toEqual({ revoked: true });
    const listed = (await call(api.bind, request('GET', undefined, { cookie }))).body as { bindings: Array<{ status: string }> };
    expect(listed.bindings.map(item => item.status).sort()).toEqual(['active', 'revoked']);
    expect((await callAgent(api.handle, request('POST', { action: 'revoke-self' }), uinA)).status).toBe(404);
    expect((await api.kv.get(api.wxBindKey(uinB)) as { status: string }).status).toBe('active');
  });

  it('请求体不能提交 uin，过期码和并发消费都只生效一次', async () => {
    const api = await load();
    const { user, cookie } = await seed(api.kv);
    const forged = await callAgent(api.handle, request('POST', { action: 'consume-bind', code: 'a'.repeat(32), wx_uin: uinB }), uinA);
    expect(forged.status).toBe(400);
    const expired = await api.issueBindCode(user.accountId, Date.now() - 601_000);
    expect((await callAgent(api.handle, request('POST', { action: 'consume-bind', code: expired.code }), uinA)).status).toBe(400);
    const code = (await api.issueBindCode(user.accountId)).code;
    const results = await Promise.all([api.consumeBindCode(uinA, code), api.consumeBindCode(uinB, code)]);
    expect(results.filter(result => result === 'bound')).toHaveLength(1);
    expect(await api.listBindings(user.accountId)).toHaveLength(1);
    expect((await call(api.bind, request('POST', { action: 'revoke', bindingId: 'not-a-binding' }, { cookie }))).status).toBe(404);
  });
});

describe('BonFit 运动记录', () => {
  async function bindUser(username: string, wxUin: string) {
    const api = await load();
    const seeded = await seed(api.kv, account(username));
    const code = (await api.issueBindCode(seeded.user.accountId)).code;
    expect(await api.consumeBindCode(wxUin, code)).toBe('bound');
    return { api, ...seeded };
  }

  async function writeTraining(accountId: string) {
    const { authorizeAccountScope, runAccountRequest } = await import('./_accountScope.js');
    const { kv } = await import('./_accountKv.js');
    const { entriesKey, LIFE_SETTINGS_KEY, LIFE_TRAINING_ENTRIES_KEY } = await import('./_bonLife.js');
    await runAccountRequest(async () => {
      authorizeAccountScope(accountId);
      await kv.hset(LIFE_SETTINGS_KEY, { trainingProjects: { revision: 'settings-1', projects: [
        { key: '游泳', name: '游泳', notes: '', rotation: false },
        { key: '瑜伽', name: '瑜伽', notes: '', rotation: false },
      ] } });
      await kv.hset(entriesKey(2026), { 'training:2026-12-02': {
        text: '已有备注', revision: 'rev-1', skin: { note: 'leak-marker' },
        training: { plan: '游泳', effort: 'normal', completed: true, mode: 'manual', projects: ['游泳'] },
      } });
    });
    async function readEntry(field: string) {
      return runAccountRequest(async () => {
        authorizeAccountScope(accountId);
        return kv.hget<Record<string, unknown> | null>(entriesKey(2026), field);
      });
    }
    return { readEntry, entriesKey, mirror: LIFE_TRAINING_ENTRIES_KEY, runAccountRequest, authorizeAccountScope, kv };
  }

  it('授权按微信和工具隔离，不能继承另一个工具或小助理的权限', async () => {
    const api = await load();
    const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
    const key = 'bfmt1_' + randomBytes(32).toString('hex');
    vi.stubEnv('BONFIT_MINITOOL_SECRET', key);
    const a = await seed(api.kv);
    const b = await seed(api.kv, account('another-user'));
    const issue = async (cookie: string) => {
      const issued = await call(api.bind, request('POST', { action: 'issue-minitool' }, { cookie }));
      expect(issued.status).toBe(200);
      return (issued.body as { code: string }).code;
    };
    const send = (uin: string, appuin: string, action = 'connection-status', extra = {}, change = {}) => {
      const body = { action, appuin, ...extra };
      const signature = signBonfitIdentity(key, uin, body, Math.floor(Date.now() / 1000))!;
      return call(api.agent, request('POST', { ...body, ...change }, { 'x-bonfit-identity': signature }));
    };
    const code = await issue(a.cookie);
    expect(await api.consumeBindCode(uinA, code)).toBe('invalid');
    expect(await api.consumeBindCode(uinA, code, Date.now(), 'minitool')).toBe('invalid');
    expect((await send(uinA, '201', 'bind-minitool', { code }, { appuin: '202' })).status).toBe(401);
    expect((await send(uinA, '0')).status).toBe(403);
    const range = { start_date: '2026-12-01', end_date: '2026-12-31' };
    const read = (user: string, tool: string) => send(user, tool, 'query-bonfit', range);
    const library = (user: string, tool: string) => send(user, tool, 'list-bonfit-library');
    expect((await read(uinA, '201')).status).toBe(403);
    expect((await library(uinA, '201')).status).toBe(403);
    expect(await api.kv.get('auth:wx-guest:v1:mt:201:' + uinA)).toBeNull();
    expect((await send(uinA, '201', 'bind-minitool', { code })).status).toBe(200);
    expect((await send(uinB, '201', 'bind-minitool', { code })).status).toBe(400);
    expect((await send(uinA, '201')).body).toEqual({ connected: true, canBind: false, cacheScope: expect.stringMatching(/^bfcs1_[0-9a-f]{64}$/) });
    expect(await api.kv.get(api.wxBindKey(uinA))).toBeNull();
    await writeTraining(a.user.accountId);
    expect((await read(uinA, '201')).body).toMatchObject({ count: 1 });
    expect((await library(uinA, '201')).status).toBe(200);
    expect((await read(uinA, '202')).status).toBe(403);
    expect((await read(uinB, '201')).status).toBe(403);
    expect((await send(uinB, '201', 'bind-minitool', { code: await issue(b.cookie) })).status).toBe(200);
    expect((await read(uinB, '201')).body).toMatchObject({ count: 0 });
    expect((await send(uinA, '202', 'bind-minitool', { code: await issue(a.cookie) })).status).toBe(200);
    expect((await read(uinA, '202')).body).toMatchObject({ count: 1 });
    expect((await send(uinA, '201', 'commit-bonfit-day')).status).toBe(403);
    const first = await api.kv.get<{ bindingId: string }>(api.wxBindKey('mt:201:' + uinA));
    expect(await api.revokeAccountBinding(a.user.accountId, first!.bindingId)).toBe('revoked');
    expect((await read(uinA, '201')).status).toBe(403);
    expect((await library(uinA, '201')).status).toBe(403);
    expect((await read(uinA, '202')).status).toBe(200);
    expect((await read(uinB, '201')).status).toBe(200);
  });

  it('小工具码限指定微信、用途和有效期，只绑定一次且不允许覆盖', async () => {
    const api = await load();
    const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
    const reader = 'bfro1_' + randomBytes(32).toString('hex');
    vi.stubEnv('BONFIT_READONLY_SECRET', reader);
    vi.stubEnv('BONFIT_READONLY_WX_UIN', uinA);
    const { user, cookie } = await seed(api.kv);
    const issue = (extra = {}, session = cookie) => call(api.bind, request('POST', { action: 'issue-minitool', ...extra }, { cookie: session }));
    const send = (code: string, extra = {}, uin = uinA) => {
      const body = { action: 'bind-minitool', code, ...extra };
      const token = signBonfitIdentity(reader, uin, body, Math.floor(Date.now() / 1000))!;
      return call(api.agent, request('POST', body, { 'x-bonfit-identity': token }));
    };
    expect((await issue({}, '')).status).toBe(401);
    expect((await issue({ wx_uin: uinB })).status).toBe(400);
    const issued = await issue();
    expect(issued.status).toBe(200);
    const { code } = issued.body as { code: string };
    expect(code).toMatch(/^[a-f0-9]{32}$/);
    expect(await api.consumeBindCode(uinA, code)).toBe('invalid');
    expect((await send((await api.issueBindCode(user.accountId)).code)).status).toBe(400);
    expect((await send(code, {}, uinB)).status).toBe(401);
    expect((await send(code, { wx_uin: uinB })).status).toBe(403);
    vi.stubEnv('BONFIT_READONLY_WX_UIN', uinB);
    expect((await send(code, {}, uinB)).status).toBe(400);
    vi.stubEnv('BONFIT_READONLY_WX_UIN', uinA);
    const expired = await api.issueBindCode(user.accountId, Date.now() - 610000, uinA);
    expect((await send(expired.code)).status).toBe(400);
    expect(await api.kv.get(api.wxBindKey(uinA))).toBeNull();
    expect((await send(code)).body).toEqual({ bound: true });
    expect((await send(code)).status).toBe(400);
    const other = await api.issueBindCode(account('other').accountId, Date.now(), uinA);
    expect((await send(other.code)).status).toBe(409);
    expect(await api.kv.get(api.wxBindKey(uinA))).toMatchObject({ status: 'active', bonAccountId: user.accountId });
    expect(await api.kv.get(api.wxBindKey(uinB))).toBeNull();
  });

  it('独立只读密钥限指定微信，不能建游客、消费通用码、预览或读取备注', async () => {
    const api = await load();
    const { signBonfitIdentity } = await import('./_bonfitAgentAuth.js');
    const reader = 'bfro1_' + randomBytes(32).toString('hex');
    vi.stubEnv('BONFIT_READONLY_SECRET', reader);
    vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', randomBytes(32).toString('hex'));
    const send = (action: string, more = {}, uin = uinA) => {
      const body = { action, ...more };
      const token = signBonfitIdentity(reader, uin, body, Math.floor(Date.now() / 1000))!;
      return call(api.agent, request('POST', body, { 'x-bonfit-identity': token }));
    };
    expect((await send('connection-status')).status).toBe(401);
    vi.stubEnv('BONFIT_READONLY_WX_UIN', uinA);
    expect((await send('connection-status', {}, uinB)).status).toBe(401);
    expect((await send('connection-status')).body).toEqual({ connected: false, canBind: true });
    const dates = { start_date: '2026-12-01', end_date: '2026-12-31' };
    expect((await send('query-bonfit', dates)).status).toBe(403);
    expect((await send('list-bonfit-library')).status).toBe(403);
    expect(await api.kv.get(api.wxBindKey(uinA))).toBeNull();
    const { user } = await seed(api.kv);
    const { code } = await api.issueBindCode(user.accountId);
    expect((await send('consume-bind', { code })).status).toBe(403);
    expect(await api.consumeBindCode(uinA, code)).toBe('bound');
    await writeTraining(user.accountId);
    expect((await send('connection-status')).body).toEqual({ connected: true, canBind: false });
    const query = await send('query-bonfit', dates);
    expect(query.status).toBe(200);
    expect(query.body).toMatchObject({ count: 1, days: [{ projects: [{ name: '游泳' }] }] });
    expect(JSON.stringify(query.body)).not.toMatch(/note|revision|已有备注|leak-marker/);
    const library = await send('list-bonfit-library');
    expect(library.status).toBe(200);
    expect(JSON.stringify(library.body)).not.toMatch(/gender|notes/);
    for (const action of ['connect-hosted', 'connect-login', 'revoke-self', 'preview-bonfit-day', 'commit-bonfit-day', 'cancel-bonfit-preview', 'other']) {
      expect((await send(action)).status).toBe(403);
    }
    expect((await send('query-bonfit', { ...dates, wx_uin: uinB })).status).toBe(403);
    await api.revokeSelfBinding(uinA);
    expect((await send('query-bonfit', dates)).status).toBe(403);
    expect(await api.kv.get(api.wxBindKey(uinA))).toMatchObject({ status: 'revoked' });
    vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', reader);
    expect((await send('connection-status')).status).toBe(401);
  });

  it('第一次查询开通游客，错误范围和伪造身份不会成功', async () => {
    const api = await load();
    const { user } = await seed(api.kv);
    const before = Number((await client.execute("SELECT COUNT(*) AS n FROM storage_keys WHERE key LIKE 'auth:account:v2:%'")).rows[0].n);
    const unbound = await callAgent(api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-02' }), uinA);
    expect(unbound.status).toBe(200);
    expect(unbound.body).toEqual({ bound: true, days: [], count: 0 });
    expect(JSON.stringify(unbound.body)).not.toContain(uinA);
    const again = await callAgent(api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-02' }), uinA);
    expect(again.body).toEqual({ bound: true, days: [], count: 0 });
    expect(Number((await client.execute("SELECT COUNT(*) AS n FROM storage_keys WHERE key LIKE 'auth:wx-guest:v1:%'")).rows[0].n)).toBe(1);
    expect(Number((await client.execute("SELECT COUNT(*) AS n FROM storage_keys WHERE key LIKE 'auth:account:v2:%'")).rows[0].n)).toBe(before);
    expect(user.accountId).toMatch(/^[a-f0-9]{32}$/);
    expect((await callAgent(api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-03-01', end_date: '2026-04-01' }), uinA)).status).toBe(400);
    expect((await callAgent(api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2027-01-01' }), uinA)).status).toBe(400);
    const forged = await callAgent(api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-02', wx_uin: uinB }), uinA);
    expect(forged.status).toBe(400);
    const closed = await call(api.agent, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-02' }));
    expect(closed.status).toBe(401);
    expect(JSON.stringify(closed.body)).not.toContain(uinA);
  });

  it('31 天查询批量读运动记录，不按天连着读', async () => {
    const { api, user } = await bindUser('span-user', uinA);
    await writeTraining(user.accountId);
    const storage = await import('./_storage.js');
    const hget = vi.spyOn(storage.kv, 'hget');
    const hgetall = vi.spyOn(storage.kv, 'hgetall');
    const queried = await callAgent(api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-31' }), uinA);
    expect(queried.status).toBe(200);
    expect(queried.body).toMatchObject({ bound: true, count: 1, days: [{ date: '2026-12-02', projects: [{ key: '游泳', name: '游泳' }] }] });
    expect(JSON.stringify(queried.body)).not.toContain('leak-marker');
    expect(hgetall).toHaveBeenCalledTimes(2);
    expect(hget.mock.calls.filter((call) => String(call[1]).startsWith('training:'))).toEqual([]);
  });

  it('合并账号内同步完成和手动记录，去重且保留手动备注', async () => {
    const { api, user } = await bindUser('sync-user', uinA);
    const stored = await writeTraining(user.accountId);
    const { CALENDAR_TRAINING_KEY } = await import('./_lifeCalendarTraining.js');
    const { TRAINING_SOURCE_KEY } = await import('./_lifeTraining.js');
    await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      await stored.kv.set(CALENDAR_TRAINING_KEY, { completions: [
        { date: '2026-12-01', project: '私教 First' },
        { date: '2026-12-02', project: '游泳' },
        { date: '2026-12-04', project: '瑜伽' },
      ] });
      await stored.kv.set(TRAINING_SOURCE_KEY, { completions: [
        { date: '2026-12-01', project: '私教' },
        { date: '2026-12-03', project: '跑步' },
      ] });
      await stored.kv.hset(stored.mirror, {
        'training:2026-12-02': {
          text: '索引中的备注', revision: 'indexed-rev',
          training: { plan: '游泳', effort: 'easy', completed: true, mode: 'manual', projects: ['游泳'] },
        },
        'training:2026-12-04': {
          text: '计划备注', revision: 'planned-rev',
          training: { plan: '游泳', effort: 'normal', completed: false, mode: 'auto', projects: ['游泳'] },
        },
      });
    });
    const query = { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-04' };
    expect((await callAgent(api.handle, request('POST', query), uinA)).body).toMatchObject({ bound: true, count: 4, days: [
      { date: '2026-12-01', completed: true, projects: [{ key: '私教', name: '私教' }] },
      { date: '2026-12-02', completed: true, effort: 'easy', note: '索引中的备注', revision: 'indexed-rev', projects: [{ name: '游泳' }] },
      { date: '2026-12-03', completed: true, projects: [{ name: '跑步' }] },
      { date: '2026-12-04', completed: true, note: '计划备注', projects: [{ name: '瑜伽' }] },
    ] });
    expect((await callAgent(api.handle, request('POST', { ...query, project: '私教first' }), uinA)).body)
      .toMatchObject({ count: 1, days: [{ date: '2026-12-01', projects: [{ name: '私教' }] }] });
    const other = await bindUser('other-sync-user', uinB);
    expect((await callAgent(other.api.handle, request('POST', query), uinB)).body).toEqual({ bound: true, count: 0, days: [] });
    expect(await stored.readEntry('training:2026-12-01')).toBeNull();
  });

  it('只返回绑定账号的运动日，预览不落库，确认后才保存', async () => {
    const first = await bindUser('fit-user', uinA);
    const stored = await writeTraining(first.user.accountId);
    const second = await bindUser('other-user', uinB);
    const hidden = await callAgent(second.api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-03' }), uinB);
    expect(hidden.body).toEqual({ bound: true, days: [], count: 0 });
    const queried = await callAgent(first.api.handle, request('POST', { action: 'query-bonfit', start_date: '2026-12-01', end_date: '2026-12-03', project: '游泳' }), uinA);
    expect(queried.status).toBe(200);
    expect(JSON.stringify(queried.body)).not.toContain(uinA);
    expect(JSON.stringify(queried.body)).not.toContain('leak-marker');
    expect(JSON.stringify(queried.body)).not.toContain(first.user.accountId);
    expect(queried.body).toMatchObject({ bound: true, count: 1, days: [{ date: '2026-12-02', revision: 'rev-1', completed: true, effort: 'normal', mode: 'manual', projects: [{ key: '游泳', name: '游泳' }] }] });

    const unknown = await callAgent(first.api.handle, request('POST', { action: 'preview-bonfit-day', date: '2026-12-02', op: 'add', project: '拳击' }), uinA);
    expect(unknown.body).toMatchObject({ written: false, reason: 'unknown', candidates: ['游泳', '瑜伽'] });
    const before = await stored.readEntry('training:2026-12-02');
    expect(before).toMatchObject({ revision: 'rev-1' });

    const preview = await callAgent(first.api.handle, request('POST', { action: 'preview-bonfit-day', date: '2026-12-02', op: 'add', project: '瑜伽' }), uinA);
    expect(preview.status).toBe(200);
    const previewId = (preview.body as { preview_id: string }).preview_id;
    expect(preview.body).toMatchObject({ date: '2026-12-02', revision: 'rev-1', before: { projects: [{ key: '游泳', name: '游泳' }] }, after: { completed: true, mode: 'manual', projects: [{ key: '游泳', name: '游泳' }, { key: '瑜伽', name: '瑜伽' }] } });
    expect(JSON.stringify(preview.body)).not.toContain(uinA);
    expect(await stored.readEntry('training:2026-12-02')).toMatchObject({ revision: 'rev-1', text: '已有备注' });

    const stolen = await callAgent(first.api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: previewId }), uinB);
    expect(stolen.status).toBe(400);
    const committed = await callAgent(first.api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: previewId }), uinA);
    expect(committed.status).toBe(200);
    expect(JSON.stringify(committed.body)).not.toContain('leak-marker');
    expect(committed.body).toMatchObject({ committed: true, day: { date: '2026-12-02', completed: true, projects: [{ key: '游泳', name: '游泳' }, { key: '瑜伽', name: '瑜伽' }] } });
    const saved = await stored.readEntry('training:2026-12-02');
    expect(saved).toMatchObject({ text: '已有备注', skin: { note: 'leak-marker' }, training: { projects: ['游泳', '瑜伽'], mode: 'manual' } });
    const mirrored = await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(first.user.accountId);
      return stored.kv.hget(stored.mirror, 'training:2026-12-02');
    });
    expect(mirrored).toMatchObject({ text: '已有备注' });
    expect((await callAgent(first.api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: previewId }), uinA)).status).toBe(400);
  });

  it('按显示名称识别 UUID 项目，并在移除后保留同步私教', async () => {
    const { api, user } = await bindUser('uuid-yoga-user', uinA);
    const stored = await writeTraining(user.accountId);
    const { entriesKey, LIFE_SETTINGS_KEY } = await import('./_bonLife.js');
    const { CALENDAR_TRAINING_KEY } = await import('./_lifeCalendarTraining.js');
    const yogaId = '1211f566-ce4c-45bb-89dc-be83864ecaee';
    await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      await stored.kv.hset(LIFE_SETTINGS_KEY, { trainingProjects: { revision: 'uuid-settings', projects: [
        { key: yogaId, name: '瑜伽', notes: '', rotation: false },
      ] } });
      await stored.kv.hset(entriesKey(2026), { 'training:2026-12-05': {
        text: '', revision: 'uuid-day', training: { plan: '瑜伽', effort: 'normal', completed: true, mode: 'manual', projects: [yogaId] },
      } });
      await stored.kv.set(CALENDAR_TRAINING_KEY, { completions: [{ date: '2026-12-05', project: '私教 First' }] });
    });
    const alreadyAdded = await callAgent(api.handle, request('POST', {
      action: 'preview-bonfit-day', date: '2026-12-05', op: 'add', project: '瑜伽',
    }), uinA);
    expect(alreadyAdded.body).toMatchObject({ written: false, reason: 'unchanged' });
    const removing = await callAgent(api.handle, request('POST', {
      action: 'preview-bonfit-day', date: '2026-12-05', op: 'remove', project: '瑜伽',
    }), uinA);
    expect(removing.body).toMatchObject({ before: { projects: [{ key: yogaId, name: '瑜伽' }, { name: '私教' }] }, after: { projects: [{ name: '私教' }] } });
    const removeId = (removing.body as { preview_id: string }).preview_id;
    expect(removeId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: removeId }), uinA)).body)
      .toMatchObject({ committed: true, day: { projects: [{ name: '私教' }] } });
    const adding = await callAgent(api.handle, request('POST', {
      action: 'preview-bonfit-day', date: '2026-12-05', op: 'add', project: '瑜伽',
    }), uinA);
    expect((adding.body as { after: { projects: { name: string }[] } }).after.projects.map(item => item.name).sort())
      .toEqual(['瑜伽', '私教'].sort());
  });

  it('取消不写入，版本冲突不覆盖云端，过期预览不能提交', async () => {
    const { api, user } = await bindUser('conflict-user', uinA);
    const stored = await writeTraining(user.accountId);
    const training = await import('./_bonfitTraining.js');
    const remove = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-day', date: '2026-12-02', op: 'remove', project: '游泳' }), uinA);
    const removeId = (remove.body as { preview_id: string }).preview_id;
    expect(remove.body).toMatchObject({ after: { completed: false, projects: [] } });
    expect((await callAgent(api.handle, request('POST', { action: 'cancel-bonfit-preview', preview_id: removeId }), uinA)).body).toEqual({ cancelled: true });
    expect(await stored.readEntry('training:2026-12-02')).toMatchObject({ revision: 'rev-1' });
    expect(await api.consumeBindCode(uinB, (await api.issueBindCode(user.accountId)).code)).toBe('bound');
    const owned = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-day', date: '2026-12-02', op: 'add', project: '瑜伽' }), uinA);
    const ownedId = (owned.body as { preview_id: string }).preview_id;
    expect((await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: ownedId }), uinB)).status).toBe(400);
    expect((await callAgent(api.handle, request('POST', { action: 'cancel-bonfit-preview', preview_id: ownedId }), uinA)).body).toEqual({ cancelled: true });

    const replace = await training.previewBonfitDay(uinA, { date: '2026-12-02', op: 'replace', project: '游泳', replacement: '瑜伽' });
    const replaceId = (replace.body as { preview_id: string }).preview_id;
    await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      await stored.kv.hset(stored.entriesKey(2026), { 'training:2026-12-02': {
        text: '云端新备注', revision: 'rev-2', skin: { note: 'leak-marker' },
        training: { plan: '游泳', effort: 'easy', completed: true, mode: 'manual', projects: ['游泳'] },
      } });
    });
    const conflict = await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: replaceId }), uinA);
    expect(conflict.status).toBe(409);
    expect(JSON.stringify(conflict.body)).not.toContain('leak-marker');
    expect(conflict.body).toMatchObject({ current: { revision: 'rev-2', effort: 'easy', projects: [{ key: '游泳', name: '游泳' }] } });
    expect(await stored.readEntry('training:2026-12-02')).toMatchObject({ revision: 'rev-2', text: '云端新备注' });

    const fresh = await training.previewBonfitDay(uinA, { date: '2026-12-03', op: 'add', project: '瑜伽' }, 1_000);
    expect((await training.commitBonfitDay(uinA, (fresh.body as { preview_id: string }).preview_id, 1_000 + 600_000)).status).toBe(400);
    expect(await stored.readEntry('training:2026-12-03')).toBeNull();
  });

  it('新增当天项目时预览和提交保留同步完成的私教', async () => {
    const { api, user } = await bindUser('synced-day-user', uinA);
    const stored = await writeTraining(user.accountId);
    const { CALENDAR_TRAINING_KEY } = await import('./_lifeCalendarTraining.js');
    await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      await stored.kv.set(CALENDAR_TRAINING_KEY, { completions: [{ date: '2026-12-05', project: '私教 First' }] });
    });
    const beforeSync = await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      return stored.kv.get(CALENDAR_TRAINING_KEY);
    });
    const preview = await callAgent(api.handle, request('POST', {
      action: 'preview-bonfit-day', date: '2026-12-05', op: 'add', project: '瑜伽',
    }), uinA);
    expect(preview.body).toMatchObject({ before: { completed: true, projects: [{ name: '私教' }] } });
    expect((preview.body as { after: { projects: { name: string }[] } }).after.projects.map(item => item.name).sort())
      .toEqual(['瑜伽', '私教'].sort());
    expect(await stored.readEntry('training:2026-12-05')).toBeNull();
    expect((await callAgent(api.handle, request('POST', {
      action: 'cancel-bonfit-preview', preview_id: (preview.body as { preview_id: string }).preview_id,
    }), uinA)).body).toEqual({ cancelled: true });
    const record = await callAgent(api.handle, request('POST', {
      action: 'preview-bonfit-record', date: '2026-12-05', changes: [{ op: 'add', project: '瑜伽' }], completed: true,
    }), uinA);
    expect(record.body).toMatchObject({ before: { projects: [{ name: '私教' }] } });
    expect((record.body as { after: { projects: { name: string }[] } }).after.projects.map(item => item.name).sort())
      .toEqual(['瑜伽', '私教'].sort());
    const committed = await callAgent(api.handle, request('POST', {
      action: 'commit-bonfit-day', preview_id: (record.body as { preview_id: string }).preview_id,
    }), uinA);
    expect(committed.status).toBe(200);
    expect((committed.body as { day: { projects: { name: string }[] } }).day.projects.map(item => item.name).sort())
      .toEqual(['瑜伽', '私教'].sort());
    const queried = await callAgent(api.handle, request('POST', {
      action: 'query-bonfit', start_date: '2026-12-05', end_date: '2026-12-05',
    }), uinA);
    expect((queried.body as { days: { projects: { name: string }[] }[] }).days[0].projects.map(item => item.name).sort())
      .toEqual(['瑜伽', '私教'].sort());
    expect(await stored.readEntry('training:2026-12-05')).toMatchObject({ training: { projects: ['瑜伽'] } });
    expect(await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      return stored.kv.get(CALENDAR_TRAINING_KEY);
    })).toEqual(beforeSync);
  });

  it('项目库显示同步项目并合并别名，已有同步项目可选且不会重复新建', async () => {
    const { api, user } = await bindUser('synced-library-user', uinA);
    const stored = await writeTraining(user.accountId);
    const { TRAINING_SOURCE_KEY } = await import('./_lifeTraining.js');
    const { CALENDAR_TRAINING_KEY } = await import('./_lifeCalendarTraining.js');
    await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      await stored.kv.set(TRAINING_SOURCE_KEY, { tasks: [
        { id: 'training-1', projectId: 'training', title: '私教first 运动是生活的第一个锚点', content: '约课' },
        { id: 'training-2', projectId: 'training', title: '瑜伽队队训 运动是生活的第一个锚点' },
      ] });
      await stored.kv.set(CALENDAR_TRAINING_KEY, { completions: [
        { date: '2026-12-01', project: '私教' }, { date: '2026-12-03', project: '跑步' },
      ] });
    });
    const list = { action: 'list-bonfit-library' };
    expect((await callAgent(api.handle, request('POST', list), uinA)).body).toEqual({ gender: 'none', projects: [
      { name: '游泳', notes: '' }, { name: '瑜伽', notes: '' }, { name: '私教', notes: '约课' }, { name: '跑步', notes: '' },
    ] });
    expect((await callAgent(api.handle, request('POST', { action: 'preview-bonfit-project', op: 'add', name: '私教 First' }), uinA)).body)
      .toMatchObject({ written: false, reason: 'duplicate' });
    expect((await callAgent(api.handle, request('POST', { action: 'preview-bonfit-day', date: '2026-12-05', op: 'add', project: '私教' }), uinA)).body)
      .toMatchObject({ after: { projects: [{ key: '私教', name: '私教' }] } });
    expect(await stored.readEntry('training:2026-12-05')).toBeNull();
    const other = await bindUser('another-library-user', uinB);
    expect((await callAgent(other.api.handle, request('POST', list), uinB)).body).toEqual({ gender: 'none', projects: [] });
  });

  it('项目库可列出、新建和改名，当天可一次改多项、强度、完成和备注', async () => {
    const { api, user } = await bindUser('library-user', uinA);
    const stored = await writeTraining(user.accountId);
    const listed = await callAgent(api.handle, request('POST', { action: 'list-bonfit-library' }), uinA);
    expect(listed.body).toEqual({ gender: 'none', projects: [{ name: '游泳', notes: '' }, { name: '瑜伽', notes: '' }] });
    expect((await callAgent(api.handle, request('POST', { action: 'list-bonfit-library', name: '游泳' }), uinA)).status).toBe(400);

    const created = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-project', op: 'add', name: '私教' }), uinA);
    expect(created.status).toBe(200);
    const createdId = (created.body as { preview_id: string }).preview_id;
    expect(created.body).toMatchObject({ after: { projects: [{ name: '游泳' }, { name: '瑜伽' }, { name: '私教', notes: '' }] } });
    expect(await stored.readEntry('training:2026-12-02')).toMatchObject({ revision: 'rev-1' });
    const settingsBefore = await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      return stored.kv.hget<Record<string, unknown>>(await settingsKey(), 'trainingProjects');
    });
    expect(settingsBefore).toMatchObject({ revision: 'settings-1' });
    expect((await callAgent(api.handle, request('POST', { action: 'cancel-bonfit-preview', preview_id: createdId }), uinA)).body).toEqual({ cancelled: true });
    const kept = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-project', op: 'add', name: '私教' }), uinA);
    const committed = await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: (kept.body as { preview_id: string }).preview_id }), uinA);
    expect(committed.body).toMatchObject({ committed: true, projects: [{ name: '游泳' }, { name: '瑜伽' }, { name: '私教', notes: '' }] });
    expect((await callAgent(api.handle, request('POST', { action: 'preview-bonfit-project', op: 'add', name: '私教' }), uinA)).body).toMatchObject({ written: false, reason: 'duplicate' });
    expect((await callAgent(api.handle, request('POST', { action: 'preview-bonfit-project', op: 'add', name: '有氧' }), uinA)).body).toEqual({ error: '请填写具体运动项目' });

    const renamed = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-project', op: 'rename', name: '私教', replacement: '私教课' }), uinA);
    const renamedId = (renamed.body as { preview_id: string }).preview_id;
    expect(renamed.body).toMatchObject({ after: { projects: [{ name: '游泳' }, { name: '瑜伽' }, { name: '私教课' }] } });
    expect((await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: renamedId }), uinA)).body).toMatchObject({ committed: true });
    const day = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-record', date: '2026-12-02', changes: [
      { op: 'add', project: '私教课' }, { op: 'add', project: '瑜伽' },
    ], effort: 'easy', completed: false, note: '晚上的课' }), uinA);
    expect(day.body).toMatchObject({
      before: { projects: [{ key: '游泳', name: '游泳' }], completed: true, effort: 'normal', note: '已有备注' },
      after: { completed: false, effort: 'easy', note: '晚上的课' },
    });
    const afterProjects = (day.body as { after: { projects: { name: string }[] } }).after.projects.map(item => item.name);
    expect(afterProjects).toEqual(['游泳', '私教课', '瑜伽']);
    const saved = await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: (day.body as { preview_id: string }).preview_id }), uinA);
    expect(saved.body).toMatchObject({ committed: true, day: { completed: false, effort: 'easy', note: '晚上的课' } });
    const entry = await stored.readEntry('training:2026-12-02');
    expect(entry).toMatchObject({ text: '晚上的课', skin: { note: 'leak-marker' }, training: { effort: 'easy', completed: false, projects: ['游泳', expect.any(String), '瑜伽'] } });
    expect((entry as { training: { projects: string[] } }).training.projects[1]).not.toBe('私教');

    const gender = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-gender', gender: '男' }), uinA);
    expect(gender.body).toMatchObject({ before: { gender: 'none' }, after: { gender: 'male' } });
    expect((await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: (gender.body as { preview_id: string }).preview_id }), uinA)).body)
      .toMatchObject({ committed: true, gender: 'male' });
    const cycle = await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      return stored.kv.hget<Record<string, unknown>>(await settingsKey(), 'cycle');
    });
    expect(cycle).toMatchObject({ gender: 'male' });

    const plan = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-plan', rules: [
      { project: '游泳', weekdays: [1, 4] }, { project: '瑜伽', weekdays: [6] },
    ] }), uinA);
    expect(plan.body).toMatchObject({ after: { rules: [{ project: '游泳', weekdays: [1, 4] }, { project: '瑜伽', weekdays: [6] }] } });
    expect((await callAgent(api.handle, request('POST', { action: 'cancel-bonfit-preview', preview_id: (plan.body as { preview_id: string }).preview_id }), uinA)).body)
      .toEqual({ cancelled: true });
    expect(await stored.runAccountRequest(async () => {
      stored.authorizeAccountScope(user.accountId);
      return stored.kv.hget(await settingsKey(), 'trainingPlan');
    })).toBeNull();
    const keptPlan = await callAgent(api.handle, request('POST', { action: 'preview-bonfit-plan', rules: [{ project: '瑜伽', weekdays: [6] }] }), uinA);
    expect((await callAgent(api.handle, request('POST', { action: 'commit-bonfit-day', preview_id: (keptPlan.body as { preview_id: string }).preview_id }), uinA)).body)
      .toMatchObject({ committed: true, rules: [{ project: '瑜伽', weekdays: [6] }] });
    expect((await callAgent(api.handle, request('POST', { action: 'preview-bonfit-plan', rules: [{ project: '拳击', weekdays: [6] }] }), uinA)).body)
      .toMatchObject({ written: false, reason: 'unknown' });
  });
});

async function settingsKey() {
  const { LIFE_SETTINGS_KEY } = await import('./_bonLife.js');
  return LIFE_SETTINGS_KEY;
}
