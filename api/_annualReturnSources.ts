import type { VercelRequest, VercelResponse } from '@vercel/node';
import { kv } from './_accountKv.js';
import { withCalendarWriteLock } from './_bonCal/repository.js';
import { ANNUAL_RETURN_SOURCES_KEY, validateAnnualReturnInput, upsertAnnualReturnSource, type AnnualReturnSource } from '../src/utils/annualReturnSources.js';

export async function annualReturnSourcesRoute(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET') {
    return res.status(200).json({ sources: await kv.get<AnnualReturnSource[]>(ANNUAL_RETURN_SOURCES_KEY) ?? [] });
  }
  if (req.method !== 'PUT') return res.status(405).json({ error: 'method not allowed' });
  let input;
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const currentYear = Number(new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Asia/Shanghai' }).format(new Date()));
    input = validateAnnualReturnInput(body, currentYear);
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : '年度收益明细格式无效' });
  }

  return withCalendarWriteLock(async () => {
    const previous = await kv.get<AnnualReturnSource[]>(ANNUAL_RETURN_SOURCES_KEY) ?? [];
    const next = upsertAnnualReturnSource(previous, input, new Date().toISOString());
    if (next !== previous) {
      // Preserve the previous source statement set and write the new version atomically.
      await kv.mset({ [ANNUAL_RETURN_SOURCES_KEY]: next, [ANNUAL_RETURN_SOURCES_KEY + ':before']: previous });
    }
    return res.status(200).json({ sources: next });
  });
}
