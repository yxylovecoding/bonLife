import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateBonfitAgent } from './_bonfitAgentAuth.js';
import { MINITOOL_WRITE_SCOPE, miniToolWriteDecision } from './_bonfitWriteGrant.js';
import { bindingSubject, canonicalWxUin, consumeBindCode, revokeSelfBinding } from './_bonfitBind.js';
import { adoptBindCode, connectHosted, connectLogin, connectionStatus } from './_bonfitConnect.js';
import { calendarReadDenied, checkCalendarBinding, readCalendarBinding } from './_bonfitCacheScope.js';
import { queryMiniToolResult, cancelBonfitPreview, cancelMiniToolPreview, commitBonfitDay, commitMiniToolDay, listBonfitLibrary, previewBonfitDay, previewBonfitGender, previewBonfitPlan, previewBonfitProject, previewBonfitRecord, previewMiniToolDay, queryBonfit, type BonfitProjectChange, type BonfitResult } from './_bonfitTraining.js';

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

export async function handleBonfitAgent(req: VercelRequest, res: VercelResponse, wxUin: string) {
  res.setHeader('Cache-Control', 'private, no-store');
  const uin = canonicalWxUin(wxUin);
  if (!uin) return res.status(400).json({ error: '微信身份无效' });
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: '请求方式不支持' });
  }
  const body = jsonBody(req);
  if (!body || typeof body.action !== 'string') return res.status(400).json({ error: '请求格式无效' });
  const fields = Object.keys(body).sort();
  const send = (result: BonfitResult) => res.status(result.status).json(result.body);
  try {
    if (body.action === 'consume-bind' && fields.length === 2 && typeof body.code === 'string') {
      const result = await adoptBindCode(uin, body.code);
      if (result === 'conflict') return res.status(409).json({ error: '该微信已绑定 Bon 账号' });
      if (result === 'invalid') return res.status(400).json({ error: '绑定码无效或已过期' });
      return res.status(200).json(result === 'switched' ? { bound: true, guest_kept: true } : { bound: true });
    }
    if (body.action === 'revoke-self' && fields.length === 1) {
      const result = await revokeSelfBinding(uin);
      if (result === 'missing') return res.status(404).json({ error: '当前微信没有生效的绑定' });
      return res.status(200).json({ revoked: true });
    }
    if (body.action === 'connection-status' && fields.length === 1) {
      return res.status(200).json(await connectionStatus(uin));
    }
    if (body.action === 'connect-hosted' && fields.length === 1) {
      const result = await connectHosted(uin);
      if (result.status === 'invalid') return res.status(400).json({ error: '微信身份无效' });
      return res.status(200).json({ connected: true, account: result.account });
    }
    if (body.action === 'connect-login') {
      const allowed = fields.every(key => key === 'action' || key === 'username' || key === 'password');
      const username = typeof body.username === 'string' ? body.username : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!allowed || fields.length !== 3 || !username || !password) {
        return res.status(400).json({ error: allowed && fields.length < 3 ? '请同时填写账号和密码，或两项都留空' : '请求格式无效' });
      }
      const result = await connectLogin(uin, username, password);
      if (result.status === 'incomplete') return res.status(400).json({ error: '请同时填写账号和密码，或两项都留空' });
      if (result.status === 'rejected') return res.status(401).json({ error: '账号或密码错误' });
      if (result.status !== 'connected') return res.status(400).json({ error: '微信身份无效' });
      return res.status(200).json({ connected: true, account: result.account });
    }
  } catch {
    return res.status(503).json({ error: '绑定服务暂不可用，请稍后重试' });
  }
  try {
    if (body.action === 'query-bonfit' && sameFields(fields, body.project === undefined
      ? ['action', 'end_date', 'start_date'] : ['action', 'end_date', 'project', 'start_date'])
      && typeof body.start_date === 'string' && typeof body.end_date === 'string'
      && (body.project === undefined || typeof body.project === 'string')) {
      return send(await queryBonfit(uin, { startDate: body.start_date, endDate: body.end_date, project: body.project }));
    }
    if (body.action === 'preview-bonfit-day' && typeof body.date === 'string' && typeof body.op === 'string' && typeof body.project === 'string'
      && sameFields(fields, body.op === 'replace' ? ['action', 'date', 'op', 'project', 'replacement'] : ['action', 'date', 'op', 'project'])
      && (body.replacement === undefined || typeof body.replacement === 'string')) {
      return send(await previewBonfitDay(uin, { date: body.date, op: body.op, project: body.project, replacement: typeof body.replacement === 'string' ? body.replacement : undefined }));
    }
    if ((body.action === 'commit-bonfit-day' || body.action === 'cancel-bonfit-preview')
      && sameFields(fields, ['action', 'preview_id']) && typeof body.preview_id === 'string') {
      return send(await (body.action === 'commit-bonfit-day' ? commitBonfitDay(uin, body.preview_id) : cancelBonfitPreview(uin, body.preview_id)));
    }
    if (body.action === 'list-bonfit-library' && fields.length === 1) return send(await listBonfitLibrary(uin));
    if (body.action === 'preview-bonfit-gender' && sameFields(fields, ['action', 'gender']) && typeof body.gender === 'string') {
      return send(await previewBonfitGender(uin, body.gender));
    }
    if (body.action === 'preview-bonfit-plan' && sameFields(fields, ['action', 'rules']) && validPlan(body.rules)) {
      return send(await previewBonfitPlan(uin, body.rules as { project: string; weekdays: number[] }[]));
    }
    if (body.action === 'preview-bonfit-project' && typeof body.op === 'string' && typeof body.name === 'string'
      && (body.op === 'add' ? sameFields(fields, ['action', 'name', 'op'])
        : body.op === 'rename' && sameFields(fields, ['action', 'name', 'op', 'replacement']) && typeof body.replacement === 'string')) {
      return send(await previewBonfitProject(uin, { op: body.op, name: body.name, replacement: typeof body.replacement === 'string' ? body.replacement : undefined }));
    }
    if (recordPreview(body, fields)) {
      return send(await previewBonfitRecord(uin, {
        date: String(body.date),
        ...(Array.isArray(body.changes) ? { changes: body.changes as BonfitProjectChange[] } : {}),
        ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
        ...(typeof body.completed === 'boolean' ? { completed: body.completed } : {}),
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
      }));
    }
  } catch {
    return res.status(503).json({ error: '运动记录暂不可用，请稍后重试' });
  }
  return res.status(400).json({ error: '请求无效' });
}

