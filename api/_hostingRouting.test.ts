import { afterEach, expect, it, vi } from 'vitest';
import { forwardJobsToRender, vercelExecutesJobs } from './_hostingRouting';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('月底 Vercel 执行业务，元旦恢复转发，预览环境保持原有权限', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubEnv('VERCEL', '1');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.setSystemTime(new Date('2026-12-31T23:59:59+08:00'));
  expect(vercelExecutesJobs()).toBe(true);
  expect(forwardJobsToRender('orche')).toBe(false);
  vi.stubEnv('VERCEL_ENV', 'preview');
  expect(forwardJobsToRender('web')).toBe(true);
  expect(vercelExecutesJobs()).toBe(false);
  expect(forwardJobsToRender('orche')).toBe(true);
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.setSystemTime(new Date('2027-01-01T00:00:00+08:00'));
  expect(vercelExecutesJobs()).toBe(false);
  expect(forwardJobsToRender('orche')).toBe(true);
  expect(forwardJobsToRender('web')).toBe(false);
  vi.stubEnv('VERCEL', '');
  expect(forwardJobsToRender('orche')).toBe(false);
});
