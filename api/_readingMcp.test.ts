import { createHash, createHmac } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import handler, { READING_ACCOUNT_MODE, verifyReadingIdentity } from './_readingMcp.js';
const fixture = vi.hoisted(() => ({ data: new Map<string, any>(), version: 'version-1', reads: [] as string[] }));
vi.mock('./_storage.js', () => ({ kv: {
  mget: async (...keys: string[]) => keys.map(key => key.startsWith('notion:connection:v2:')
    ? { version: fixture.version, encrypted: 'encrypted', sourceId: 'source' } : fixture.data.get(key) ?? null),
  get: async (key: string) => fixture.data.get(key) ?? null,
  set: async (key: string, value: any, options?: { nx?: boolean }) => { if (options?.nx && fixture.data.has(key)) return null; fixture.data.set(key, value); return 'OK'; },
} }));
vi.mock('./_notionConnection.js', () => ({ notionConnectionKey: (account: string) => 'notion:connection:v2:' + account, readNotionConnection: async () => ({ version: fixture.version, encrypted: 'encrypted', sourceId: 'source' }) }));
vi.mock('./_readingList.js', () => ({ listReading: async (account: string) => { fixture.reads.push(account); return { rows: [], nextCursor: null }; }, getReading: vi.fn(), writeReading: vi.fn() }));
const secret = 'test-only-signing-secret-at-least-32-characters';
const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: { range: 'month' }, name: 'reading_list' } };
function canonical(v: any): string { return v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v); }
function sign(body: unknown, issued: number, app = '123', user = '456') {
  const payload = Buffer.from(JSON.stringify({ a: app, b: createHash('sha256').update(canonical(body)).digest('hex'), t: issued, u: user }));
  return `v1.${payload.toString('base64url')}.${createHmac('sha256', secret).update('bonlife-reading-mcp:v1\n').update(payload).digest('base64url')}`;
}
afterEach(() => { vi.unstubAllEnvs(); fixture.data.clear(); fixture.reads = []; fixture.version = 'version-1'; });
it('身份签名绑定用户、小工具、时间及实际调用参数', () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  const now = 1800000000000, signature = sign(rpc, now / 1000);
  expect(verifyReadingIdentity(signature, rpc, now)).toBe('123:456');
  expect(verifyReadingIdentity(signature, { ...rpc, id: 2 }, now)).toBeNull();
  expect(verifyReadingIdentity(signature, rpc, now + 121000)).toBeNull();
  expect(verifyReadingIdentity(signature.slice(0, -5), rpc, now)).toBeNull();
});
it('只有 Key、无签名或无服务端配置不能提供可信微信身份', () => {
  expect(verifyReadingIdentity('blm1_' + 'a'.repeat(48), rpc)).toBeNull();
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  expect(verifyReadingIdentity(undefined, rpc)).toBeNull();
});
it('复制 Key、换微信用户或撤销连接后都无法执行 MCP 数据查询', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  const token = 'blm1_' + 'a'.repeat(48), key = 'notion:mcp-grant:v1:' + createHash('sha256').update(token).digest('hex');
  fixture.version = 'version-1'; fixture.data.set(key, { account: 'legacy', version: 'version-1', subject: '123:789' });
  async function call(identity?: string) {
    const res: any = { code: 0, setHeader() {}, status(value: number) { this.code = value; return this; }, json() { return this; }, end() { return this; } };
    await handler({ method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-pa-reading-identity': identity }, body: rpc } as any, res);
    return res.code;
  }
  expect(await call()).toBe(403);
  expect(await call(sign(rpc, Math.floor(Date.now() / 1000)))).toBe(403);
  fixture.version = 'revoked-version';
  expect(await call(sign(rpc, Math.floor(Date.now() / 1000), '123', '789'))).toBe(401);
});

async function accountCall(method: string, name?: string, app = '123', user = '456', signed = true, cursor?: string) {
  const body = { jsonrpc: '2.0', id: 1, method, ...(name ? { params: { name, arguments: name === 'reading_list' ? { range: 'month', ...(cursor ? { cursor } : {}) } : {} } } : {}) };
  const res: any = { code: 0, body: null, setHeader() {}, status(value: number) { this.code = value; return this; }, json(value: unknown) { this.body = value; return this; }, end() { return this; } };
  await handler({ method: 'POST', headers: { authorization: `Bearer ${READING_ACCOUNT_MODE}`,
    ...(signed ? { 'x-pa-reading-identity': sign(body, Math.floor(Date.now() / 1000), app, user) } : {}) }, body } as any, res);
  return res;
}
function link(user = '456', account = 'a'.repeat(32)) {
  fixture.data.set(`auth:wx-bind:v1:${user}`, { bindingId: 'binding-' + user, bonAccountId: account, status: 'active', authVersion: 1 });
}
it('账号模式标识不是凭据，固定工具发现只需可信身份，实际调用必须有账号关联', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret); link();
  expect((await accountCall('initialize', undefined, '123', '456', false)).code).toBe(403);
  expect((await accountCall('tools/list', undefined, '123', '789')).code).toBe(200);
  expect((await accountCall('tools/call', 'reading_bind', '123', '789')).code).toBe(403);
  expect((await accountCall('initialize')).code).toBe(200);
  expect((await accountCall('tools/list')).body.result.tools).toHaveLength(6);
  expect(fixture.reads).toEqual([]);
});
it('复用账号身份仍需独立确认 Reading List 权限，按微信和小工具隔离', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret); link();
  expect((await accountCall('tools/call', 'reading_list')).body.result.isError).toBe(true);
  expect((await accountCall('tools/call', 'reading_bind')).body.result.structuredContent).toEqual({ bound: true });
  expect((await accountCall('tools/call', 'reading_list')).body.result.structuredContent.rows).toEqual([]);
  expect(fixture.reads).toEqual(['a'.repeat(32)]);
  expect((await accountCall('tools/call', 'reading_list', '124')).body.result.isError).toBe(true);
  link('789', 'b'.repeat(32));
  expect((await accountCall('tools/call', 'reading_list', '123', '789')).body.result.isError).toBe(true);
  await accountCall('tools/call', 'reading_bind', '123', '789');
  await accountCall('tools/call', 'reading_list', '123', '789');
  expect(fixture.reads).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
});
it('撤销、换账号、账号授权版本或 Notion 连接变化立即使已有阅读授权失效', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret); link();
  await accountCall('tools/call', 'reading_bind');
  fixture.data.get('auth:wx-bind:v1:456').status = 'revoked';
  expect((await accountCall('tools/call', 'reading_list')).code).toBe(403);
  link('456', 'b'.repeat(32));
  expect((await accountCall('tools/call', 'reading_list')).body.result.isError).toBe(true);
  await accountCall('tools/call', 'reading_bind');
  fixture.data.get('auth:wx-bind:v1:456').authVersion = 2;
  expect((await accountCall('tools/call', 'reading_list')).body.result.isError).toBe(true);
  await accountCall('tools/call', 'reading_bind'); fixture.version = 'new-version';
  expect((await accountCall('tools/call', 'reading_list')).body.result.isError).toBe(true);
  expect(fixture.reads).toEqual([]);
});

