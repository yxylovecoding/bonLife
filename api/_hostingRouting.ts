import { vercelOnlyWindow } from '../src/utils/hostingRouting.js';

export function vercelExecutesJobs() {
  return process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production' && vercelOnlyWindow();
}

// Interactive work stays on the production web deployment. For previews the
// forwarding handler rejects protected operations before making any request.
export function forwardJobsToRender(kind: 'web' | 'orche') {
  if (process.env.VERCEL !== '1') return false;
  if (process.env.VERCEL_ENV !== 'production') return true;
  return kind === 'orche' && !vercelExecutesJobs();
}
