import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAccountRequest } from './_accountScope.js';
import { listReading, readingCategory, readingBounds, getReading, writeReading } from './_readingList.js';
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

it('书影剧合并子类型，同时保留未知类型', () => {
  expect(['📖书', '📖漫画', '🎬电影', '🎬戏剧', '舞台剧', '📺剧', '📺综艺', '📺动画', '🎮游戏', ''].map(readingCategory))
    .toEqual(['书', '书', '影', '影', '影', '剧', '剧', '剧', '其他', '其他']);
});

it('页面合并并发查询，分隔账号、授权、范围和连接，刷新与普通对话读取最新数据', async () => {
  connect(a, 'source-a'); connect(b, 'source-b');
  const access = { connection: (await readNotionConnection(a))!, scope: 'session-a' };
  const other = { connection: (await readNotionConnection(b))!, scope: 'session-b' };
  const sizes: number[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    sizes.push(JSON.parse(String(init.body)).page_size);
    return Response.json({ results: [{ id: pageId, properties: { Type: { select: { name: '🎬戏剧' } } } }] });
  }));
  const open = () => listReading(a, 'month', 'list-v1', access);
  const [first] = await Promise.all([open(), open()]);
  expect(first.rows[0]).toMatchObject({ type: '🎬戏剧', category: '影' });
  await open();
  expect(sizes).toEqual([100]);
  await listReading(a, 'month', 'refresh-v1', access);
  await listReading(a, 'month', undefined, access);
  await listReading(a, 'year', 'list-v1', access);
  await listReading(b, 'month', 'list-v1', other);
  await listReading(a, 'month', 'list-v1', { ...access, scope: 'new-grant' });
  await listReading(a, 'month', 'list-v1', { ...access, connection: { ...access.connection, version: 'new' } });
  expect(sizes).toEqual([100, 100, 5, 100, 100, 100, 100]);
  await expect(listReading(a, 'month', 'list-v1', { ...access, connection: { ...access.connection, disconnected: true } })).rejects.toThrow();
  vi.useFakeTimers();
  try { vi.advanceTimersByTime(301000); await open(); expect(sizes).toHaveLength(8); }
  finally { vi.useRealTimers(); }
});

it('失败不缓存，长评论缩页不截断，续页检查范围和日期边界', async () => {
  connect(a, 'source-a');
  const access = { connection: (await readNotionConnection(a))!, scope: 'paging' };
  const calls: any[] = [];
  const review = '评'.repeat(4000);
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push(body);
    if (calls.length === 1) return Response.json({}, { status: 502 });
    return Response.json({ results: Array.from({ length: body.start_cursor ? 1 : body.page_size },
      (_, i) => ({ id: String(i), properties: { 评论: { rich_text: [{ plain_text: review }] } } })),
      has_more: !body.start_cursor, next_cursor: 'second' });
  }));
  await expect(listReading(a, 'year', 'list-v1', access)).rejects.toThrow();
  const first = await listReading(a, 'year', 'list-v1', access);
  expect(first.rows).toHaveLength(12);
  expect(first.rows[0].comment).toBe(review);
  await listReading(a, 'year', first.nextCursor!, access);
  expect(calls.map(call => call.page_size)).toEqual([100, 100, 50, 25, 12, 100]);
  expect(calls.at(-1).start_cursor).toBe('second');
  await expect(listReading(a, 'previousYear', first.nextCursor!, access)).rejects.toThrow();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2037-01-01T00:00:00Z'));
    await expect(listReading(a, 'year', first.nextCursor!, access)).rejects.toThrow();
  } finally { vi.useRealTimers(); }
});

it('合并连续分页，剩下的记录可续读，不缓存不完整的前缀', async () => {
  connect(a, 'source-a');
  const access = { connection: (await readNotionConnection(a))!, scope: 'large' };
  const calls: number[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const { page_size, start_cursor } = JSON.parse(String(init.body));
    const offset = Number(start_cursor || 0);
    calls.push(offset);
    const results = Array.from({ length: Math.min(page_size, 231 - offset) },
      (_, i) => ({ id: String(offset + i), properties: {} }));
    return Response.json({ results, has_more: offset + results.length < 231, next_cursor: String(offset + results.length) });
  }));
  const first = await listReading(a, 'year', 'list-v1', access);
  const last = await listReading(a, 'year', first.nextCursor!, access);
  expect(last.nextCursor).toBeNull();
  expect([...first.rows, ...last.rows].map(r => r.id)).toEqual(Array.from({ length: 231 }, (_, i) => String(i)));
  await listReading(a, 'year', 'list-v1', access);
  expect(calls).toEqual([0, 100, 200, 0, 100]);
});

it('翻页缺失游标或游标停滞时拒绝不完整的结果', async () => {
  connect(a, 'source-a');
  const access = { connection: (await readNotionConnection(a))!, scope: 'bad-page' };
  for (const next_cursor of [null, 'same']) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [], has_more: true, next_cursor })));
    await expect(listReading(a, 'year', 'list-v1', access)).rejects.toThrow('分页异常');
  }
});

it('清单写入后立即废弃缓存，跨范围重新查询', async () => {
  connect(a, 'source-a');
  const access = { connection: (await readNotionConnection(a))!, scope: 'edit' };
  let queries = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/query')) { queries++; return Response.json({ results: [] }); }
    return Response.json({ id: pageId, parent: { data_source_id: 'source-a' },
      properties: { Name: { title: [{ plain_text: '示例' }] } } });
  }));
  const load = () => Promise.all([listReading(a, 'month', 'list-v1', access), listReading(a, 'year', 'list-v1', access)]);
  await load(); await load(); expect(queries).toBe(2);
  await writeReading(a, { title: '示例' });
  await load(); expect(queries).toBe(4);
});
