import { createHash } from 'node:crypto';
import { notionCredentials, readNotionConnection, unsealNotion, type NotionConnection } from './_notionConnection.js';
import { notionFetch } from './_notionApi.js';
export type ReadingRange = 'month' | 'previousMonth' | 'year' | 'previousYear';
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function readingBounds(range: ReadingRange, now = new Date()) {
  const [year, month] = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(now).split('-').map(Number);
  const date = (y: number, m: number) => new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10) + 'T00:00:00+08:00';
  if (range === 'month') return [date(year, month), date(year, month + 1)];
  if (range === 'previousMonth') return [date(year, month - 1), date(year, month)];
  if (range === 'year') return [date(year, 1), date(year + 1, 1)];
  if (range === 'previousYear') return [date(year - 1, 1), date(year, 1)];
  throw new Error('时间范围无效');
}
const text = (values: any[]) => (values ?? []).map(x => x.plain_text ?? x.text?.content ?? '').join('');
export function readingRow(page: any) {
  const p = page.properties;
  return { id: page.id, title: text(p.Name?.title), type: p.Type?.select?.name ?? '',
    rating: p.Score?.select?.name ?? '', comment: text(p.评论?.rich_text), finishDate: p.Completed?.date?.start ?? '',
    revision: createHash('sha256').update(JSON.stringify([page.last_edited_time, p])).digest('hex') };
}
async function request(token: string, path: string, body?: unknown, method = 'POST') {
  const r = await notionFetch(path, token, { method: body === undefined ? 'GET' : method,
    headers: { 'Notion-Version': '2025-09-03' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!r.ok) throw new Error(r.status === 404 ? '记录不存在或没有访问权限' : 'Notion 请求失败，请稍后重试');
  return r.json;
}
export function readingCategory(type: string) {
  const name = type.replace(/^(?:📖|🎬|📺)\uFE0F?\s*/u, '').trim();
  if (['书', '图书', '漫画'].includes(name)) return '书';
  if (['影', '电影', '戏剧', '舞台剧'].includes(name)) return '影';
  if (['剧', '剧集', '电视剧', '综艺', '动画'].includes(name)) return '剧';
  return '其他';
}

type ListPage = { rows: (ReturnType<typeof readingRow> & { category: string })[]; nextCursor: string | null };
type ListAccess = { connection: NotionConnection; scope: string };
const pages = new Map<string, { account: string; expires: number; result: Promise<ListPage> }>();
function invalidateLists(account: string) {
  for (const [key, item] of pages) if (item.account === account) pages.delete(key);
}

export async function listReading(account: string, range: ReadingRange, cursor?: string, access?: ListAccess) {
  const connection = access ? access.connection : await readNotionConnection(account);
  if (!connection?.encrypted || connection.disconnected || !connection.sourceId) throw new Error('请先连接清单');
  const [start, end] = readingBounds(range);
  // The native page opts into larger, bounded responses via a first-page cursor.
  // Standard chat requests retain their smaller page size and always read live.
  const firstPage = !!access && (cursor === 'list-v1' || cursor === 'refresh-v1');
  let browse = firstPage;
  let startCursor: string | undefined;
  if (cursor && !firstPage) {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (value.version !== connection.version || value.range !== range || typeof value.cursor !== 'string'
      || (value.start && value.start !== start)) throw new Error('列表已变化，请刷新');
    startCursor = value.cursor;
    browse = !!access && value.browse === true;
  }
  const read = async (): Promise<ListPage> => {
    const token = unsealNotion(account, connection.encrypted!);
    const started = Date.now();
    let size = browse ? 100 : 5;
    let first: ListPage | undefined;
    for (;;) {
      const result = await request(token, `/v1/data_sources/${connection.sourceId}/query`, {
        page_size: size, start_cursor: startCursor, sorts: [{ property: 'Completed', direction: 'descending' }],
        filter: { and: [{ property: 'Completed', date: { on_or_after: start } }, { property: 'Completed', date: { before: end } }] },
      });
      const rows = result.results.filter((p: any) => !p.in_trash && !p.archived).map((p: any) => {
        const row = readingRow(p);
        return { ...row, category: readingCategory(row.type) };
      });
      // MCP carries both text and structured output. Retry a smaller page at
      // the same cursor rather than truncating reviews or skipping records.
      if (result.has_more && (typeof result.next_cursor !== 'string' || !result.next_cursor || result.next_cursor === startCursor)) {
        throw new Error('清单分页异常，请刷新');
      }
      const combined = first ? first.rows.concat(rows) : rows;
      const bytes = browse ? Buffer.byteLength(JSON.stringify(combined)) : 0;
      if (bytes > 210000) {
        if (first) return first;
        if (size === 1) throw new Error('单条记录过大');
        size = Math.max(1, Math.floor(size / 2));
        continue;
      }
      const page: ListPage = { rows: combined, nextCursor: result.has_more ? Buffer.from(JSON.stringify({
        version: connection.version, range, start, browse, cursor: result.next_cursor,
      })).toString('base64url') : null };
      // Combine at most two small Notion pages per native call. The client
      // follows any remaining cursor, including after a size-limited retry.
      if (!browse || first || !page.nextCursor || size < 100 || bytes > 100000 || Date.now() - started > 4000) return page;
      first = page;
      startCursor = result.next_cursor;
    }
  };
  if (!firstPage) return read();
  // Called only after live identity, grant and connection checks. No credentials
  // or authorization decisions are cached. Bound memory and merge concurrent reads.
  const key = JSON.stringify([account, access.scope, connection.version, connection.sourceId, range, start, end]);
  const now = Date.now();
  for (const [id, item] of pages) if (item.expires <= now) pages.delete(id);
  const hit = pages.get(key);
  if (hit && cursor !== 'refresh-v1') return hit.result;
  if (pages.size >= 32) pages.delete(pages.keys().next().value!);
  const entry = { account, expires: now + 300000, result: read() };
  pages.set(key, entry);
  try {
    const page = await entry.result;
    // Don't splice a cached prefix onto a later live query.
    if (page.nextCursor && pages.get(key) === entry) pages.delete(key);
    return page;
  }
  catch (error) { if (pages.get(key) === entry) pages.delete(key); throw error; }
}
export async function getReading(account: string, id: string) {
  if (!idPattern.test(id)) throw new Error('记录编号无效');
  const { token, connection } = await notionCredentials(account);
  const page = await request(token, `/v1/pages/${id}`);
  if (page.parent?.data_source_id !== connection.sourceId || page.in_trash || page.archived) throw new Error('记录不属于当前清单');
  return readingRow(page);
}
export interface ReadingEdit { title?: string; type?: string; rating?: string; comment?: string; finishDate?: string }
export async function writeReading(account: string, edit: ReadingEdit, id?: string, revision?: string, trash = false) {
  const { token, connection } = await notionCredentials(account);
  if (id) { const old = await getReading(account, id); if (!revision || old.revision !== revision) throw new Error('记录已变化，请刷新后再确认'); }
  if (trash && !id) throw new Error('记录编号缺失');
  const properties: Record<string, unknown> = {};
  const schema = await request(token, `/v1/data_sources/${connection.sourceId}`);
  for (const [key, value] of Object.entries(edit)) {
    if (!['title', 'type', 'rating', 'comment', 'finishDate'].includes(key) || typeof value !== 'string') throw new Error('字段无效');
    if (key === 'title') { if (!value.trim() || value.length > 2000) throw new Error('作品名无效'); properties.Name = { title: [{ text: { content: value } }] }; }
    if (key === 'comment') { if (value.length > 20000) throw new Error('评论过长'); properties.评论 = { rich_text: (value.match(/[\s\S]{1,2000}/g) ?? []).map(content => ({ text: { content } })) }; }
    if (key === 'type' || key === 'rating') {
      const name = key === 'type' ? 'Type' : 'Score';
      if (value && !schema.properties[name].select.options.some((o: any) => o.name === value)) throw new Error('请选择现有选项');
      properties[name] = { select: value ? { name: value } : null };
    }
    if (key === 'finishDate') { if (value && (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) || !Number.isFinite(Date.parse(value)))) throw new Error('完成时间无效'); properties.Completed = { date: value ? { start: value } : null }; }
  }
  if (!id && !properties.Name) throw new Error('作品名必填');
  if ((await readNotionConnection(account))?.version !== connection.version) throw new Error('Notion 授权已变化，请重新确认');
  invalidateLists(account);
  let result;
  try {
    result = id ? await request(token, `/v1/pages/${id}`, trash ? { in_trash: true } : { properties }, 'PATCH')
    : await request(token, '/v1/pages', { parent: { type: 'data_source_id', data_source_id: connection.sourceId }, properties });
  } finally { invalidateLists(account); }
  if (trash) { const check = await request(token, `/v1/pages/${id}`); if (!check.in_trash) throw new Error('删除尚未确认'); return { deleted: true, id }; }
  const verified = await getReading(account, result.id);
  for (const [key, value] of Object.entries(edit)) {
    if (verified[key as keyof typeof verified] !== value) throw new Error('记录写入尚未确认，请刷新核对');
  }
  return verified;
}
