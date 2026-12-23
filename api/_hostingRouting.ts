import { vercelOnlyWindow } from '../src/utils/hostingRouting.js';

export function vercelExecutesJobs() {
  return process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production' && vercelOnlyWindow();
}

export function forwardJobsToRender() {
  return process.env.VERCEL === '1' && !vercelExecutesJobs();
}
