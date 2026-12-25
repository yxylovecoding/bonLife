import ICAL from 'ical.js';
import { kv } from './_accountKv.js';
import { createHash } from 'node:crypto';
import { decryptTickTickToken, readAllTickTickTasks, routineRecurrence, TICKTICK_CONNECTION_KEY, TickTickOpenApiClient,
  type TickTickApi, type TickTickConnection, type TickTickTask } from './_ticktickTrips.js';
import { isCalendarDate } from '../src/utils/outlookCalendar.js';
import { DEFAULT_TRAINING_SETTINGS, isTrainingTask, parseTrainingSettings, swimmingTrainingDates, trainingName, trainingProjectKey, trainingLibrary, type TrainingCompletion, type TrainingPlan, type TrainingSettings, type TrainingSource, type TrainingTask } from '../src/utils/lifeTraining.js';
import { DEFAULT_CYCLE, type CycleSettings, type LifeEntries, type LifeYear } from '../src/utils/bonLife.js';
import { readHairWashSchedule, syncSwimmingSchedule, SWIMMING_RULE_UNCONFIRMED } from './_lifeSwimming.js';
import { isHairWashSource, type HairWashSchedule } from '../src/utils/lifeSwimming.js';
import { entriesKey, LIFE_CONNECTION_KEY, LIFE_SETTINGS_KEY, LIFE_TRAINING_ENTRIES_KEY, readPeriodWindow, type LifeConnection } from './_bonLife.js';
import { collectCompleted, shanghaiDay } from './_lifeDone.js';
import { DAILY_PLAN_KEY, type DailyPlanState } from './_ticktickDailyPlan.js';
import { abandonedTodayTaskIds, readAbandonedTaskRecords } from './_ticktickAbandoned.js';
import { readCalendarTrainingCompletions } from './_lifeCalendarTraining.js';

export const TRAINING_SOURCE_KEY = 'bonlife:training-source:v1';
const WEEKDAYS: Record<string, string> = { MO: '一', TU: '二', WE: '三', TH: '四', FR: '五', SA: '六', SU: '日' };
interface TrainingSnapshot { tasks: TickTickTask[]; skipped?: { date: string; ids: string[] }; syncedAt: string; requestedAt: number; connectionId: string; completions?: TrainingCompletion[]; hairWash?: HairWashSchedule | null }
const connectionId = (connection: TickTickConnection) => createHash('sha256').update(connection.encryptedToken.data).digest('hex');

export function selectTrainingTasks(tasks: TickTickTask[]): TickTickTask[] {
  return tasks.filter((task) => typeof task.title === 'string' && isTrainingTask(task) && (task.status ?? 0) === 0 && !task.completedTime)
    .map(({ id, projectId, title, startDate, dueDate, timeZone, repeatFlag, content, desc, items }) =>
      ({ id, projectId, title, startDate, dueDate, timeZone, repeatFlag, content, desc, items }));
}

function taskDate(task: TickTickTask): string | null {
  const value = task.startDate || task.dueDate;
  if (!value) return null;
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return isCalendarDate(value.slice(0, 10)) ? value.slice(0, 10) : null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('运动日期无效');
  return new Intl.DateTimeFormat('sv-SE', { timeZone: task.timeZone || 'Asia/Shanghai' }).format(date);
}

function trainingTaskDetails(task: TickTickTask) {
  const notes = [...new Set([task.content, task.desc, ...(task.items ?? []).map((item) => item.title)].filter((value): value is string => Boolean(value)))].join('\n');
  return { id: `${task.projectId}:${task.id}`, title: task.title, name: trainingName(task.title), notes };
}

