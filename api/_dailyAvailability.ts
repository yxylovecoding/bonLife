import { dateTimeFormatter } from './_dateTimeFormat.js';
import { precedes } from './_rulePolicy.js';
import { hasHiddenTag } from './_ticktickHiddenTag.js';
import { wallTimeInstant } from './_calendarTimezone.js';
import type { OutlookAvailability } from '../src/utils/outlookCalendar.js';
import type { TickTickTask } from './_ticktickTrips.js';
import type { TickTickPlanReservation } from '../src/utils/tickTickPlanDetails.js';

export type AvailabilityProfile = 'day' | 'evening' | 'calendar';
export const availabilityProfile = (value: unknown): AvailabilityProfile => value === 'evening' || value === 'calendar' ? value : 'day';
export type TimeSlot = [number, number];
const minute = 60_000;
const titleKey = (title: string) => title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const localDay = (value: string | undefined, timezone: string) => value && Number.isFinite(Date.parse(value))
  ? dateTimeFormatter('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value))
  : undefined;
const normalizedTags = (task: TickTickTask) => (task.tags ?? []).map((tag) => tag.normalize('NFKC').trim().toLowerCase());
const taskDay = (task: TickTickTask, timezone: string) => localDay(task.dueDate ?? task.startDate, timezone);
const taskInterval = (task: TickTickTask, estimate: (task: TickTickTask) => number): TimeSlot | null => {
  if (task.isAllDay !== false) return null;
  const start = Date.parse(task.startDate ?? task.dueDate ?? '');
  if (!Number.isFinite(start)) return null;
  const end = Date.parse(task.dueDate ?? '');
  return [start, end > start ? end : start + estimate(task) * minute];
};
export const slotMinutes = (slots: TimeSlot[]) => slots.reduce((sum, [start, end]) => sum + (end - start) / minute, 0);
export function freeSlots(windows: TimeSlot[], busy: TimeSlot[]): TimeSlot[] {
  let slots = windows.map(([start, end]) => [start, end] as TimeSlot);
  for (const [start, end] of busy) slots = slots.flatMap(([from, to]): TimeSlot[] => {
    if (end <= from || start >= to) return [[from, to]];
    return [...(from < start ? [[from, start] as TimeSlot] : []), ...(end < to ? [[end, to] as TimeSlot] : [])];
  });
  return slots;
}
export function occupySlots(slots: TimeSlot[], minutes: number, contiguous = true): boolean {
  if (contiguous) {
    const slot = slots.find(([start, end]) => end - start >= minutes * minute);
    if (!slot) return false;
    slot[0] += minutes * minute;
  } else {
    let remaining = minutes * minute;
    for (const slot of slots) {
      const used = Math.min(remaining, slot[1] - slot[0]);
      slot[0] += used; remaining -= used;
    }
  }
  return true;
}

export function dayAvailability(options: {
  calendar: OutlookAvailability;
  day: string;
  today: string;
  timezone?: string;
  now?: Date;
  profile?: AvailabilityProfile;
  tasks: TickTickTask[];
  fixed: TickTickTask[];
  completed: TickTickTask[];
  estimate: (task: TickTickTask) => number;
}) {
  const { calendar, day, today, tasks, fixed, completed, estimate } = options;
  const timezone = options.timezone ?? 'Asia/Shanghai';
  if (day < calendar.startDate || day >= calendar.endDate) throw new Error('Outlook 日程范围不足，未调整每日安排');
  const profile = options.profile ?? 'day';
  // One calculation per boundary within this day; every event uses the same
  // midnight/end-of-day instants, including on DST transition days.
  const boundaries = new Map<number, number>();
  const at = (hour: number) => {
    if (!boundaries.has(hour)) boundaries.set(hour,
      Date.parse(wallTimeInstant(`${day}T${String(hour).padStart(2, '0')}:00:00`, timezone)));
    return boundaries.get(hour)!;
  };
  const now = day === today ? (options.now?.getTime() ?? Date.now()) : at(0);
  // Meal/rest windows are explicit preferences, including in calendar mode.
  const windows: TimeSlot[] = (profile === 'calendar' ? [[0, 11], [14, 18], [20, 24]] : profile === 'evening' ? [[20, 22]] : [[9, 11], [14, 18], [20, 22]])
    .map(([start, end]) => [at(start), at(end)]);
  const events = calendar.events.filter((event) => Date.parse(event.start) < at(24) && Date.parse(event.end) > at(0));
  const busy: TimeSlot[] = events.map((event) => [Date.parse(event.start), Date.parse(event.end)]);
  // Availability contains timed events only. All-day events and scene labels
  // do not imply occupied hours; scene eligibility is handled by the caller.
  const relevant = tasks.filter((task) => !normalizedTags(task).includes('不关我事'));
  const dueForDay = (task: TickTickTask) => {
    const dated = taskDay(task, timezone);
    return Boolean(dated && (day === today ? dated <= day : dated === day));
  };
  const important = tasks.filter((task) => precedes('important', 'daily-plan') && (task.status ?? 0) === 0 && (task.priority ?? 0) >= 5
    && !hasHiddenTag(task) && !normalizedTags(task).includes('routine') && dueForDay(task));
  // Medium priority is resident. Its occupied time is removed before idle fill,
  // using the same slot rules as high priority, but it stays out of the important list.
  const medium = [...new Map([...tasks, ...fixed].map((task) => [task.id, task])).values()].filter((task) =>
    (task.status ?? 0) === 0 && (task.priority ?? 0) === 3 && !hasHiddenTag(task)
    && !normalizedTags(task).includes('routine') && !normalizedTags(task).includes('不关我事') && dueForDay(task));
  const commitments = [...new Map([...important, ...medium, ...fixed].map((task) => [task.id, task])).values()];
  const titleCounts = new Map<string, number>();
  for (const task of [...commitments, ...completed]) titleCounts.set(titleKey(task.title), (titleCounts.get(titleKey(task.title)) ?? 0) + 1);
  const matchingEvent = (task: TickTickTask) => {
    if (titleCounts.get(titleKey(task.title)) !== 1) return undefined;
    const matching = events.filter((event) => titleKey(event.title) === titleKey(task.title));
    // Identical copies across calendars count as the same reservation; ambiguous occurrences do not.
    const unique = [...new Map(matching.map((event) => [`${event.start}/${event.end}`, event])).values()];
    return unique.length === 1 ? unique[0] : undefined;
  };
  const timed = new Map<TickTickTask, TimeSlot>();
  const addTimedTask = (task: TickTickTask) => {
    const interval = taskInterval(task, estimate);
    if (!interval || matchingEvent(task)) return;
    busy.push(interval);
    if (day === today) timed.set(task, interval);
  };
  for (const task of new Set([...relevant, ...important, ...medium, ...completed])) addTimedTask(task);
  const uncovered = (task: TickTickTask, from = at(0)) => {
    const event = matchingEvent(task);
    if (event && Date.parse(event.end) > from) return 0;
    const interval = taskInterval(task, estimate);
    // A missed appointment is still unfinished work. Only an ongoing/future
    // reservation covers it when computing the time left in this run.
    if (!event && interval && interval[0] < at(24) && interval[1] > from) return 0;
    return estimate(task);
  };
  // Reserve unfinished important work before ordinary tasks. Existing future
  // calendar/task reservations cover the work once; missed ones do not.
  const importantReservations = important.map(task => ({ task, additionalMinutes: uncovered(task, now) }));
  const importantAdditionalMinutes = importantReservations.reduce((sum, item) => sum + item.additionalMinutes, 0);
  const fullDayImportantMinutes = important.reduce((sum, task) => sum + uncovered(task), 0);
  const mediumReservations = medium.map(task => ({ task, additionalMinutes: uncovered(task, now) }));
  const mediumAdditionalMinutes = mediumReservations.reduce((sum, item) => sum + item.additionalMinutes, 0);
  const fullDayMediumMinutes = medium.reduce((sum, task) => sum + uncovered(task), 0);
  const fixedOrdinary = fixed.filter(task => (task.priority ?? 0) <= 1);
  const fixedReservations = fixedOrdinary.map(task => ({ task, additionalMinutes: uncovered(task, now) }));
  const reserved = fixedReservations.reduce((sum, item) => sum + item.additionalMinutes, 0);
  const fullDayReserved = fixedOrdinary.reduce((sum, task) => sum + uncovered(task), 0);
  const completedMinutes = completed.reduce((sum, task) => sum + uncovered(task), 0);
  const full = freeSlots(windows, busy);
  const slots = full.map(([start, end]): TimeSlot => [Math.max(start, now), end]).filter(([start, end]) => end > start);
  const remainingWindows = windows.map(([start, end]): TimeSlot => [Math.max(start, now), end]).filter(([start, end]) => end > start);
  const windowMinutes = Math.floor(slotMinutes(remainingWindows));
  occupySlots(slots, importantAdditionalMinutes + mediumAdditionalMinutes + reserved, false);
  const totalMinutes = Math.floor(Math.max(0, slotMinutes(full) - fullDayReserved - fullDayImportantMinutes - fullDayMediumMinutes));
  const remainingMinutes = Math.floor(slotMinutes(slots));
  const windowFullMinutes = Math.floor(slotMinutes(windows));
  const unmatchedBusy = events.filter(e => ![...commitments, ...completed].some(t => matchingEvent(t) === e))
    .map(e => [Date.parse(e.start), Date.parse(e.end)] as TimeSlot);
  const unmatchedEventMinutes = windowFullMinutes - Math.floor(slotMinutes(freeSlots(windows, unmatchedBusy)));
  const calendarEvents = events.filter((event) => Date.parse(event.end) > now).map((event) => {
    const eventStart = Math.max(Date.parse(event.start), now);
    const eventEnd = Date.parse(event.end);
    return { title: event.title, start: event.start, end: event.end,
      overlapMinutes: Math.floor(windows.reduce((sum, [start, end]) => sum + Math.max(0,
        Math.min(end, eventEnd) - Math.max(start, eventStart)) / minute, 0)) };
  });
  // Only count Outlook events whose end is after `now`, deduplicating overlapping/duplicate
  // intervals via union over the already-clamped remaining windows.
  const calendarBusy: TimeSlot[] = events.filter((event) => Date.parse(event.end) > now)
    .map((event) => [Math.max(Date.parse(event.start), now), Date.parse(event.end)] as TimeSlot);
  const afterCalendar = freeSlots(remainingWindows, calendarBusy);
  const calendarOccupiedMinutes = Math.max(0, windowMinutes - Math.floor(slotMinutes(afterCalendar)));
  const displayedFreeMinutes = Math.max(0, windowMinutes - calendarOccupiedMinutes);
  const importantBusy = important.flatMap((task): TimeSlot[] => {
    const interval = taskInterval(task, estimate);
    return interval && !matchingEvent(task) ? [interval] : [];
  });
  const afterImportantIntervals = Math.floor(slotMinutes(freeSlots(remainingWindows, [...calendarBusy, ...importantBusy])));
  const importantOccupiedMinutes = displayedFreeMinutes - afterImportantIntervals + importantAdditionalMinutes;
  const freeAfterImportantMinutes = Math.max(0, displayedFreeMinutes - importantOccupiedMinutes);
  const taskReservations = new Map<string, TickTickPlanReservation>();
  if (day === today) {
    const row = (task: TickTickTask) => {
      const key = JSON.stringify([task.projectId, task.id]);
      let item = taskReservations.get(key);
      if (!item) {
        // 军师方案 C：构造时按任务标签（hidden/bon-hidden）标注隐藏项——受限响应面据此
        // 剥离身份；占时计算（taskOccupiedMinutes 等）仍含隐藏项，不受标注影响。
        item = { id: task.id, projectId: task.projectId, title: task.title, intervals: [], additionalMinutes: 0, hidden: hasHiddenTag(task) };
        taskReservations.set(key, item);
      }
      return item;
    };
    for (const [task, [start, end]] of timed) {
      for (const [from, to] of afterCalendar) {
        const left = Math.max(start, from), right = Math.min(end, to);
        if (right > left) row(task).intervals.push({ start: new Date(left).toISOString(), end: new Date(right).toISOString() });
      }
    }
    for (const { task, additionalMinutes } of [...importantReservations, ...mediumReservations, ...fixedReservations]) {
      const event = matchingEvent(task);
      const coveredByCalendar = Boolean(event && Date.parse(event.end) > now);
      if (additionalMinutes > 0 || coveredByCalendar) {
        const item = row(task);
        item.additionalMinutes += additionalMinutes;
        if (coveredByCalendar) item.coveredByCalendar = true;
        const interval = timed.get(task);
        if (additionalMinutes > 0 && interval && interval[1] <= now) {
          item.elapsedInterval = { start: new Date(interval[0]).toISOString(), end: new Date(interval[1]).toISOString() };
        }
      }
    }
  }
  return { totalMinutes, remainingMinutes, completedMinutes, slots, unmatchedEventMinutes, breakdown: {
    clockRemainingMinutes: Math.max(0, Math.floor((at(24) - now) / minute)), remainingWindows, calendarEvents,
    windowMinutes, occupiedMinutes: calendarOccupiedMinutes, freeMinutes: displayedFreeMinutes,
    importantReservations, importantAdditionalMinutes, importantReservationEnabled: true,
    importantOccupiedMinutes, freeAfterImportantMinutes,
    ...(day === today ? {
      taskReservations: [...taskReservations.values()],
      taskOccupiedMinutes: Math.max(0, slotMinutes(afterCalendar) - slotMinutes(freeSlots(afterCalendar, [...timed.values()]))),
      taskAdditionalMinutes: importantAdditionalMinutes + mediumAdditionalMinutes + reserved,
    } : {}),
    fixedAdditionalMinutes: reserved, afterReservationsMinutes: remainingMinutes, bufferMinutes: 0, allocationRatio: 1,
  } };
}
