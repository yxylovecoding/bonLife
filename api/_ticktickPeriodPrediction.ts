import { estimateCycle } from '../src/utils/lifeCycle.js';
import { readSwimmingCycle } from './_lifeSwimming.js';
import { calendarDateInTimeZone, type TickTickApi, type TickTickTask, type TickTickConnection } from './_ticktickTrips.js';

const DAY = 86_400_000;
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

export const PERIOD_PREDICTION_TITLE = '月经提醒';

export async function syncPeriodPredictionTask(api: TickTickApi, options: {
  connection: TickTickConnection & { inboxProjectId: string },
  tasks: TickTickTask[],
  completedTasks: TickTickTask[],
  today: string,
}) {
  const { connection, tasks, completedTasks, today } = options;
  const year = Number(today.slice(0, 4));
  // January still needs the previous year's cycle anchor.
  const { cycle, periods } = await readSwimmingCycle([year - 1, year, year + 1]);
  if (cycle.gender === 'male') return { updated: 0, created: 0 };

  const prediction = estimateCycle(cycle, periods, today);
  if (!prediction.nextPeriodStart) return { updated: 0, created: 0 };

  const targetDate = addDays(prediction.nextPeriodStart, -2);
  const isReminder = (task: TickTickTask) => task.title === PERIOD_PREDICTION_TITLE;
  const pending = (task: TickTickTask) => (task.status ?? 0) === 0 && !task.completedTime;
  const reminderDate = (task: TickTickTask) => calendarDateInTimeZone(task.startDate || task.dueDate);
  // Older versions could create the same reminder in the Inbox and the connected
  // template project. Only remove untouched, one-off generated copies.
  const managedCopy = (task: TickTickTask) => isReminder(task) && pending(task)
    && task.isAllDay === true && task.priority === 5 && task.tags?.includes('当天')
    && task.tags?.every(tag => tag === '当天' || tag === '活')
    && !task.repeatFlag && !task.parentId && !task.content && !task.desc
    && !task.items?.length && !task.reminders?.length
    && Boolean(reminderDate(task))
    && calendarDateInTimeZone(task.startDate) === calendarDateInTimeZone(task.dueDate);
  const removeCopies = async (dates: Set<string>, keepId?: string) => {
    let deleted = 0;
    for (const candidate of tasks.filter(task => task.id !== keepId && managedCopy(task) && dates.has(reminderDate(task)!))) {
      const current = await api.getTask(candidate.projectId, candidate.id);
      if (!current || current.id !== candidate.id || current.projectId !== candidate.projectId) {
        throw new Error('月经提醒读取失败，未清理重复待办');
      }
      if (!managedCopy(current) || !dates.has(reminderDate(current)!)) continue;
      await api.deleteTask(current.projectId, current.id);
      deleted++;
    }
    return deleted;
  };
  // Use the recorded period start, not the changing prediction, as the cycle
  // boundary. Prefer the reminder's scheduled date so a late completion from
  // the previous cycle cannot suppress the next cycle's reminder.
  const completed = [...completedTasks, ...tasks].filter(task => isReminder(task)
    && (task.status === 2 || Boolean(task.completedTime))
    && (reminderDate(task) ?? calendarDateInTimeZone(task.completedTime) ?? '') >= prediction.lastPeriodStart);
  if (completed.length) {
    const duplicateDates = new Set([targetDate, ...completed.map(reminderDate).filter((date): date is string => Boolean(date))]);
    const deleted = await removeCopies(duplicateDates);
    return { updated: 0, created: 0, deleted };
  }
  const existing = tasks.find(task => isReminder(task) && pending(task) && task.projectId === connection.inboxProjectId)
    ?? tasks.find(managedCopy);

  const priority = 5;
  const tags = [...new Set([...(existing?.tags ?? []).filter(tag => tag !== '活'), '当天'])];
  const startDate = `${targetDate}T00:00:00+0800`;
  const dueDate = `${targetDate}T00:00:00+0800`;
  const isAllDay = true;

  if (existing) {
    if (existing.projectId !== connection.inboxProjectId) {
      if (prediction.nextPeriodStart <= today) return { updated: 0, created: 0 };
      await api.createTask({ projectId: connection.inboxProjectId, title: PERIOD_PREDICTION_TITLE,
        startDate, dueDate, isAllDay, priority, tags: ['当天'] });
      const deleted = await removeCopies(new Set([targetDate, reminderDate(existing) ?? '']));
      return { updated: 0, created: 1, deleted };
    }
    const currentStartDate = calendarDateInTimeZone(existing.startDate);
    const currentDueDate = calendarDateInTimeZone(existing.dueDate);

    const needsUpdate = currentStartDate !== targetDate
      || currentDueDate !== targetDate
      || existing.priority !== priority
      || existing.isAllDay !== isAllDay
      || JSON.stringify([...(existing.tags ?? [])].sort()) !== JSON.stringify([...tags].sort());

    if (needsUpdate) {
      await api.updateTask(existing.id, {
        id: existing.id,
        projectId: existing.projectId,
        title: PERIOD_PREDICTION_TITLE,
        startDate,
        dueDate,
        isAllDay,
        priority,
        tags,
      });
      const deleted = await removeCopies(new Set([targetDate, reminderDate(existing) ?? '']), existing.id);
      return { updated: 1, created: 0, ...(deleted ? { deleted } : {}) };
    }
    const deleted = await removeCopies(new Set([targetDate]), existing.id);
    return { updated: 0, created: 0, ...(deleted ? { deleted } : {}) };
  } else {
    // Only create if the prediction is in the future.
    // If overdue (nextPeriodStart <= today), we don't create a new reminder.
    if (prediction.nextPeriodStart > today) {
       await api.createTask({
         projectId: connection.inboxProjectId,
         title: PERIOD_PREDICTION_TITLE,
         startDate,
         dueDate,
         isAllDay,
         priority,
         tags,
       });
       return { updated: 0, created: 1 };
    }
  }
  return { updated: 0, created: 0 };
}
