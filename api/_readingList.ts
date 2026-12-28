import { createHash } from 'node:crypto';
import { notionCredentials, readNotionConnection } from './_notionConnection.js';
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
export async function listReading(account: string, range: ReadingRange, cursor?: string) {
  const { token, connection } = await notionCredentials(account);
  const [start, end] = readingBounds(range);
  // Bind opaque cursors to the connection version and range.
  let startCursor: string | undefined;
  if (cursor) {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (value.version !== connection.version || value.range !== range || typeof value.cursor !== 'string') throw new Error('列表已变化，请刷新');
    startCursor = value.cursor;
  }
  const result = await request(token, `/v1/data_sources/${connection.sourceId}/query`, {
    page_size: 50, start_cursor: startCursor, sorts: [{ property: 'Completed', direction: 'descending' }],
    filter: { and: [{ property: 'Completed', date: { on_or_after: start } }, { property: 'Completed', date: { before: end } }] },
  });
  return { rows: result.results.filter((p: any) => !p.in_trash && !p.archived).map(readingRow),
    nextCursor: result.has_more ? Buffer.from(JSON.stringify({ version: connection.version, range, cursor: result.next_cursor })).toString('base64url') : null };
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
  const result = id ? await request(token, `/v1/pages/${id}`, trash ? { in_trash: true } : { properties }, 'PATCH')
    : await request(token, '/v1/pages', { parent: { type: 'data_source_id', data_source_id: connection.sourceId }, properties });
  if (trash) { const check = await request(token, `/v1/pages/${id}`); if (!check.in_trash) throw new Error('删除尚未确认'); return { deleted: true, id }; }
  const verified = await getReading(account, result.id);
  for (const [key, value] of Object.entries(edit)) {
    if (verified[key as keyof typeof verified] !== value) throw new Error('记录写入尚未确认，请刷新核对');
  }
  return verified;
}