it('沿用 BonLife 已配置的旧小工具账号复用规则，不要求重新填写 Notion Key', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  vi.stubEnv('BONFIT_LEGACY_TOOL_APPUIN', '201');
  fixture.data.set('auth:wx-bind:v1:mt:201:456', { bindingId: 'existing-tool-binding', bonAccountId: 'a'.repeat(32), status: 'active', authVersion: 1 });
  expect((await accountCall('tools/call', 'reading_bind')).body.result.structuredContent).toEqual({ bound: true });
  await accountCall('tools/call', 'reading_list');
  expect(fixture.reads).toEqual(['a'.repeat(32)]);
  expect((await accountCall('tools/call', 'reading_bind', '123', '789')).code).toBe(403);
  fixture.data.get('auth:wx-bind:v1:mt:201:456').status = 'revoked';
  expect((await accountCall('tools/call', 'reading_list')).code).toBe(403);
});

it('阅读独立来源只复用同一微信的 BonLife 关联，不改变其他业务的旧工具配置', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  vi.stubEnv('BONLIFE_READING_SOURCE_APPUIN', '202');
  vi.stubEnv('BONFIT_LEGACY_TOOL_APPUIN', '201');
  fixture.data.set('auth:wx-bind:v1:mt:202:456', { bindingId: 'bonlife-binding', bonAccountId: 'a'.repeat(32), status: 'active', authVersion: 1 });
  fixture.data.set('auth:wx-bind:v1:mt:201:456', { bindingId: 'other-source', bonAccountId: 'b'.repeat(32), status: 'active' });
  await accountCall('tools/call', 'reading_bind');
  await accountCall('tools/call', 'reading_list');
  expect(fixture.reads).toEqual(['a'.repeat(32)]);
  expect((await accountCall('tools/call', 'reading_bind', '123', '789')).code).toBe(403);
  fixture.data.get('auth:wx-bind:v1:mt:202:456').status = 'revoked';
  expect((await accountCall('tools/call', 'reading_list')).code).toBe(403);
});

