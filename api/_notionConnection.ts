import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { kv } from './_storage.js';
import { readOwnerAccount } from './_auth.js';
import { notionFetch } from './_notionApi.js';

export interface NotionConnection { version: string; encrypted?: string; sourceId?: string; databaseId?: string; disconnected?: boolean }
export const notionConnectionKey = (account: string) => {
  if (account !== 'legacy' && !/^[a-f0-9]{32}$/.test(account)) throw new Error('账号无效');
  return `notion:connection:v2:${account}`;
};
function cipherKey(account: string) {
  const secret = process.env.SYNC_SECRET?.trim();
  if (!secret) throw new Error('服务端连接配置缺失');
  return new Uint8Array(createHash('sha256').update(`notion:v2:${account}:${secret}`).digest());
}
export function sealNotion(account: string, token: string) {
  const iv = new Uint8Array(randomBytes(12)), cipher = createCipheriv('aes-256-gcm', cipherKey(account), iv);
  const data = new Uint8Array([...cipher.update(token, 'utf8'), ...cipher.final()]);
  return [iv, new Uint8Array(cipher.getAuthTag()), data].map(x => Buffer.from(x).toString('base64')).join('.');
}
export function unsealNotion(account: string, encrypted: string) {
  const [iv, tag, data] = encrypted.split('.').map(x => new Uint8Array(Buffer.from(x, 'base64')));
  const cipher = createDecipheriv('aes-256-gcm', cipherKey(account), iv); cipher.setAuthTag(tag);
  return Buffer.from(new Uint8Array([...cipher.update(data), ...cipher.final()])).toString('utf8');
}
export async function discoverReadingSource(token: string) {
  let cursor: string | undefined;
  const matches: any[] = [], seen = new Set<string>();
  do {
    const r = await notionFetch('/v1/search', token, { method: 'POST', headers: { 'Notion-Version': '2025-09-03' },
      body: JSON.stringify({ query: 'Reading List', filter: { property: 'object', value: 'data_source' }, page_size: 100, start_cursor: cursor }) });
    if (!r.ok) throw new Error('Notion 授权无效或读取失败');
    for (const item of r.json.results ?? []) if ((item.title ?? []).map((x: any) => x.plain_text ?? x.text?.content ?? '').join('').trim() === 'Reading List') matches.push(item);
    if (!r.json.has_more) break;
    cursor = r.json.next_cursor;
    if (!cursor || seen.has(cursor)) throw new Error('Notion 分页无效');
    seen.add(cursor);
  } while (true);
  if (matches.length !== 1) throw new Error('请只授权一份名为 Reading List 的清单');
  const r = await notionFetch(`/v1/data_sources/${matches[0].id}`, token, { headers: { 'Notion-Version': '2025-09-03' } });
  const p = r.json?.properties;
  if (!r.ok || p?.Name?.type !== 'title' || p?.Completed?.type !== 'date' || p?.Score?.type !== 'select' || p?.Type?.type !== 'select' || p?.评论?.type !== 'rich_text') throw new Error('Reading List 字段不兼容');
  return { sourceId: r.json.id as string, databaseId: r.json.parent?.database_id as string };
}
export async function saveNotionConnection(account: string, token: string) {
  if (typeof token !== 'string' || token.length < 10 || token.length > 4096) throw new Error('Notion Key 无效');
  // A valid Notion connection need not have a Reading List.
  const check = await notionFetch('/v1/users/me', token);
  if (!check.ok) throw new Error('Notion 授权无效');
  const source = await discoverReadingSource(token).catch(() => ({}));
  const value: NotionConnection = { version: randomUUID(), encrypted: sealNotion(account, token), ...source };
  await kv.set(notionConnectionKey(account), value); return value;
}
export async function disconnectNotion(account: string) {
  // Keep a tombstone so global migration can never resurrect a disconnected connection.
  await kv.set(notionConnectionKey(account), { version: randomUUID(), disconnected: true });
}
export async function readNotionConnection(account: string): Promise<NotionConnection | null> {
  const key = notionConnectionKey(account), saved = await kv.get<NotionConnection>(key);
  if (saved) return saved;
  if (account !== 'legacy' || (await readOwnerAccount())?.accountId !== 'legacy') return null;
  const token = process.env.NOTION_TOKEN?.trim();
  if (!token) return null;
  const source = await discoverReadingSource(token);
  // Migrate only the already verified owner connection, never first-login ownership.
  if (source.sourceId.replace(/-/g, '') !== '1010be9955d645feabf83687f0ab7dd5') throw new Error('旧 Notion 清单归属待核实');
  const value = { version: randomUUID(), encrypted: sealNotion(account, token), ...source };
  await kv.set(key, value, { nx: true });
  return kv.get<NotionConnection>(key);
}
export async function notionCredentials(account: string) {
  const connection = await readNotionConnection(account);
  if (!connection?.encrypted || connection.disconnected) throw new Error('请先绑定自己的 Notion');
  if (!connection.sourceId) throw new Error('Notion 已绑定，未找到兼容的 Reading List');
  return { connection, token: unsealNotion(account, connection.encrypted) };
}