function sameFields(fields: string[], expected: string[]) {
  return fields.length === expected.length && expected.every(key => fields.includes(key));
}

function recordPreview(body: Record<string, unknown>, fields: string[]) {
  if (body.action !== 'preview-bonfit-record' || typeof body.date !== 'string') return false;
  const allowed = ['action', 'changes', 'completed', 'date', 'effort', 'note'];
  if (!fields.every(key => allowed.includes(key)) || !['changes', 'completed', 'effort', 'note'].some(key => fields.includes(key))) return false;
  if (fields.includes('effort') && typeof body.effort !== 'string') return false;
  if (fields.includes('completed') && typeof body.completed !== 'boolean') return false;
  if (fields.includes('note') && typeof body.note !== 'string') return false;
  return !fields.includes('changes') || validChanges(body.changes);
}

function validPlan(value: unknown): value is { project: string; weekdays: number[] }[] {
  if (!Array.isArray(value) || value.length > 30) return false;
  return value.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const rule = item as Record<string, unknown>;
    return Object.keys(rule).length === 2 && typeof rule.project === 'string' && Array.isArray(rule.weekdays)
      && rule.weekdays.every(day => Number.isInteger(day));
  });
}

function validChanges(value: unknown): value is BonfitProjectChange[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 30) return false;
  return value.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const change = item as Record<string, unknown>;
    const keys = Object.keys(change);
    if (typeof change.op !== 'string' || typeof change.project !== 'string') return false;
    if (change.op === 'replace') return keys.length === 3 && typeof change.replacement === 'string';
    return keys.length === 2 && keys.every(key => key === 'op' || key === 'project');
  });
}

