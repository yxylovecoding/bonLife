import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { kv } from './_storage.js';
import { readNotionConnection, notionConnectionKey, type NotionConnection } from './_notionConnection.js';
import { getReading, listReading, writeReading, type ReadingRange } from './_readingList.js';
import { bindingAuthVersion, isBonAccountId, wxBindKey, type WxBinding } from './_bonfitBind.js';

interface Grant { account: string; version: string; subject?: string; expires?: number }
export const READING_ACCOUNT_MODE = 'bonlife_account_v1';
interface AccountGrant extends Grant { bindingId: string; bindingVersion: number; bindingSubject: string }
const accountGrantKey = (subject: string) => 'notion:mcp-account-grant:v1:' + createHash('sha256').update(subject).digest('hex');
// Only a batching hint. Every authorization decision uses the live records below.
const accountHints = new Map<string, string>();
async function linkedAccount(subject: string) {
  const [app, user] = subject.split(':');
  const active = (binding: WxBinding | null) => binding?.status === 'active'
    && isBonAccountId(binding.bonAccountId) && Boolean(binding.bindingId);
  const directSubject = `mt:${app}:${user}`;
  const legacy = process.env.BONLIFE_READING_SOURCE_APPUIN?.trim()
    || process.env.BONFIT_LEGACY_TOOL_APPUIN?.trim() || '';
  const fallback = /^[1-9]\d{0,9}$/.test(legacy) && Number(legacy) <= 0xffffffff ? `mt:${legacy}:${user}` : user;
  const hint = accountHints.get(subject);
  const [direct, inherited, saved, prefetched] = await kv.mget<
    [WxBinding | null, WxBinding | null, AccountGrant | null, NotionConnection?]
  >(wxBindKey(directSubject), wxBindKey(fallback), accountGrantKey(subject), ...(hint ? [notionConnectionKey(hint)] : []));
  // A revoked direct association must never fall through to a different account.
  const binding = direct ?? inherited;
  if (!binding || !active(binding)) return null;
  const account = binding.bonAccountId;
  const connection = hint === account ? prefetched : await readNotionConnection(account);
  if (!connection?.encrypted || !connection.sourceId || connection.disconnected) return null;
  if (accountHints.size >= 256) accountHints.delete(accountHints.keys().next().value!);
  accountHints.set(subject, account);
  return { saved, connection, link: { account, version: connection.version,
    bindingId: binding.bindingId, bindingVersion: bindingAuthVersion(binding), bindingSubject: direct ? directSubject : fallback } };
}
const grantKey = (key: string) => 'notion:mcp-grant:v1:' + createHash('sha256').update(key).digest('hex');
export async function issueReadingCode(account: string) {
  const connection = await readNotionConnection(account);
  if (!connection?.encrypted || !connection.sourceId) throw new Error('请先连接 Reading List');
  const code = 'blm1_' + randomBytes(24).toString('hex'), expires = Date.now() + 600000;
  await kv.set(grantKey(code), { account, version: connection.version, expires }, { ex: 600 });
  return { code, expiresAt: expires, endpoint: 'https://www.bonbills.cn/api/reading-mcp' };
}
function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export function verifyReadingIdentity(header: unknown, body: unknown, now = Date.now()): string | null {
  const secret = process.env.BONFIT_AGENT_IDENTITY_SECRET?.trim();
  if (!secret || secret.length < 32 || typeof header !== 'string' || header.length > 1024) return null;
  try {
    const [v, payload, signature] = header.split('.');
    if (v !== 'v1') return null;
    const bytes = Buffer.from(payload, 'base64url'), supplied = Buffer.from(signature, 'base64url');
    const expected = createHmac('sha256', secret).update('bonlife-reading-mcp:v1\n').update(new Uint8Array(bytes)).digest();
    if (supplied.length !== expected.length || !timingSafeEqual(new Uint8Array(supplied), new Uint8Array(expected))) return null;
    const p = JSON.parse(bytes.toString());
    if (Object.keys(p).sort().join(',') !== 'a,b,t,u' || !/^[1-9]\d{0,19}$/.test(p.u) || !/^[1-9]\d{0,9}$/.test(p.a)
      || BigInt(p.u) > 18446744073709551615n || Number(p.a) > 0xffffffff || !Number.isInteger(p.t)
      || Math.abs(now / 1000 - p.t) > 120 || p.b !== createHash('sha256').update(canonical(body)).digest('hex')) return null;
    return `${p.a}:${p.u}`;
  } catch { return null; }
}
const fieldSchema = { title: { type: 'string', maxLength: 2000, description: '作品名' },
  type: { type: 'string', maxLength: 80, description: '作品类型，使用清单原选项', enum: ['', '📖书', '📖漫画', '🎬电影', '🎬戏剧', '📺剧', '📺动画', '📺综艺', '🎮游戏'] },
  rating: { type: 'string', maxLength: 80, description: '使用清单原评分选项，空字符串清除评分', enum: ['', 'TBD', '⭐️', '⭐️⭐️', '⭐️⭐️⭐️还行', '⭐️⭐️⭐️⭐️推荐', '⭐️⭐️⭐️⭐️⭐️'] },
  comment: { type: 'string', maxLength: 20000, description: '完整评论原文' },
  finishDate: { type: 'string', maxLength: 40, description: 'YYYY-MM-DD 日期或含时区的 ISO 8601 时间，空字符串清除完成时间' } };
