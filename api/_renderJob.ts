import type { VercelRequest, VercelResponse } from '@vercel/node';
import { readSession, sameOrigin, sessionCookie } from './_auth.js';

const origin = 'https://bonbills.onrender.com';
type Route = 'bonlife' | 'bonfit-bind' | 'ticktick-trips' | 'outlook-calendar' | 'sync-monthly-backup';

// The caller chooses the endpoint. Never resolve a browser-provided URL or
// forward scheduler credentials, other cookies, redirects or proxy headers.
export async function renderJob(req: VercelRequest, res: VercelResponse, route: Route) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (process.env.VERCEL_ENV !== 'production') return res.status(403).json({ error: '仅正式环境可提交' });
  if (!sameOrigin(req)) return res.status(403).json({ error: '请求来源无效' });
  const cookie = sessionCookie(req);
  if (!cookie) return res.status(401).json({ error: 'unauthorized' });
  const session = await readSession(req);
  const expected = req.headers['x-bonbills-account'];
  if (!session?.accountId || expected !== undefined && expected !== session.accountId)
    return res.status(401).json({ error: '请先登录' });

  const url = new URL('/api/' + route, origin);
  if (route === 'ticktick-trips' || route === 'outlook-calendar') {
    for (const key of ['action', 'format', 'app', 'calendars']) {
      const value = req.query[key];
      if (value === undefined) continue;
      if (typeof value !== 'string') return res.status(400).json({ error: '请求参数无效' });
      url.searchParams.set(key, value);
    }
  }
  try {
    const response = await fetch(url, {
      method: req.method, redirect: 'error', signal: AbortSignal.timeout(route === 'ticktick-trips' ? 280_000 : 55_000),
      headers: { Cookie: cookie.name + '=' + cookie.token, 'X-BonBills-Account': session.accountId,
        Origin: origin, 'Content-Type': 'application/json' },
      body: req.method === 'GET' ? undefined : typeof req.body === 'string' ? req.body : JSON.stringify(req.body),
    });
    if (!response.headers.get('content-type')?.startsWith('application/json')) throw new Error('Unexpected response');
    return res.status(response.status).json(await response.json());
  } catch {
    // An interrupted connection can follow a successful write. Never replay it.
    return res.status(502).json({ error: '处理结果暂未确认，请稍后查看' });
  }
}
