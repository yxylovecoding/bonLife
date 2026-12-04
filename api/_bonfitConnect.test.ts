import { createClient, type Client } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { initializeTursoSchema } from './_tursoSchema.js';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@libsql/client/web', () => ({ createClient: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@vercel/kv', () => ({ kv: {} }));

const uinA = '1000000000000000042';
const uinB = '1000000000000000043';
const password = 'binder-secret-991x';
let client: Client;

function request(body: unknown) {
  return {
    method: 'POST', body, query: {},
    headers: { host: 'bills.test', origin: 'https://bills.test', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as VercelRequest;
}

function response() {
  const result = { status: 200, body: undefined as unknown, headers: {} as Record<string, string> };
  const res = {
    status(code: number) { result.status = code; return res; },
    json(body: unknown) { result.body = body; return res; },
    setHeader(name: string, value: string) { result.headers[name.toLowerCase()] = value; return res; },
    end() { return res; },
  };
  return { res: res as unknown as VercelResponse, result };
}

async function call(wxUin: string, body: unknown) {
  const { handleBonfitAgent } = await import('./_bonfitAgentRoute.js');
  const { res, result } = response();
  await handleBonfitAgent(request(body), res, wxUin);
  return result;
}

async function accountCount() {
  const rows = await client.execute("SELECT COUNT(*) AS n FROM storage_keys WHERE key LIKE 'auth:account:v2:%'");
  return Number(rows.rows[0].n);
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
  vi.stubEnv('RENDER', '');
});

afterEach(() => {
  client.close();
  vi.unstubAllEnvs();
});

describe('BonFit 窄用途连接', () => {
  it('两项都留空只建一个托管账号，再次打开仍是已连接', async () => {
    const first = await call(uinA, { action: 'connect-hosted' });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ connected: true, account: '微信托管账号' });
    expect(JSON.stringify(first.body)).not.toContain(uinA);
    expect(String(first.headers['set-cookie'] || '')).toMatch(/^bonbills-session=[a-f0-9]{64};/);
    expect(String(first.headers['set-cookie'] || '')).not.toContain(uinA);
    const { authenticateAccount, readAccount } = await import('./_auth.js');
    const account = await readAccount(uinA);
    expect(account?.username).toBe(uinA);
    expect(account?.passwordHash).not.toBe(uinA);
    expect(await authenticateAccount(uinA, uinA)).toMatchObject({ username: uinA });
    expect(await accountCount()).toBe(1);
    const again = await call(uinA, { action: 'connect-hosted' });
    expect(again.body).toEqual({ connected: true, account: '微信托管账号' });
    expect(await accountCount()).toBe(1);
    const status = await call(uinA, { action: 'connection-status' });
    expect(status.body).toEqual({ connected: true, account: '微信托管账号' });
    const queried = await call(uinA, { action: 'query-bonfit', start_date: '2026-12-03', end_date: '2026-12-03' });
    expect(queried.status).toBe(200);
    expect(queried.body).toEqual({ bound: true, days: [], count: 0 });
    const library = await call(uinA, { action: 'list-bonfit-library' });
    expect(library.body).toEqual({ gender: 'none', projects: [] });
    expect(JSON.stringify(queried.body)).not.toContain(password);
  }, 20000);

  it('已连接时普通登录不换绑', async () => {
    await call(uinA, { action: 'connect-hosted' });
    const login = await call(uinA, { action: 'connect-login', username: 'other-user', password });
    expect(login.body).toEqual({ connected: true, account: '微信托管账号' });
    expect(JSON.stringify(login.body)).not.toContain(password);
    expect(await accountCount()).toBe(1);
  }, 20000);

  it('只填一项、多带身份字段、密码错误都不会新建或改绑定', async () => {
    expect((await call(uinB, { action: 'connect-login', username: 'bon-user' })).body).toEqual({ error: '请同时填写账号和密码，或两项都留空' });
    expect((await call(uinB, { action: 'connect-hosted', wx_uin: uinB, accountId: 'forged' })).status).toBe(400);
    const { registerAccount } = await import('./_auth.js');
    expect(await registerAccount('bon-user', password)).not.toBeNull();
    const wrong = await call(uinB, { action: 'connect-login', username: 'bon-user', password: 'wrong-secret-991x' });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: '账号或密码错误' });
    expect(JSON.stringify(wrong.body)).not.toContain('wrong-secret-991x');
    expect((await call(uinB, { action: 'connection-status' })).body).toEqual({ connected: false });
    expect(await accountCount()).toBe(1);
    const bound = await call(uinB, { action: 'connect-login', username: 'bon-user', password });
    expect(bound.status).toBe(200);
    expect(bound.body).toEqual({ connected: true, account: 'b***r' });
    expect(JSON.stringify(bound.body)).not.toContain(password);
    expect(await accountCount()).toBe(1);
  }, 20000);
});