export function trainingTask(task: TickTickTask, year: number, adjustDate: (date: string) => string = (date) => date): TrainingTask {
  const date = taskDate(task);
  const details = trainingTaskDetails(task);
  const links: TrainingTask['links'] = [];
  for (const match of details.notes.matchAll(/https:\/\/[^\s<>\[\]()（）]+/g)) {
    try {
      const url = new URL(match[0]);
      if (!url.username && !url.password && !links.some((link) => link.url === url.href)) links.push({ title: `跟练 ${links.length + 1}`, url: url.href });
    } catch { /* Keep invalid links as plain notes. */ }
  }
  const dates = new Set<string>();
  let schedule = date || '未设日期';
  if (routineRecurrence(task.repeatFlag) === 'unknown') throw new Error('运动重复规则暂不支持');
  if (task.repeatFlag && date) {
    const rule = ICAL.Recur.fromString(task.repeatFlag.toUpperCase().replace(/^RRULE:/, ''));
    const byDay = rule.getComponent('BYDAY');
    const weekdays = byDay.length ? byDay.map((day) => WEEKDAYS[day]).filter(Boolean) : ['日', '一', '二', '三', '四', '五', '六'][new Date(`${date}T00:00:00Z`).getUTCDay()].split('');
    schedule = rule.freq === 'WEEKLY' ? `${rule.interval > 1 ? `每 ${rule.interval} 周` : '每周'}${weekdays.join('、')}`
      : rule.freq === 'DAILY' ? `每${rule.interval > 1 ? ` ${rule.interval} ` : ''}天`
      : rule.freq === 'MONTHLY' ? `每${rule.interval > 1 ? ` ${rule.interval} ` : ''}月` : `每${rule.interval > 1 ? ` ${rule.interval} ` : ''}年`;
    const iterator = rule.iterator(ICAL.Time.fromDateString(date));
    const deadline = Date.now() + 1000;
    let iterations = 0;
    for (let next = iterator.next(); next; next = iterator.next()) {
      if (++iterations > 150_000 || Date.now() > deadline) throw new Error('运动重复日期过多');
      const occurrence = next.toString().slice(0, 10);
      if (occurrence >= `${year + 1}-01-01`) break;
      const adjusted = adjustDate(occurrence);
      if (adjusted.startsWith(`${year}-`)) dates.add(adjusted);
    }
  } else if (date) {
    const adjusted = adjustDate(date);
    if (adjusted.startsWith(`${year}-`)) dates.add(adjusted);
  }
  return { ...details, schedule, dates: [...dates].sort(), links,
    scheduledDate: date ?? undefined, repeatFlag: task.repeatFlag };
}

async function readTrainingSync(proposed?: TrainingSnapshot) {
  const [snapshot, connection, calendarCompletions] = await Promise.all([
    proposed ?? kv.get<TrainingSnapshot>(TRAINING_SOURCE_KEY), kv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY),
    readCalendarTrainingCompletions(),
  ]);
  const current = snapshot && (!connection || snapshot.connectionId === connectionId(connection)) ? snapshot : null;
  const completions = [...new Map([...(current?.completions ?? []), ...calendarCompletions]
    .map(item => [`${trainingProjectKey(item.project)}:${item.date}`, item])).values()];
  return { current, completions, calendarCompletions, connected: Boolean(connection) };
}

export async function readTrainingCompletions(): Promise<TrainingCompletion[]> {
  return (await readTrainingSync()).completions;
}

function includeCalendarProjects(tasks: TrainingTask[], calendarCompletions: TrainingCompletion[], settings: TrainingSettings) {
  const known = new Set(trainingLibrary(tasks, settings).map(task => trainingProjectKey(task.name)));
  for (const { project } of calendarCompletions) {
    const key = trainingProjectKey(project);
    if (known.has(key)) continue;
    known.add(key);
    tasks.push({ id: `calendar:${key}`, key, name: project, title: project, rotation: false,
      schedule: '', dates: [], notes: '', links: [] });
  }
  return tasks;
}

export async function readTrainingProjectSourcesWithCompletions(settings: TrainingSettings): Promise<{ tasks: TrainingTask[]; completions: TrainingCompletion[] }> {
  const { current, calendarCompletions, completions } = await readTrainingSync();
  const tasks = (current?.tasks ?? []).map(task => ({ ...trainingTaskDetails(task), schedule: '', dates: [], links: [] }));
  return { tasks: includeCalendarProjects(tasks, calendarCompletions, settings), completions };
}

export async function readTrainingProjectSources(settings: TrainingSettings): Promise<TrainingTask[]> {
  return (await readTrainingProjectSourcesWithCompletions(settings)).tasks;
}