// 默认只读；仅显式写授权且已绑定的当前工具/用户可预览、取消运动日记录。
// 原子保存事务未验证前关闭提交。不能替换现有绑定、创建游客或回退到仅微信号身份。
async function handleMiniTool(req: VercelRequest, res: VercelResponse, wxUin: string, scoped = false) {
  const body = jsonBody(req);
  if (!body) return res.status(400).json({ error: '请求格式无效' });
  let uin = wxUin;
  if (scoped) {
    // appuin 已包含在微信服务签名正文内。只使用验签结果，不从查询参数或浏览器会话取身份。
    if (typeof body.appuin !== 'string') return res.status(403).json({ error: '缺少小工具身份' });
    const subject = bindingSubject(`mt:${body.appuin}:${wxUin}`);
    if (!subject) return res.status(403).json({ error: '小工具身份无效' });
    uin = subject;
  }
  const fieldList = Object.keys(body).filter(k => !scoped || k !== 'appuin').sort();
  const fields = fieldList.join(',');
  const denied = (decision: 'unbound' | 'readonly') => decision === 'unbound'
    ? res.status(403).json({ error: '当前微信还没有绑定 Bon 账号', code: 'UNBOUND' })
    : res.status(403).json({ error: '当前小工具未获编辑授权', code: 'READ_ONLY' });
  try {
    if (body.action === 'connection-status' && (fields === 'action'
        || (fields === 'action,capability' && typeof body.capability === 'string'))) {
      const capability = fields === 'action,capability';
      if (capability && body.capability !== MINITOOL_WRITE_SCOPE) return res.status(400).json({ error: '请求无效', code: 'INVALID' });
      if (scoped) {
        const snapshot = await readCalendarBinding(uin);
        if (snapshot.status === 'read-revoked') {
          const result = calendarReadDenied(snapshot);
          return res.status(result.status).json(result.body);
        }
        if (snapshot.status === 'unbound') return res.status(200).json({ connected: false, canBind: true,
          ...(capability ? { writable: false } : {}) });
        const decision = capability ? await miniToolWriteDecision(uin) : null;
        const changed = await checkCalendarBinding(snapshot);
        if (changed) return res.status(changed.status).json(changed.body);
        return res.status(200).json({ connected: true, canBind: false, cacheScope: snapshot.cacheScope,
          ...(capability ? { writable: decision?.status === 'ok' } : {}) });
      }
      const { connected } = await connectionStatus(uin);
      return res.status(200).json({ connected, canBind: !connected, ...(capability ? { writable: false } : {}) });
    }
    if (fields === 'action,code' && body.action === 'bind-minitool' && typeof body.code === 'string') {
      const result = await consumeBindCode(uin, body.code, Date.now(), scoped ? 'approved-tool' : 'minitool');
      if (result === 'conflict') return res.status(409).json({ error: '当前微信已绑定，请刷新' });
      if (result !== 'bound') return res.status(400).json({ error: '请重新生成小工具绑定码' });
      return res.status(200).json({ bound: true });
    }
    if (fields === 'action' && body.action === 'list-bonfit-library') {
      const result = await listBonfitLibrary(uin, true);
      return res.status(result.status).json(result.body);
    }
    if (body.action === 'query-bonfit'
        && (fields === 'action,end_date,start_date' || fields === 'action,end_date,project,start_date')
        && typeof body.start_date === 'string' && typeof body.end_date === 'string'
        && (body.project === undefined || typeof body.project === 'string')) {
      const startTime = Date.parse(`${body.start_date}T00:00:00Z`);
      const endTime = Date.parse(`${body.end_date}T00:00:00Z`);
      if (!Number.isFinite(startTime) || !Number.isFinite(endTime)
          || new Date(startTime).toISOString().slice(0, 10) !== body.start_date
          || new Date(endTime).toISOString().slice(0, 10) !== body.end_date
          || endTime < startTime || endTime - startTime >= 366 * 86_400_000) {
        return res.status(400).json({ code: 'INVALID', error: '查询范围最多366天' });
      }
      const segments: { start: string; end: string }[] = [];
      for (let month = body.start_date.slice(0, 7); month <= body.end_date.slice(0, 7);) {
        const next = new Date(`${month}-01T00:00:00Z`);
        next.setUTCMonth(next.getUTCMonth() + 1);
        const end = next.toISOString().slice(0, 7);
        segments.push({ start: month === body.start_date.slice(0, 7) ? body.start_date : `${month}-01`,
          end: month === body.end_date.slice(0, 7) ? body.end_date : new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10) });
        if (end === month) break;
        month = end;
      }
      const days: { date: string }[] = [];
      let cacheScope: string | undefined;
      for (const segment of segments) {
        const result = await queryBonfit(uin, {
          startDate: segment.start, endDate: segment.end,
          ...(typeof body.project === 'string' ? { project: body.project } : {}),
        }, true, scoped);
        if (result.status !== 200) return res.status(result.status).json(result.body);
        days.push(...result.body.days as { date: string }[]);
        if (result.body.cacheScope) {
          if (cacheScope && cacheScope !== result.body.cacheScope) return res.status(409).json({ code: 'CONFLICT' });
          cacheScope = result.body.cacheScope;
        }
      }
      if (new Set(days.map(day => day.date)).size !== days.length) return res.status(400).json({ code: 'INVALID' });
      return res.status(200).json({ bound: true, days, count: days.length,
        ...(cacheScope ? { cacheScope } : {}) });
    }
    if(body.action==='query-result'&&scoped&&fields==='action,result_ref'&&typeof body.result_ref==='string'){
      const result=await queryMiniToolResult(uin,body.result_ref);return res.status(result.status).json(result.body);
    }
    if (body.action === 'preview-bonfit-day') {
      if (!scoped) return res.status(403).json({ error: '该服务仅允许查询', code: 'READ_ONLY' });
      const decision = await miniToolWriteDecision(uin);
      if (decision.status !== 'ok') return denied(decision.status);
      const resultCapability=body.result_capability==='c10-r1';
      const previewFields=fieldList.filter(k=>k!=='result_capability');
      if(body.result_capability!==undefined&&!resultCapability)return res.status(400).json({code:'INVALID'});
      if (typeof body.date !== 'string' || typeof body.op !== 'string' || typeof body.project !== 'string'
          || !sameFields(previewFields, body.op === 'replace'
            ? ['action', 'date', 'op', 'project', 'replacement']
            : ['action', 'date', 'op', 'project'])
          || (body.replacement !== undefined && typeof body.replacement !== 'string')) {
        return res.status(400).json({ error: '请求无效', code: 'INVALID' });
      }
      const result = await previewMiniToolDay(decision.auth, {
        date: body.date, op: body.op, project: body.project,resultCapability,
        replacement: typeof body.replacement === 'string' ? body.replacement : undefined,
      }, Date.now());
      return res.status(result.status).json(result.body);
    }
    if (body.action === 'commit-bonfit-day') {
      if (!scoped) return res.status(403).json({ error: '该服务仅允许查询', code: 'READ_ONLY' });
      const decision = await miniToolWriteDecision(uin);
      if (decision.status !== 'ok') return denied(decision.status);
      if (!sameFields(fieldList, ['action', 'preview_id']) || typeof body.preview_id !== 'string') {
        return res.status(400).json({ error: '请求无效', code: 'INVALID' });
      }
      const result = await commitMiniToolDay(decision.auth, body.preview_id, Date.now());
      return res.status(result.status).json(result.body);
    }
    if (body.action === 'cancel-bonfit-preview') {
      if (!scoped) return res.status(403).json({ error: '该服务仅允许查询', code: 'READ_ONLY' });
      if (!sameFields(fieldList, ['action', 'preview_id']) || typeof body.preview_id !== 'string') {
        return res.status(400).json({ error: '请求无效', code: 'INVALID' });
      }
      const result = await cancelMiniToolPreview(uin, body.preview_id, Date.now());
      return res.status(result.status).json(result.body);
    }
    return res.status(403).json({ error: '该服务仅允许查询' });
  } catch {
    return res.status(503).json({ error: '服务暂不可用，请稍后重试', code: 'UPSTREAM' });
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: '请求方式不支持' });
  }
  const caller = await authenticateBonfitAgent(req);
  if (caller.status === 'unconfigured') return res.status(401).json({ error: '服务身份未配置' });
  if (caller.status !== 'ok') return res.status(401).json({ error: '服务身份无效' });
  if (caller.readOnly) return handleMiniTool(req, res, caller.wxUin, caller.miniTool);
  return handleBonfitAgent(req, res, caller.wxUin);
}
