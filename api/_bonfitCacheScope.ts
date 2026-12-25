import { createHash } from 'node:crypto';
import { bindingModules, bindingSubject, isBonAccountId, wxBindKey, type WxBinding } from './_bonfitBind.js';
import { kv } from './_storage.js';

type CalendarBinding = { status: 'ok'; subject: string; binding: WxBinding; cacheScope: string };
type CalendarState = CalendarBinding | { status: 'unbound' | 'read-revoked' };

// 展示分区标识，不是身份凭据。只接受服务端已经验签的工具/微信主体及其绑定。
export function calendarBindingState(subject: string, binding: WxBinding | null): CalendarState {
  if (!bindingSubject(subject)?.startsWith('mt:') || !binding || binding.status !== 'active'
      || !isBonAccountId(binding.bonAccountId) || !binding.bindingId) return { status: 'unbound' };
  if (!bindingModules(binding).modules.includes('fit')) return { status: 'read-revoked' };
  const cacheScope = 'bfcs1_' + createHash('sha256').update(JSON.stringify([
    'bonfit-calendar-v1', subject, binding.bonAccountId, binding.bindingId,
  ])).digest('hex');
  return { status: 'ok', subject, binding, cacheScope };
}

export async function readCalendarBinding(subject: string): Promise<CalendarState> {
  return calendarBindingState(subject, await kv.get<WxBinding>(wxBindKey(subject)));
}

export function calendarReadDenied(state: Exclude<CalendarState, CalendarBinding>) {
  return { status: 403, body: state.status === 'read-revoked'
    ? { error: '当前绑定已失去运动日历读取权限', code: 'READ_REVOKED' }
    : { error: '当前微信还没有绑定 Bon 账号', code: 'UNBOUND' } };
}

// 必须比对读取数据时固定的绑定；不能查完后给旧账号的数据附上新绑定标识。
export async function checkCalendarBinding(snapshot: CalendarBinding) {
  const current = await readCalendarBinding(snapshot.subject);
  if (current.status !== 'ok') return calendarReadDenied(current);
  if (current.cacheScope !== snapshot.cacheScope) {
    return { status: 409, body: { error: '绑定已经变化，请刷新日历', code: 'CONFLICT' } };
  }
  return null;
}
