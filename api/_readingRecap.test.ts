import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formatReadingRecap, readReadingRecap, sendReadingRecap } from './_readingRecap.js';
import { encryptTickTickToken, TICKTICK_CONNECTION_KEY } from './_ticktickTrips.js';

vi.mock('./_notionConnection.js', () => ({ notionCredentials: async () => ({ token: 'test-notion-token', connection: { sourceId: '00000000-0000-4000-8000-000000000000' } }) }));
const m = vi.hoisted(() => ({ storage: new Map<string, unknown>() }));
vi.mock('./_accountKv.js', () => ({
  kv: {
    get: async (key: string) => m.storage.get(key) ?? null,
    set: async (key: string, value: unknown, options?: { nx?: boolean }) => {
      if (options?.nx && m.storage.has(key)) return null;
      m.storage.set(key, structuredClone(value));
      return 'OK';
    },
  },
}));

function row(name: string, type: string, score: string | null, date = '2026-12-18', comment = '') {
  const object = 'page' as const;
  return { id: name, object, properties: {
    Name: { title: [{ plain_text: name }] },
    Type: { select: { name: type } },
    Completed: { date: { start: date } },
    Score: { select: score ? { name: score } : null },
    评论: { rich_text: [{ plain_text: comment }] },
  } };
}

beforeEach(() => {
  vi.setSystemTime(new Date('2027-01-01T00:10:00Z'));
  vi.stubEnv('NOTION_TOKEN', 'test-notion-token');
  vi.stubEnv('SYNC_SECRET', 'not-a-real-secret');
  vi.stubEnv('TICKTICK_API_BASE_URL', 'https://ticktick.test');
  m.storage.clear();
  m.storage.set(TICKTICK_CONNECTION_KEY, {
    projectId: 'books', encryptedToken: encryptTickTickToken('test-ticktick-token', 'not-a-real-secret'),
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('counts unrated works, groups all requested types, and includes ties at third place', () => {
  const { summary, text } = formatReadingRecap('2026-12', [
    row('最高分', '📖书', '⭐️⭐️⭐️⭐️⭐️', '2026-11-30T16:30:00Z', '第一行\n第二行'),
    row('推荐', '📖漫画', '⭐️⭐️⭐️⭐️推荐'),
    row('并列一', '📖书', '⭐️⭐️⭐️还行'),
    row('并列二', '📖书', '⭐️⭐️⭐️还行'),
    row('低分', '📖书', '⭐️'),
    row('待评', '📖书', 'TBD'),
    row('越界', '📖书', '⭐️⭐️⭐️⭐️⭐️', '2026-12-31T16:00:00Z'),
    row('电影', '🎬电影', null),
    row('戏剧', '🎬戏剧', '⭐️⭐️⭐️⭐️⭐️'),
    row('电视剧', '📺剧', null),
    row('综艺', '📺综艺', null),
    row('动画', '📺动画', null),
  ]);
  expect(summary).toBe('书 6 本 · 影 1 部 · 剧 3 部');
  expect(text).toContain('《最高分》 · ⭐️⭐️⭐️⭐️⭐️ · 2026-12-01 00:30\n第一行\n第二行');
  expect(text).toContain('《并列一》');
  expect(text).toContain('《并列二》');
  expect(text).toContain('未填写评价');
  expect(text).not.toMatch(/待评|越界|低分|戏剧/);
});

function mockProviders(loseCreateResponse = false) {
  let task: Record<string, unknown>;
  const notionQuery = vi.fn((body: { start_cursor?: string }) => body.start_cursor
    ? Response.json({ results: [row('第二页的电影', '🎬电影', '⭐️⭐️⭐️⭐️推荐')], has_more: false })
    : Response.json({ results: [], has_more: true, next_cursor: 'page-2' }));
  const create = vi.fn((body: Record<string, unknown>) => {
    task = { ...body, id: 'recap-id' };
    if (loseCreateResponse) throw new TypeError('response lost');
    return Response.json(task);
  });
  const read = vi.fn(() => Response.json(task));
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/v1/search') {
      return Response.json({ results: [{
        id: '00000000-0000-4000-8000-000000000000', title: [{ plain_text: 'Reading List' }],
      }], has_more: false });
    }
    if (path.startsWith('/v1/data_sources/')) return notionQuery(JSON.parse(String(options.body)));
    if (path === '/task') return create(JSON.parse(String(options.body)));
    if (path === '/project/books/data') return Response.json({ tasks: [task] });
    if (path === '/project/books/task/recap-id') return read();
    throw new Error(`Unexpected route ${path}`);
  }));
  return { create, notionQuery, read };
}

it('reads the full previous month across the new year and confirms a single delivery', async () => {
  const { notionQuery, create, read } = mockProviders();
  expect(await sendReadingRecap('2027-01-02')).toBe('skipped');
  expect(await sendReadingRecap('2027-01-01')).toBe('sent');
  expect(notionQuery).toHaveBeenCalledTimes(2);
  expect(notionQuery.mock.calls[0][0]).toMatchObject({ filter: { and: [
    { property: 'Completed', date: { on_or_after: '2026-12-01T00:00:00+08:00' } },
    { property: 'Completed', date: { before: '2027-01-01T00:00:00+08:00' } },
  ] } });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    title: '🧾 2026 年 12 月书影剧月报', isAllDay: true, priority: 5, reminders: [],
    startDate: '2027-01-01T00:00:00.000+0800', dueDate: '2027-01-01T00:00:00.000+0800',
  }));
  expect(read).toHaveBeenCalledOnce();
  expect(await readReadingRecap('2026-12')).toContain('《第二页的电影》');
  expect(await sendReadingRecap('2027-01-01')).toBe('sent');
  expect(create).toHaveBeenCalledOnce();
});

it('reconciles a creation with a lost response without sending the same report again', async () => {
  const { create, read } = mockProviders(true);
  await expect(sendReadingRecap('2027-01-01')).rejects.toThrow();
  expect(await sendReadingRecap('2027-01-01')).toBe('sent');
  expect(create).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
});

it('confirms an older timed delivery from its saved receipt without creating another task', async () => {
  const title = '2026 年 12 月书影剧月报';
  const text = `${title}\n\n书 0 本 · 影 1 部 · 剧 0 部`;
  const reminder = '2027-01-01T00:12:00.000+0000';
  m.storage.set('notion:reading-recap:v1:2026-12', {
    text, summary: '书 0 本 · 影 1 部 · 剧 0 部', reminder, projectId: 'books', taskId: 'old-id',
  });
  const fetcher = vi.fn(async () => Response.json({
    id: 'old-id', projectId: 'books', title, content: text,
    startDate: reminder, dueDate: reminder, isAllDay: false, reminders: ['TRIGGER:PT0S'],
  }));
  vi.stubGlobal('fetch', fetcher);
  expect(await sendReadingRecap('2027-01-01')).toBe('sent');
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]).toEqual([
    'https://ticktick.test/project/books/task/old-id', expect.objectContaining({ headers: expect.any(Object) }),
  ]);
});
