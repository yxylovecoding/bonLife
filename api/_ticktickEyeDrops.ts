import ICAL from 'ical.js';
import { dateTimeFormatter } from './_dateTimeFormat.js';
import { wallTimeInstant } from './_calendarTimezone.js';
import { hasHiddenTag } from './_ticktickHiddenTag.js';
import { isPendingTickTickTask } from './_ticktickTaskState.js';
import type { TickTickTask } from './_ticktickTrips.js';

export const isEyeDrops = (task: TickTickTask) => task.title.normalize('NFKC').trim() === '眼药水'
  && task.isAllDay === false && Boolean(task.repeatFlag) && isPendingTickTickTask(task)
  && !task.tags?.some(tag => tag.normalize('NFKC').trim().toLowerCase() === 'routine');

function instant(value: string, zone: string) {
  try {
    return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : wallTimeInstant(value, zone));
  } catch { return NaN; }
}

// Only protect the occurrence actually advanced by this rule. Other future
// dates still participate in the regular location and minimum-interval rules.
export function eyeDropStamp(task: TickTickTask) {
  const zone = task.timeZone || 'Asia/Shanghai';
  return JSON.stringify([task.projectId, task.id, zone, task.repeatFlag, String(task.repeatFrom ?? ''),
    task.startDate && instant(task.startDate, zone), task.dueDate && instant(task.dueDate, zone)]);
}

function nextOccurrence(task: TickTickTask, due: number, zone: string, now: number) {
  const rule = task.repeatFlag!.replace(/^RRULE:/i, '');
  if (!/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;|$)/.test(rule) || /(?:^|;)(COUNT|UNTIL)=/.test(rule) || task.items?.length) {
    throw new Error('眼药水重复规则不支持安全跳过，保留原任务');
  }
  const format = dateTimeFormatter('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const parts = Object.fromEntries(format.formatToParts(due).map(p => [p.type, p.value]));
  const local = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  const iterator = ICAL.Recur.fromString(rule).iterator(ICAL.Time.fromDateTimeString(local));
  for (let i = 0; i < 10000; i++) {
    const next = iterator.next();
    if (!next) break;
    const target = instant(next.toString(), zone);
    if (!Number.isFinite(target)) break;
    if (target > now) return target;
  }
  throw new Error('眼药水下一次日期无法确认，保留原任务');
}

// The caller supplies only candidates allowed by the ordinary visibility rules.
// A preview can fill an empty slot, but cannot displace a due reminder.
export function eyeDropVisibilityHolds(tasks: TickTickTask[], today: string, now: Date, fallbackZone = 'Asia/Shanghai') {
  const midnight = Date.parse(today + 'T00:00:00+08:00');
  const candidates = tasks.filter(isEyeDrops).map(task => ({
    id: task.id, time: instant(task.dueDate || task.startDate || '', task.timeZone || fallbackZone),
  })).filter(t => t.time >= midnight && t.time < midnight + 86400000);
  const due = candidates.filter(t => t.time <= now.getTime());
  const [keep] = due.length
    ? due.sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
    : candidates.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  return new Set(candidates.filter(t => t !== keep).map(t => t.id));
}

export function eyeDropAdvances(tasks: TickTickTask[], today: string, now: Date, fallbackZone = 'Asia/Shanghai') {
  const midnight = Date.parse(today + 'T00:00:00+08:00');
  const due = tasks.filter(task => isEyeDrops(task) && !hasHiddenTag(task) && (task.dueDate || task.startDate))
    .map(task => {
      const zone = task.timeZone || fallbackZone;
      return { task, zone, time: instant(task.dueDate || task.startDate!, zone) };
    }).filter(({ time }) => time >= midnight && time < midnight + 86400000 && time <= now.getTime())
    .sort((a, b) => b.time - a.time || a.task.id.localeCompare(b.task.id));
  return due.slice(1).map(({ task, time, zone }) => {
    const delta = nextOccurrence(task, time, zone, now.getTime()) - time;
    const next = { ...task };
    for (const key of ['startDate', 'dueDate'] as const) {
      if (task[key]) next[key] = new Date(instant(task[key], zone) + delta).toISOString();
    }
    return next;
  });
}