async function readTrainingData(year: number, proposed?: TrainingSnapshot) {
  const today = shanghaiDay();
  const currentYear = Number(today.slice(0, 4));
  const years = [...new Set([currentYear - 1, currentYear, year])].filter((value) => value >= 1900);
  // The period window already includes both the selected and current years.
  const [{ current, completions, calendarCompletions, connected }, { days: periods, snapshot }, indexed, oldEntries, settings] = await Promise.all([
    readTrainingSync(proposed), readPeriodWindow(year),
    kv.hgetall<LifeEntries>(LIFE_TRAINING_ENTRIES_KEY), Promise.all(years.map((value) => kv.hgetall<LifeEntries>(entriesKey(value)))),
    kv.hgetall<{ cycle?: CycleSettings; trainingProjects?: TrainingSettings; trainingPlan?: TrainingPlan }>(LIFE_SETTINGS_KEY),
  ]);
  const cycle = settings?.cycle ?? DEFAULT_CYCLE;
  const entries = Object.fromEntries(Object.entries(Object.assign({}, ...oldEntries, indexed)).filter(([key]) => key.startsWith('training:'))) as LifeEntries;
  const tasks = (current?.tasks ?? []).map((task) => {
    const result = trainingTask(task, year);
    if (current?.skipped?.ids.includes(task.id)) result.skippedDate = current.skipped.date;
    if (task.title.includes('游泳')) result.dates = [...swimmingTrainingDates(result, today, `${year}-12-31`, cycle, periods, current?.hairWash)]
      .filter(date => date.startsWith(`${year}-`));
    return result;
  });
  const stored = settings?.trainingProjects ?? DEFAULT_TRAINING_SETTINGS;
  const projects = stored.weekly ? parseTrainingSettings(stored) : stored;
  const source: TrainingSource = { year, tasks: includeCalendarProjects(tasks, calendarCompletions, projects), hairWash: current?.hairWash ?? null,
    completions, calendarCompletions, entries, periodDays: periods, settings: projects,
    plan: settings?.trainingPlan,
    connected, syncedAt: current?.syncedAt ?? null };
  return { source, cycle, snapshot, yearEntries: oldEntries[years.indexOf(year)] };
}

export async function readTrainingSource(year: number, proposed?: TrainingSnapshot): Promise<TrainingSource> {
  return (await readTrainingData(year, proposed)).source;
}

export async function readBonFitYear(year: number): Promise<LifeYear & { training: TrainingSource }> {
  const [{ source, cycle, snapshot, yearEntries }, connection] = await Promise.all([
    readTrainingData(year), kv.get<LifeConnection>(LIFE_CONNECTION_KEY),
  ]);
  const entries = Object.fromEntries(Object.entries(yearEntries ?? {}).filter(([key]) => key.startsWith('body:')));
  const history: LifeEntries = {};
  for (const [key, entry] of Object.entries(source.entries ?? {})) {
    if (key.startsWith(`training:${year}-`)) entries[key] = entry;
    else history[key] = entry;
  }
  const { periodDays = [], ...training } = source;
  return { year, entries, cycle, periodDays, connected: Boolean(connection),
    syncedAt: connection && snapshot?.connectionId !== connection.id ? null : snapshot?.syncedAt ?? null,
    training: { ...training, entries: history } };
}

export function trainingCompletions(tasks: TickTickTask[], today: string): TrainingCompletion[] {
  const result = new Map<string, TrainingCompletion>();
  for (const task of tasks) {
    if (typeof task.title !== 'string' || !isTrainingTask(task) || (task.status ?? 2) !== 2) continue;
    if (!task.completedTime || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(task.completedTime)
      || !Number.isFinite(Date.parse(task.completedTime))) throw new Error('运动完成日期无效');
    const date = shanghaiDay(new Date(task.completedTime));
    if (date > today) continue;
    const project = trainingProjectKey(trainingName(task.title));
    result.set(`${project}:${date}`, { project, date });
  }
  return [...result.values()];
}