it('按当前工具和 BonLife 既有复用源选择账号，不扫描或混合其他工具账号', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  vi.stubEnv('BONFIT_LEGACY_TOOL_APPUIN', '201');
  link();
  fixture.data.set('auth:wx-bind:v1:mt:201:456', { bindingId: 'different-account', bonAccountId: 'b'.repeat(32), status: 'active' });
  await accountCall('tools/call', 'reading_bind'); await accountCall('tools/call', 'reading_list');
  expect(fixture.reads).toEqual(['b'.repeat(32)]);
  fixture.reads = [];
  fixture.data.set('auth:wx-bind:v1:mt:123:456', { bindingId: 'explicit-current-tool', bonAccountId: 'a'.repeat(32), status: 'active' });
  await accountCall('tools/call', 'reading_bind'); await accountCall('tools/call', 'reading_list');
  expect(fixture.reads).toEqual(['a'.repeat(32)]);
  fixture.data.clear();
  fixture.data.set('auth:wx-bind:v1:mt:999:456', { bindingId: 'unapproved-tool', bonAccountId: 'a'.repeat(32), status: 'active' });
  expect((await accountCall('tools/call', 'reading_bind')).code).toBe(403);
});

it('批量核验不把连接密文写入阅读授权，撤销后不能复用旧授权', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  link('721');
  await accountCall('tools/call', 'reading_bind', '123', '721');
  const key = [...fixture.data.keys()].find(k => k.startsWith('notion:mcp-account-grant:'))!;
  expect(fixture.data.get(key)).not.toHaveProperty('connection');
  expect(JSON.stringify(fixture.data.get(key))).not.toContain('encrypted');
  await accountCall('tools/call', 'reading_list', '123', '721');
  fixture.data.delete(key);
  expect((await accountCall('tools/call', 'reading_list', '123', '721')).body.result.isError).toBe(true);
  expect(fixture.reads).toHaveLength(1);
});

it('清单缓存分区只在授权后签发，覆盖微信、工具、账号、绑定和连接变更', async () => {
  vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
  const read = async (app = '123', user = '901', cursor = 'list-v1') =>
    (await accountCall('tools/call', 'reading_list', app, user, true, cursor)).body.result?.structuredContent?.cacheScope;
  const bind = async (app = '123', user = '901') => {
    await accountCall('tools/call', 'reading_bind', app, user);
    return read(app, user);
  };
  link('901'); link('902');
  expect(await read()).toBeUndefined();
  const first = await bind();
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(await read('123', '901', 'refresh-v1')).toBe(first);
  expect(await read('123', '901', '')).toBeUndefined();
  const otherTool = await bind('124'), otherUser = await bind('123', '902');
  link('901', 'b'.repeat(32));
  expect(await read()).toBeUndefined();
  const otherAccount = await bind();
  fixture.data.get('auth:wx-bind:v1:901').authVersion++;
  expect(await read()).toBeUndefined();
  const renewed = await bind();
  fixture.version = 'new-connection';
  expect(await read()).toBeUndefined();
  const reconnected = await bind();
  expect(new Set([first, otherTool, otherUser, otherAccount, renewed, reconnected]).size).toBe(6);
});

it('生产小工具就地验签，配置未齐时才走原服务，拒绝预览和失败重放', async () => {
  const proxy = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ jsonrpc: '2.0', id: 1, result: {} }));
  vi.stubGlobal('fetch', proxy);
  try {
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('BONFIT_AGENT_IDENTITY_SECRET', secret);
    vi.stubEnv('BONLIFE_READING_SOURCE_APPUIN', '123');
    expect((await accountCall('initialize')).code).toBe(200);
    expect((await accountCall('initialize', undefined, '123', '456', false)).code).toBe(403);
    expect(proxy).not.toHaveBeenCalled();
    vi.stubEnv('BONLIFE_READING_SOURCE_APPUIN', '');
    expect((await accountCall('initialize')).code).toBe(200);
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(Object.keys(proxy.mock.calls[0][1].headers!).sort()).toEqual(['Content-Type', 'authorization', 'x-pa-reading-identity']);
    proxy.mockRejectedValueOnce(new Error('timeout'));
    expect((await accountCall('tools/call', 'reading_delete')).code).toBe(502);
    expect(proxy).toHaveBeenCalledTimes(2);
    vi.stubEnv('VERCEL_ENV', 'preview');
    expect((await accountCall('initialize')).code).toBe(403);
    expect(proxy).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});
