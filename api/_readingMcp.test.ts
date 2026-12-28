import { createHash, createHmac } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import handler, { verifyReadingIdentity } from './_readingMcp.js';
const fixture = vi.hoisted(() => ({ data: new Map<string, any>(), version: 'version-1' }));
vi.mock('./_storage.js', () => ({ kv: {
  get: async (key: string) => fixture.data.get(key) ?? null,
  set: async (key: string, value: any, options?: { nx?: boolean }) => { if (options?.nx && fixture.data.has(key)) return null; fixture.data.set(key, value); return 'OK'; },
} }));
vi.mock('./_notionConnection.js', () => ({ readNotionConnection: async () => ({ version: fixture.version, encrypted: 'encrypted' }) }));
const secret = 'test-only-signing-secret-at-least-32-characters';
const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: { range: 'month' }, name: 'reading_list' } };
function canonical(v: any): string { return v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v); }
function sign(body: unknown, issued: number, app = '123', user = '456') {
  const payload = Buffer.from(JSON.stringify({ a: app, b: createHash('sha256').update(canonical(body)).digest('hex'), t: issued, u: user }));
  return `v1.${payload.toString('base64url')}.${createHmac('sha256', secret).update('bonlife-reading-mcp:v1\n').update(payload).digest('base64url')}`;
}
afterEach(() => vi.unstubAllEnvs());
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
