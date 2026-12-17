import { wallTimeInstant } from './_calendarTimezone.js';
import { syncRecurringTaskOutlook, type RecurringTaskEventOptions } from './_outlookRecurringTaskEvents.js';
import { localEventTime } from './_outlookTaskEvents.js';
import { estimateTaskMinutes } from './_ticktickDailyPlan.js';
import { taskLocationAllowed } from './_ticktickLocation.js';
import { isPendingTickTickTask } from './_ticktickTaskState.js';
import { calendarDateInTimeZone, type TickTickApi, type TickTickTask } from './_ticktickTrips.js';
import { isTrainingTitle, trainingName, trainingProjectName } from '../src/utils/lifeTraining.js';

const SUBJECT = '游泳';
export const SWIMMING_EVENT_PROPERTY = 'String {d9d1e730-7742-4a9c-91af-bab2a9a45f69} Name BonBillsSwimming';

function isSwimmingAppointmentTask(task: TickTickTask) {
  const title = trainingProjectName(task.title);
  return title === SUBJECT || (isTrainingTitle(title) && trainingName(title) === SUBJECT);
}

function taskInstant(value: string | undefined, timeZone: string) {
  if (!value) return NaN;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return Date.parse(value);
  try { return Date.parse(wallTimeInstant(value, timeZone)); } catch { return NaN; }
}

export function swimmingEventPlan(task: TickTickTask, today: string, calendarState: unknown) {
  if (!isSwimmingAppointmentTask(task) || !isPendingTickTickTask(task) || task.isAllDay !== false
    || task.tags?.some(tag => tag.normalize('NFKC').trim() === '不关我事')) return null;
  const timeZone = task.timeZone || 'Asia/Shanghai';
  const start = taskInstant(task.startDate || task.dueDate, timeZone);
  if (!Number.isFinite(start)) return null;
  const date = calendarDateInTimeZone(new Date(start).toISOString(), 'Asia/Shanghai');
  if (!date || date < today || !taskLocationAllowed(task, calendarState, date)) return null;
  const due = taskInstant(task.dueDate, timeZone);
  if (task.dueDate && (!Number.isFinite(due) || due < start)) return null;
  const end = due > start ? due : start + estimateTaskMinutes(task) * 60_000;
  return { subject: SUBJECT, start: localEventTime(start), end: localEventTime(end) };
}

export function syncSwimmingOutlook(api: TickTickApi, options: RecurringTaskEventOptions & { calendarState: unknown }) {
  return syncRecurringTaskOutlook(api, options, {
    calendarName: '干',
    timeSource: 'task', completionBySeries: true,
    subject: SUBJECT, propertyId: SWIMMING_EVENT_PROPERTY, statePrefix: 'outlook:swimming-events:v1',
    cyclesKey: 'ticktick:swimming-cycles:v1',
    plan: task => swimmingEventPlan(task, options.today, options.calendarState),
  });
}
