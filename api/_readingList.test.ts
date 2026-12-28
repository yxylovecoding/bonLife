import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAccountRequest } from './_accountScope.js';
import { readingBounds, getReading, writeReading } from './_readingList.js';
import { sealNotion, unsealNotion, readNotionConnection, disconnectNotion } from './_notionConnection.js';
const m = vi.hoisted(() => ({ data: new Map<string, any>() }));
vi.mock('./_storage.js', () => ({ kv: {
  get: async (key: string) => m.data.get(key) ?? null,
  set: async (key: string, value: any, options?: { nx?: boolean }) => { if (options?.nx && m.data.has(key)) return null; m.data.set(key, structuredClone(value)); return 'OK'; },
} }));
vi.mock('./_auth.js', () => ({ readOwnerAccount: async () => ({ accountId: 'legacy' }) }));
const a = 'a'.repeat(32), b = 'b'.repeat(32), pageId = '11111111-1111-4111-8111-111111111111';
beforeEach(() => { m.data.clear(); vi.stubEnv('SYNC_SECRET', 'test-secret'); vi.stubEnv('NOTION_TOKEN', 'old-owner-key'); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
function connect(account: string, sourceId: string) {
  m.data.set(`notion:connection:v2:${account}`, { version: account, sourceId, encrypted: sealNotion(account, `token-${account}`) });
}
it('划分北京时间的自然月和年，覆盖跨年边界', () => {
  expect(readingBounds('month', new Date('2026-12-31T16:01:00Z'))).toEqual(['2027-01-01T00:00:00+08:00', '2027-02-01T00:00:00+08:00']);
  expect(readingBounds('previousMonth', new Date('2027-01-01T12:00:00Z'))[0]).toBe('2026-12-01T00:00:00+08:00');
  expect(readingBounds('previousYear', new Date('2027-01-01T12:00:00Z'))).toEqual(['2026-01-01T00:00:00+08:00', '2027-01-01T00:00:00+08:00']);
});
it('密文绑定账号，其他账号无法解密', () => {
  const sealed = sealNotion(a, 'secret'); expect(sealed).not.toContain('secret');
  expect(unsealNotion(a, sealed)).toBe('secret'); expect(() => unsealNotion(b, sealed)).toThrow();
});
it('新账号不读取全局 Key，解绑墓碑阻止旧凭据复活', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  expect(await readNotionConnection(a)).toBeNull();
  await disconnectNotion('legacy'); expect(await readNotionConnection('legacy')).toMatchObject({ disconnected: true });
  expect(fetch).not.toHaveBeenCalled();
});
it('旧连接只迁移已核实主账号，并且只接受原 Reading List 数据源', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/search')
    ? Response.json({ results: [{ id: '1010be99-55d6-45fe-abf8-3687f0ab7dd5', title: [{ plain_text: 'Reading List' }] }], has_more: false })
    : Response.json({ id: '1010be99-55d6-45fe-abf8-3687f0ab7dd5', parent: { database_id: 'db' }, properties: {
      Name: { type: 'title' }, Completed: { type: 'date' }, Score: { type: 'select' }, Type: { type: 'select' }, 评论: { type: 'rich_text' },
    } })));
  expect(await readNotionConnection(a)).toBeNull();
  const migrated = await readNotionConnection('legacy');
  expect(migrated?.sourceId).toBe('1010be99-55d6-45fe-abf8-3687f0ab7dd5');
  expect(unsealNotion('legacy', migrated!.encrypted!)).toBe('old-owner-key');
  expect(JSON.stringify([...m.data.values()])).not.toContain('old-owner-key');
  expect((await readNotionConnection('legacy'))?.version).toBe(migrated?.version);
});
it('即使知道记录编号也不能读取或删除其他清单记录', async () => {
  connect(a, 'source-a');
  const fetch = vi.fn(async () => Response.json({ id: pageId, parent: { data_source_id: 'source-b' }, properties: {} })); vi.stubGlobal('fetch', fetch);
  await expect(getReading(a, pageId)).rejects.toThrow('不属于');
  await expect(writeReading(a, {}, pageId, 'old', true)).rejects.toThrow('不属于');
  expect(fetch.mock.calls.every(call => (call as any)[1]?.method === 'GET')).toBe(true);
});
it('记录版本变化时拒绝覆盖，不发送写入', async () => {
  connect(a, 'source-a');
  const fetch = vi.fn(async () => Response.json({ id: pageId, parent: { data_source_id: 'source-a' }, properties: {}, last_edited_time: 'new' })); vi.stubGlobal('fetch', fetch);
  await expect(writeReading(a, { comment: 'changed' }, pageId, 'stale')).rejects.toThrow('已变化');
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('并发请求使用各自账号的密钥和清单', async () => {
  connect(a, 'source-a'); connect(b, 'source-b');
  const tokens: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
    const token = (init.headers as any).Authorization; tokens.push(token);
    return Response.json({ id: pageId, parent: { data_source_id: token.includes(a) ? 'source-a' : 'source-b' }, properties: {} });
  }));
  await Promise.all([runAccountRequest(() => getReading(a, pageId)), runAccountRequest(() => getReading(b, pageId))]);
  expect(tokens.sort()).toEqual([`Bearer token-${a}`, `Bearer token-${b}`]);
});