export async function syncTrainingSource(year: number, options: {
  lockHeld?: boolean; api?: TickTickApi; publish?: boolean;
  confirmed?: { tasks: TickTickTask[]; history: DailyPlanState; skipped?: { date: string; ids: ReadonlySet<string> } };
} = {}): Promise<TrainingSource & { swimmingError?: string }> {
  const requestedAt = Date.now();
  const connection = await kv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY);
  if (!connection) return readTrainingSource(year);
  // A deferred swimming rule need not block reading confirmed TickTick tasks.
  // Still stop on contention or an unknown write outcome.
  let swimmingError: string | undefined;
  if (!options.lockHeld) {
    try { await syncSwimmingSchedule(); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== SWIMMING_RULE_UNCONFIRMED) throw error;
      swimmingError = error.message;
    }
  }
  let stage = '读取运动待办';
  try {
    const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
    const api = options.api ?? new TickTickOpenApiClient(token, (process.env.TICKTICK_API_BASE_URL || '').trim() || undefined);
    const pending = options.confirmed?.tasks ?? await readAllTickTickTasks(api, [0]);
    stage = '核对运动日期或重复规则';
    const tasks = selectTrainingTasks(pending);
    const hairWash = readHairWashSchedule(pending);
    // Validate all dates/rules before replacing a working snapshot.
    tasks.forEach((task) => trainingTask(task, year));
    stage = '读取运动完成记录';
    const [saved, daily] = await Promise.all([kv.get<TrainingSnapshot>(TRAINING_SOURCE_KEY), options.confirmed?.history ?? kv.get<DailyPlanState>(DAILY_PLAN_KEY)]);
    const previous = saved?.connectionId === connectionId(connection) ? saved : null;
    const history = daily?.connectionId === createHash('sha256').update(token).digest('hex') ? daily : null;
    const now = new Date();
    // Reuse Orche's protected IDs. On a stand-alone refresh match against the
    // complete pending list, before training selection strips parent IDs.
    stage = '核对运动放弃记录';
    const skipped = options.confirmed?.skipped ?? { date: shanghaiDay(now),
      ids: abandonedTodayTaskIds(pending, await readAbandonedTaskRecords(api, tasks.map(task => task.projectId)), shanghaiDay(now), now) };
    const skippedIds = tasks.filter(task => skipped.ids.has(task.id)).map(task => task.id);
    stage = '读取运动完成记录';
    const through = Math.max(previous?.completions ? Date.parse(previous.syncedAt) || 0 : 0, history?.historyThrough ? Date.parse(history.historyThrough) || 0 : 0);
    const from = Math.max(now.getTime() - 60 * 86_400_000, through - 86_400_000);
    const historyProjects = [...new Set([...tasks, ...pending.filter(isHairWashSource)].map(task => task.projectId))];
    const rows = !options.confirmed && historyProjects.length ? await collectCompleted(api, historyProjects, from, now.getTime(), Date.now() + 25_000) : [];
    const completions = [...new Map([...(previous?.completions ?? []), ...trainingCompletions([...(history?.history ?? []), ...rows], shanghaiDay(now))]
      .map((completion) => [`${completion.project}:${completion.date}`, completion])).values()];
    const completedDates = [...new Set([...(previous?.hairWash?.completedDates ?? []), ...[...(history?.history ?? []), ...rows]
      .filter(task => isHairWashSource(task) && (task.status ?? 2) === 2 && task.completedTime
        && Number.isFinite(Date.parse(task.completedTime)) && shanghaiDay(new Date(task.completedTime)) <= shanghaiDay(now))
      .map(task => shanghaiDay(new Date(task.completedTime!)))])].sort();
    const snapshot: TrainingSnapshot = { tasks, completions,
      ...(skippedIds.length ? { skipped: { date: skipped.date, ids: skippedIds } } : {}),
      hairWash: hairWash ? { ...hairWash, completedDates } : completedDates.length ? { completedDates } : null,
      requestedAt, syncedAt: now.toISOString(), connectionId: connectionId(connection) };
    stage = '读取训练安排';
    const source = await readTrainingSource(year, snapshot);
    if (options.publish === false) return source;
    stage = '保存训练安排';
    const stored = await kv.eval<string[], number>(`
      local connection = redis.call('get', KEYS[1])
      if not connection or cjson.decode(connection).encryptedToken.data ~= ARGV[1] then return 0 end
      local previous = redis.call('get', KEYS[2])
      if previous and cjson.decode(previous).requestedAt > tonumber(ARGV[3]) then return 0 end
      redis.call('set', KEYS[2], ARGV[2])
      return 1
    `, [TICKTICK_CONNECTION_KEY, TRAINING_SOURCE_KEY], [connection.encryptedToken.data, JSON.stringify(snapshot), String(requestedAt)]);
    if (stored !== 1) throw new Error('连接或计划已更新');
    return swimmingError ? { ...source, swimmingError } : source;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const reason = ['运动日期无效', '运动重复规则暂不支持', '运动重复日期过多', '运动完成日期无效',
      '找到多个洗头待办，请保留一个日期来源', '洗头重复规则暂不支持'].includes(message) ? message : stage + '失败';
    throw new Error(`TickTick 运动计划同步失败，已保留原计划，请重试（${reason}）`, { cause: error });
  }
}
