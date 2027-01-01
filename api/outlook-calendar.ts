import { withRulePolicy, hasRulePolicy } from './_rulePolicy.js';
import { readSchedulingRules } from './_schedulingRules.js';
import { privateJson } from './_privateCache.js';
import { renderJob } from './_renderJob.js';
import { forwardJobsToRender } from './_hostingRouting.js';
import { withAccountScope } from './_accountRoute.js';
import { randomUUID } from 'node:crypto';
import { kv } from './_accountKv.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authOk, sameOrigin } from './_auth.js';
import { decryptOutlookConnection, encryptOutlookConnection, parseOutlookInput, parseOutlookRange, readOutlookSnapshot } from './_outlookCalendar.js';
import { disconnectOutlookCalendar, OUTLOOK_CONNECTION_KEY as CONNECTION_KEY, outlookSyncError, saveOutlookSnapshot, type OutlookConnection as Connection } from './_outlookSync.js';
import { readBonCalContext } from './_bonCal/service.js';
import { BonCalConflict, markBonCalReadFailure, readBonCalInputs, saveBonCalUpload } from './_bonCal/repository.js';
import { googleCalendarStatus } from './_bonCal/google.js';

async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.query?.app === 'reading-mcp') return (await import('./_readingMcp.js')).default(req, res);
  if (Array.isArray(req.query?.app)) return res.status(400).json({ error: '请求参数无效' });
  if (forwardJobsToRender('web') && (req.method === 'POST' || req.method === 'PUT')
    && !['bonlife', 'bonclothes', 'notion-readinglist'].includes(String(req.query.app ?? '')))
    return renderJob(req, res, 'outlook-calendar');
  if (req.query?.app === 'write') return (await import('./_outlookWriteRoute.js')).default(req, res);
  if (req.query?.app === 'bonclothes') return (await import('./_bonClothesRoute.js')).default(req, res);
  if (req.query?.app === 'bonlife') return (await import('./_bonLifeRoute.js')).default(req, res);
  if (req.query?.app === 'notion-readinglist') return (await import('./_notionReadingListRoute.js')).default(req, res);
  res.setHeader('Cache-Control', 'private, no-store');
  if (!sameOrigin(req)) return res.status(403).json({ error: '请求来源无效' });
  if (!await authOk(req)) return res.status(401).json({ error: 'unauthorized' });
  if (req.query?.app === 'google') {
    const google = await import('./_googleCalendar.js');
    try {
      if (req.method === 'GET') return res.status(200).json(await google.googleCalendarStatus());
      if (req.method === 'DELETE') { await google.disconnectGoogleCalendar(); return res.status(200).json({ connected: false }); }
      if (req.method !== 'PUT') return res.status(405).json({ error: '请求方式无效' });
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      const connection = await kv.get<Connection>(CONNECTION_KEY);
      if (!connection) return res.status(400).json({ error: '请先连接 Outlook 订阅' });
      const input = decryptOutlookConnection(connection.encrypted, (process.env.SYNC_SECRET || '').trim());
      return res.status(200).json(await google.connectGoogleCalendar(body?.url, body?.secret, input.sources));
    } catch (error) {
      const message = error instanceof Error && /^(Google |请先连接|服务端连接)/.test(error.message)
        ? error.message : 'Google 备用日历连接失败';
      return res.status(502).json({ error: message });
    }
  }
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '')) return res.status(405).json({ error: 'method not allowed' });
  const secret = (process.env.SYNC_SECRET || '').trim();
  if (!hasRulePolicy()) return withRulePolicy(await readSchedulingRules(), () => handler(req, res));
  let observedConnection: Connection | undefined;
  try {
    if (req.query.action === 'context') {
      if (req.method === 'GET') {
        const { startDate, endDate } = parseOutlookRange(req.query.startDate, req.query.endDate);
        return res.status(200).json(await readBonCalContext(startDate, endDate, { repair: true }));
      }
      if (req.method === 'PATCH') {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        if (!body || typeof body.revision !== 'string' || !body.data || typeof body.data !== 'object') return res.status(400).json({ error: '日历修改无效' });
        const saved = await saveBonCalUpload(body.data, body.revision);
        return res.status(200).json({ revision: saved.revision, calendar: saved.calendar, tripSettings: saved.tripSettings, config: saved.config });
      }
      return res.status(405).json({ error: 'method not allowed' });
    }
    if (req.method === 'DELETE') {
      await disconnectOutlookCalendar();
      return res.status(200).json({ connected: false });
    }
    if (req.method === 'GET') {
      if (req.query?.action === 'diagnostics') {
        if (!await authOk(req, { ownerOnly: true })) return res.status(403).json({ error: 'forbidden' });
        const connection = await kv.get<Connection>(CONNECTION_KEY);
        if (!connection) return res.status(200).json({ connected: false });
        const input = decryptOutlookConnection(connection.encrypted, secret);
        const index = Number(req.query.source ?? 0);
        if (!Number.isInteger(index) || index < 0 || !input.sources[index]) return res.status(400).json({ error: '无效日历' });
        const { diagnoseOutlookSource } = await import('./_outlookDiagnostics.js');
        return res.status(200).json({ source: index, ...await diagnoseOutlookSource(input.sources[index].url) });
      }
      const connection = await kv.get<Connection>(CONNECTION_KEY);
      if (!connection) return privateJson(req, res, { connected: false });
      const input = decryptOutlookConnection(connection.encrypted, secret);
      return privateJson(req, res, { connected: true, connectionId: connection.id, policy: input.policy, rules: input.rules, google: await googleCalendarStatus(),
        calendars: { play: Boolean(input.playUrl), class: Boolean(input.classUrl) },
        sources: input.sources.map((s) => ({ name: s.name, kind: s.kind, hasUrl: true })) });
    }
    let body;
    try {
      body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      parseOutlookRange(body?.startDate, body?.endDate);
    } catch {
      return res.status(400).json({ error: '日历同步日期无效' });
    }
    const { startDate, endDate } = parseOutlookRange(body.startDate, body.endDate);
    const requestedAt = Date.now();
    if (req.method === 'PUT' || body.action === 'preview') {
      let input;
      try {
        if (req.method === 'PUT' && Array.isArray(body.sources)) {
          const current = await kv.get<Connection>(CONNECTION_KEY);
          if (current) {
            const saved = decryptOutlookConnection(current.encrypted, secret);
            body = { ...body, sources: body.sources.map((source: { name?: unknown; kind?: unknown; url?: unknown; hasUrl?: unknown }) => {
              if (source.url || source.hasUrl !== true) return source;
              const match = saved.sources.find(item => item.name === source.name && item.kind === source.kind);
              return match ? { ...source, url: match.url } : source;
            }) };
          }
        }
        input = parseOutlookInput(body);
      } catch (error) { return res.status(400).json({ error: error instanceof Error ? error.message : '连接信息无效' }); }
      const snapshot = await readOutlookSnapshot(input, startDate, endDate);
      if (body.action === 'preview' && req.method === 'POST') return res.status(200).json({ snapshot, policy: input.policy });
      const connection: Connection = { id: randomUUID(), encrypted: encryptOutlookConnection(input, secret) };
      await saveOutlookSnapshot(connection, snapshot, input.policy, requestedAt, true);
      const canonical = await readBonCalInputs();
      return res.status(200).json({ connected: true, connectionId: connection.id, snapshot, policy: input.policy, revision: canonical.revision, calendar: canonical.calendar, config: canonical.config, tripSettings: canonical.tripSettings });
    }
    const connection = await kv.get<Connection>(CONNECTION_KEY);
    if (!connection) return res.status(200).json({ connected: false });
    const input = decryptOutlookConnection(connection.encrypted, secret);
    observedConnection = connection;
    if (body.action === 'availability') {
      const snapshot = await readOutlookSnapshot(input, startDate, endDate, { startDate, endDate });
      return res.status(200).json({ connected: true, availability: snapshot.availability });
    }
    const snapshot = await readOutlookSnapshot(input, startDate, endDate);
    await saveOutlookSnapshot(connection, snapshot, input.policy, requestedAt);
    const canonical = await readBonCalInputs();
    return res.status(200).json({ connected: true, connectionId: connection.id, snapshot, policy: input.policy, revision: canonical.revision, calendar: canonical.calendar, config: canonical.config, tripSettings: canonical.tripSettings });
  } catch (error) {
    if (observedConnection) await markBonCalReadFailure(observedConnection, error);
    if (error instanceof BonCalConflict) return res.status(409).json({ error: error.message });
    if (req.query.action === 'google') return res.status(400).json({ error: error instanceof Error && /^Google|^请|^未找到/.test(error.message) ? error.message : 'Google 备用连接失败' });
    const message = outlookSyncError(error);
    return res.status(/^(连接已变更|日历已更新|日历正在同步)/.test(message) ? 409 : 502).json({ error: message });
  }
}

export default withAccountScope(handler);
