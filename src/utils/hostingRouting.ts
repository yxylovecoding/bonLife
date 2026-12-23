// Beijing time: 2026-12-23 00:00 through 2026-12-31 23:59:59.
// Both the application and the existing scheduler use the same window.
export const VERCEL_ONLY_FROM = Date.parse('2026-12-22T16:00:00Z');
export const VERCEL_ONLY_UNTIL = Date.parse('2026-12-31T16:00:00Z');

export function vercelOnlyWindow(now = Date.now()) {
  return now >= VERCEL_ONLY_FROM && now < VERCEL_ONLY_UNTIL;
}
