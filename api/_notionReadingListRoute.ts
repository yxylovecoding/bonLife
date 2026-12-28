import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authOk, readSession } from './_auth.js';
import { disconnectNotion, readNotionConnection, saveNotionConnection } from './_notionConnection.js';
import { listReading, getReading, writeReading, type ReadingRange } from './_readingList.js';
import { kv } from './_storage.js';
import { createHash } from 'node:crypto';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!await authOk(req, { requirePassword: true })) return res.status(401).json({ error: '请使用账号和密码登录' });
  const session = await readSession(req);
  const account = session!.accountId!;
  try {
    const action = req.query.action;
    if (action === 'bind-code' && req.method === 'POST') {
      const { issueReadingCode } = await import('./_readingMcp.js');
      return res.status(200).json(await issueReadingCode(account));
    }
    if (action === 'connection') {
      if (req.method === 'PUT') {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        await saveNotionConnection(account, body?.token);
      } else if (req.method === 'DELETE') await disconnectNotion(account);
      else if (req.method !== 'GET') return res.status(405).json({ error: '请求方式无效' });
      const value = await readNotionConnection(account);
      return res.status(200).json({ connected: !!value?.encrypted && !value.disconnected, readingListReady: !!value?.sourceId, version: value?.version });
    }
    if (req.method === 'GET' && req.query.month !== undefined) {
      if (account !== 'legacy') return res.status(403).json({ error: '无权访问此月报' });
      const month = req.query.month;
      if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: '月份无效' });
      const { readReadingRecap } = await import('./_readingRecap.js');
      const recap = await readReadingRecap(month);
      if (recap === null) return res.status(404).json({ error: '月报尚未生成' });
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(recap);
    }
    if (req.query.databaseId !== undefined) return res.status(400).json({ error: '仅可访问当前账号绑定的清单' });
    if (req.method === 'GET') {
      if (req.query.id !== undefined) return res.status(200).json(await getReading(account, String(req.query.id)));
      return res.status(200).json(await listReading(account, (req.query.range ?? 'month') as ReadingRange,
        typeof req.query.cursor === 'string' ? req.query.cursor : undefined));
    }
    if (!['POST', 'PATCH', 'DELETE'].includes(req.method ?? '')) return res.status(405).json({ error: '请求方式无效' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求无效');
    const { id, revision, requestId, ...edit } = body;
    if (req.method !== 'POST' && !id) throw new Error('记录编号缺失');
    if (req.method === 'POST' && id) throw new Error('新增不可指定记录编号');
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) throw new Error('请求编号无效');
    const connection = await readNotionConnection(account);
    if (!connection?.encrypted) throw new Error('请先绑定自己的 Notion');
    const fingerprint = createHash('sha256').update(JSON.stringify([req.method, connection.version, id, revision, edit])).digest('hex');
    const key = `notion:request:v1:${account}:${requestId}`;
    if (!await kv.set(key, { fingerprint, state: 'pending' }, { nx: true, ex: 86400 })) {
      const saved = await kv.get<{ fingerprint: string; state: string; result?: unknown }>(key);
      if (saved?.fingerprint !== fingerprint) throw new Error('请求编号已使用');
      if (saved.state === 'done') return res.status(200).json(saved.result);
      return res.status(409).json({ error: '请求已提交，请先刷新核对结果' });
    }
    const result = await writeReading(account, edit, id, revision, req.method === 'DELETE');
    await kv.set(key, { fingerprint, state: 'done', result }, { ex: 86400 });
    return res.status(200).json(result);
  } catch (error) {
    // Never reflect provider responses or user supplied credentials.
    const known = error instanceof Error && /^(请|Notion |Reading List |旧 Notion |账号|时间|列表|记录|字段|作品|评论|完成|选择|删除|服务端|新增|请求)/.test(error.message);
    return res.status(400).json({ error: known ? (error as Error).message : '请求失败，请稍后重试' });
  }
}
