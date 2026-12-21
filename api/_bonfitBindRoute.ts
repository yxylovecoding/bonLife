import type { VercelRequest, VercelResponse } from '@vercel/node';
import { miniToolSecret } from './_bonfitAgentAuth.js';
import { readSession, sameOrigin } from './_auth.js';
import { canonicalWxUin, issueBindCode, issueSiteBindCode, listBindings, revokeAccountBinding } from './_bonfitBind.js';
import { bindingWriteStatuses, grantMiniToolWrite, revokeMiniToolWrite, MINITOOL_WRITE_SCOPE } from './_bonfitWriteGrant.js';

async function browserSession(req: VercelRequest) {
  const session = await readSession(req);
  if (!session?.accountId) return null;
  const expected = req.headers['x-bonbills-account'];
  if (expected !== undefined && expected !== session.accountId) return null;
  return session;
}

function maskUsername(username: string) {
  if (!username) return '已连接账号';
  if (username.length <= 2) return `${username.slice(0, 1)}*`;
  return `${username.slice(0, 1)}***${username.slice(-1)}`;
}

function jsonBody(req: VercelRequest): Record<string, unknown> | null {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) return null;
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Cookie');
  if (!sameOrigin(req)) return res.status(403).json({ error: '请求来源无效' });
  if (!['GET', 'POST'].includes(req.method || '')) {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: '请求方式不支持' });
  }
  try {
    const session = await browserSession(req);
    const accountId = session?.accountId;
    if (!accountId) return res.status(401).json({ error: '请先登录' });
    if (req.method === 'GET') {
      const bindings = await listBindings(accountId);
      if (req.query?.write === '1') {
        const statuses = await bindingWriteStatuses(accountId);
        return res.status(200).json({
          bindings: bindings.map(binding => ({
            ...binding,
            writeGrant: statuses[binding.bindingId] ?? { applicable: false, authorized: false, scope: MINITOOL_WRITE_SCOPE },
          })),
        });
      }
      return res.status(200).json({ bindings });
    }
    const body = jsonBody(req);
    if (!body || typeof body.action !== 'string') return res.status(400).json({ error: '请求格式无效' });
    const fields = Object.keys(body).sort();
    if (body.action === 'issue-site' && fields.length === 1) {
      if (!miniToolSecret()) return res.status(503).json({ error: '微信小工具暂时无法连接' });
      return res.status(200).json(await issueSiteBindCode(accountId, maskUsername(session.username)));
    }
    if (body.action === 'issue-minitool' && fields.length === 1) {
      if (miniToolSecret()) {
        return res.status(200).json(await issueBindCode(accountId, Date.now(), 'approved-tool'));
      }
      const target = canonicalWxUin(process.env.BONFIT_READONLY_WX_UIN?.trim() ?? '');
      if (!target || !/^bfro1_[a-f0-9]{64}$/.test(process.env.BONFIT_READONLY_SECRET?.trim() ?? '')) {
        return res.status(503).json({ error: '微信小工具暂时无法连接' });
      }
      return res.status(200).json(await issueBindCode(accountId, Date.now(), target));
    }
    if (body.action === 'issue' && fields.length === 1) {
      return res.status(200).json(await issueBindCode(accountId));
    }
    if (body.action === 'revoke' && fields.length === 2 && typeof body.bindingId === 'string') {
      const result = await revokeAccountBinding(accountId, body.bindingId);
      if (result === 'missing') return res.status(404).json({ error: '绑定不存在' });
      return res.status(200).json({ revoked: true });
    }
    if (body.action === 'grant-write' && fields.length === 2 && typeof body.bindingId === 'string') {
      const grant = await grantMiniToolWrite(accountId, body.bindingId);
      if (!grant) return res.status(404).json({ error: '绑定不存在' });
      return res.status(200).json({ granted: true, scope: grant.scope, version: grant.version });
    }
    if (body.action === 'revoke-write' && fields.length === 2 && typeof body.bindingId === 'string') {
      const result = await revokeMiniToolWrite(accountId, body.bindingId);
      if (result === 'missing') return res.status(404).json({ error: '授权不存在' });
      return res.status(200).json({ revoked: true });
    }
    return res.status(400).json({ error: '请求无效' });
  } catch {
    return res.status(503).json({ error: '绑定服务暂不可用，请稍后重试' });
  }
}
