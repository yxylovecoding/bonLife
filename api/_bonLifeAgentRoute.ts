import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateBonfitAgent } from './_bonfitAgentAuth.js';
import {
  bonlifeAckResult, bonlifeBindConfirm, bonlifeBindPreview, bonlifeCancel, bonlifeCommit, bonlifeError, bonlifePreviewAction,
  bonlifeQuery, bonlifeResult, bonlifeStatus, toolSubject,
} from './_bonLifeAgent.js';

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

function paramsOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: { code: 'METHOD' } });
  }
  const caller = await authenticateBonfitAgent(req);
  if (caller.status === 'unconfigured') return res.status(401).json({ ok: false, error: { code: 'AUTH' } });
  if (caller.status !== 'ok' || !caller.miniTool) return res.status(401).json({ ok: false, error: { code: 'AUTH' } });
  const body = jsonBody(req);
  if (!body) return res.status(400).json({ ok: false, error: { code: 'INVALID' } });
  const fields = Object.keys(body).sort();
  if (fields.join(',') !== 'action,appuin,params' || typeof body.action !== 'string') {
    return res.status(400).json({ ok: false, error: { code: 'INVALID' } });
  }
  const params = paramsOf(body.params);
  if (!params) return res.status(400).json({ ok: false, error: { code: 'INVALID' } });
  const subject = typeof body.appuin === 'string' ? toolSubject(body.appuin, caller.wxUin) : null;
  if (!subject) return res.status(403).json({ ok: false, error: { code: 'ACCESS' } });
  const appuin = body.appuin as string;
  try {
    let result;
    switch (body.action) {
      case 'status':
        if (Object.keys(params).length) return res.status(400).json({ ok: false, error: { code: 'INVALID' } });
        result = await bonlifeStatus(subject, caller.wxUin);
        break;
      case 'bindPreview':
        result = await bonlifeBindPreview(subject, caller.wxUin, appuin, params);
        break;
      case 'bindConfirm':
        // 微信只传 {id}。是否为首次全站码绑定由服务端预览决定，不能由请求指定。
        result = await bonlifeBindConfirm(caller, appuin, params);
        break;
      case 'commit':
        // 微信内确认（bon 决定·队长 10:58·和 BonFit/TEA-14564 同一机制）：Orche 新增待办、
        // 确认重排的确认链＝微信已验签小工具主体（上方 AUTH 门禁，服务身份/PA 在此已被拒）
        // ＋服务端预览归属/状态/期限门禁＋原子 claim（只消费一次）。裸 id 无有效 pending
        // 预览由业务函数返 404；D.1 独立证明门禁不再适用于这些类别（五模块仍 FORBIDDEN、
        // 一木流水仍只读）。绑定接口与绑定校验不在本次改动范围。
        result = await bonlifeCommit(subject, params);
        break;
      case 'query':
        result = await bonlifeQuery(subject, params);
        break;
      case 'preview':
        result = await bonlifePreviewAction(subject, caller.wxUin, appuin, params);
        break;
      case 'cancel':
        result = await bonlifeCancel(subject, params);
        break;
      case 'result':
        result = await bonlifeResult(subject, params);
        break;
      case 'ackResult':
        result = await bonlifeAckResult(subject, params);
        break;
      default:
        return res.status(400).json({ ok: false, error: { code: 'INVALID' } });
    }
    return res.status(result.status).json(result.body);
  } catch {
    const failure = bonlifeError('UPSTREAM', 503, '服务暂不可用，请稍后重试');
    return res.status(failure.status).json(failure.body);
  }
}