const tools = [
  { name: 'reading_bind', description: '确认将此微信和小工具连接到授权的 bonLife Reading List。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'reading_list', description: '按完成时间查询书影剧清单，返回完整评分、评论、完成时间。', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { range: { type: 'string', enum: ['month', 'previousMonth', 'year', 'previousYear'] }, cursor: { type: 'string', maxLength: 2000 } }, required: ['range'], additionalProperties: false } },
  { name: 'reading_get', description: '读取指定记录及其当前版本。', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { id: { type: 'string', maxLength: 36 } }, required: ['id'], additionalProperties: false } },
  { name: 'reading_create', description: '新增清单记录，执行前必须展示内容并由用户确认。', inputSchema: { type: 'object', properties: { ...fieldSchema, requestId: { type: 'string', maxLength: 80 } }, required: ['title', 'requestId'], additionalProperties: false } },
  { name: 'reading_update', description: '修改记录，先读取并展示原内容及变更，用户确认后执行。', inputSchema: { type: 'object', properties: { ...fieldSchema, id: { type: 'string', maxLength: 36 }, revision: { type: 'string', maxLength: 64 }, requestId: { type: 'string', maxLength: 80 } }, required: ['id', 'revision', 'requestId'], additionalProperties: false } },
  { name: 'reading_delete', description: '将选中的整条记录移入 Notion 回收站，用户确认后执行。', annotations: { destructiveHint: true }, inputSchema: { type: 'object', properties: { id: { type: 'string', maxLength: 36 }, revision: { type: 'string', maxLength: 64 }, requestId: { type: 'string', maxLength: 80 } }, required: ['id', 'revision', 'requestId'], additionalProperties: false } },
];
// During setup only the original service can verify PA's signed identity.
// Choose a single backend before handling a call, never replay a failed write.
async function forwardReading(req: VercelRequest, res: VercelResponse, rpc: unknown) {
  const identity = req.headers['x-pa-reading-identity'];
  if (typeof identity !== 'string' || !identity || identity.length > 1024)
    return res.status(403).json({ error: 'verified identity required' });
  try {
    const response = await fetch('https://bonbills.onrender.com/api/reading-mcp', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(55_000),
      headers: { 'Content-Type': 'application/json', authorization: req.headers.authorization!,
        'x-pa-reading-identity': identity },
      body: JSON.stringify(rpc),
    });
    if (response.status === 202 || response.status === 204) return res.status(response.status).end();
    if (!response.headers.get('content-type')?.startsWith('application/json')) throw new Error('invalid response');
    const body = await response.json();
    return res.status(response.status).json(body);
  } catch {
    return res.status(502).json({ error: '未确认操作结果，请先刷新核对' });
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).end();
  if (req.headers.authorization !== `Bearer ${READING_ACCOUNT_MODE}`
      && !/^Bearer blm1_[a-f0-9]{48}$/.test(String(req.headers.authorization ?? ''))) return res.status(401).json({ error: 'unauthorized' });
  let rpc: any;
  try { rpc = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; } catch { return res.status(400).end(); }
  if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return res.status(400).end();
  if (process.env.VERCEL === '1') {
    if (process.env.VERCEL_ENV !== 'production') return res.status(403).json({ error: 'production only' });
    const source = process.env.BONLIFE_READING_SOURCE_APPUIN?.trim() ?? '';
    if ((process.env.BONFIT_AGENT_IDENTITY_SECRET?.trim().length ?? 0) < 32
        || !/^[1-9]\d{0,9}$/.test(source) || Number(source) > 0xffffffff) return forwardReading(req, res, rpc);
  }
  const subject = verifyReadingIdentity(req.headers['x-pa-reading-identity'], rpc);
  // This public marker selects existing-account authentication. It is not a
  // credential: every request still needs PA's verified, body-bound identity.
  const accountMode = req.headers.authorization === `Bearer ${READING_ACCOUNT_MODE}`;
  const respond = (result: unknown) => res.status(200).json({ jsonrpc: '2.0', id: rpc.id, result });
  if (accountMode) {
    if (!subject) {
      console.warn('[reading-mcp-status]', { stage: 'identity-rejected', configured: (process.env.BONFIT_AGENT_IDENTITY_SECRET?.trim().length ?? 0) >= 32 });
      return res.status(403).json({ error: 'verified identity required' });
    }
    // The catalog is fixed and contains no account data. Discovery must not
    // spend its shared deadline fetching account state three times. Every
    // actual tool call below still validates the live binding and connection.
    if (rpc.method === 'initialize') {
      console.info('[reading-mcp-status]', { stage: 'discovery-verified' });
      return respond({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'bonlife-reading', version: '1.0.0' } });
    }
    if (rpc.method.startsWith('notifications/')) return res.status(202).end();
    if (rpc.method === 'tools/list') return respond({ tools });
  }
  const token = /^Bearer (blm1_[a-f0-9]{48})$/.exec(String(req.headers.authorization ?? ''))?.[1];
  let grant: Grant | null;
  let linked: NonNullable<Awaited<ReturnType<typeof linkedAccount>>>['link'] | undefined;
  let connection: NotionConnection | null;
  if (accountMode) {
    if (!subject) return res.status(403).json({ error: 'verified identity required' });
    const snapshot = await linkedAccount(subject);
    if (!snapshot) {
      console.warn('[reading-mcp-status]', { stage: 'account-not-linked' });
      return res.status(403).json({ error: 'bonLife account or Reading List not connected' });
    }
    const { saved } = snapshot;
    linked = snapshot.link;
    connection = snapshot.connection;
    const valid = saved?.account === linked.account && saved.version === linked.version
      && saved.subject === subject && saved.bindingId === linked.bindingId && saved.bindingVersion === linked.bindingVersion
      && saved.bindingSubject === linked.bindingSubject;
    grant = { ...linked, ...(valid ? { subject } : {}) };
  } else {
    grant = token ? await kv.get<Grant>(grantKey(token)) : null;
    if (!token || !grant || (grant.expires && grant.expires <= Date.now())) return res.status(401).json({ error: 'unauthorized' });
    connection = await readNotionConnection(grant.account);
  }
  if (connection?.version !== grant.version || !connection?.encrypted) return res.status(401).json({ error: 'authorization revoked' });
  if (rpc.method === 'initialize') return respond({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'bonlife-reading', version: '1.0.0' } });
  if (rpc.method.startsWith('notifications/')) return res.status(202).end();
  if (rpc.method === 'tools/list') return respond({ tools });
  if (rpc.method !== 'tools/call') return res.status(200).json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } });
  if (!subject || (grant.subject && subject !== grant.subject)) return res.status(403).json({ error: 'identity mismatch' });
  try {
    const name = rpc.params?.name, args = rpc.params?.arguments ?? {};
    const tool = tools.find(t => t.name === name);
    if (!tool || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, k))
      || (tool.inputSchema.required ?? []).some(k => !(k in args)) || Object.values(args).some(v => typeof v !== 'string')) throw new Error('参数无效');
    let result: unknown;
    if (name === 'reading_bind') {
      if (accountMode && linked) {
        const current = await linkedAccount(subject);
        if (!current || JSON.stringify(current.link) !== JSON.stringify(linked)) throw new Error('账号关联已变化');
        await kv.set(accountGrantKey(subject), { ...linked, subject });
      } else if (!grant.subject && token) {
        const claim = 'notion:mcp-claim:v1:' + createHash('sha256').update(token).digest('hex');
        if (!await kv.set(claim, subject, { nx: true, ex: 600 })) throw new Error('绑定码已使用');
        await kv.set(grantKey(token), { ...grant, subject, expires: undefined });
      }
      result = { bound: true };
    } else {
      if (!grant.subject) throw new Error('请先确认 reading_bind 绑定');
      if (name === 'reading_list') {
        // Opaque local cache partition. Never accept it as an identity or credential.
        const scope = createHmac('sha256', process.env.BONFIT_AGENT_IDENTITY_SECRET!.trim())
          .update('reading-list-cache:v1\n')
          .update(JSON.stringify([subject, grant.account, grant.version, connection.sourceId,
            linked?.bindingSubject, linked?.bindingId, linked?.bindingVersion]))
          .digest('hex');
        const page = await listReading(grant.account, args.range as ReadingRange, args.cursor, { connection, scope });
        result = args.cursor && linked ? { ...page, cacheScope: scope } : page;
      } else if (name === 'reading_get') result = await getReading(grant.account, args.id);
      else {
        const { id, revision, requestId, ...edit } = args;
        if (!/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) throw new Error('请求编号无效');
        const key = `notion:mcp-write:v1:${grant.account}:${grant.version}:${requestId}`;
        if (!await kv.set(key, true, { nx: true, ex: 86400 })) throw new Error('请求已提交，请刷新核对');
        result = await writeReading(grant.account, edit, name === 'reading_create' ? undefined : id, revision, name === 'reading_delete');
      }
    }
    return respond({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
  } catch {
    return respond({ isError: true, content: [{ type: 'text', text: '操作未完成，请检查绑定、参数和最新记录后重试。结果未知时请先查询。' }] });
  }
}
