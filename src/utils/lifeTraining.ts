import { calendarCells, type CycleSettings, type LifeEntries, type TrainingRecord } from './bonLife.js';
import ICAL from 'ical.js';
import { cycleDay, suggestedTraining } from './lifeCycle.js';
import { swimmingHairWashDates, type HairWashSchedule } from './lifeSwimming.js';
import { isCalendarDate } from './outlookCalendar.js';

export const TRAINING_MARKER = '运动是生活的第一个锚点';
export const trainingProjectName = (name: string) => name.normalize('NFKC')
  .replace(/\s*\(\s*\d+(?:\.\d+)?\s*(?:m|h|min|mins|分钟|小时)\s*\)/gi, '').trim();
const TRAINING_SAME_PROJECTS: Record<string, string> = { 私教first: '私教', 瑜伽队队训: '瑜伽' };
const trainingCompactKey = (name: string) => trainingProjectName(name).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
export const trainingProjectKey = (name: string) => TRAINING_SAME_PROJECTS[trainingCompactKey(name)] ?? trainingCompactKey(name);
export const trainingDisplayName = (name: string) => TRAINING_SAME_PROJECTS[trainingCompactKey(name)] ?? trainingProjectName(name);
export const isTrainingTitle = (title: string) => trainingProjectKey(title).includes(TRAINING_MARKER)
  && trainingProjectKey(title) !== TRAINING_MARKER;
// The grouped TickTick task keeps the exercise marker in its notes so its title stays short.
export const isGroupedTrainingParent = (task?: { title: string; content?: string | null }) =>
  (task?.title === '有氧' || task?.title === '健身') && trainingProjectKey(task.content ?? '').includes(TRAINING_MARKER);
export const isTrainingTask = (task: { title: string; content?: string | null }) =>
  isTrainingTitle(task.title) || isGroupedTrainingParent(task);
export const trainingName = (title: string) => (title.includes('运动') ? title.slice(0, title.indexOf('运动')).replace(/[\s·—\-:：]+$/u, '').trim() : title) || title;

export const TRAINING_TAGS = ['有氧', '力量'] as const;
export type TrainingTag = typeof TRAINING_TAGS[number];
export const isTrainingCategory = (name: string) => /^(有氧|力量)(运动|训练)?$/.test(trainingProjectKey(name));
export function trainingTags(project: { name: string; tags?: TrainingTag[] }): TrainingTag[] {
  if (project.tags) return project.tags;
  if (/爬坡|游泳|跑步|骑行|单车|椭圆机|燃脂操|有氧|HIIT/i.test(project.name)) return ['有氧'];
  if (project.name === '健身' || /力量|力训|臀|腿|上半身|下半身|背|胸|哑铃/.test(project.name)) return ['力量'];
  return [];
}

export interface TrainingTask {
  id: string;
  key?: string;
  aliases?: string[];
  rotation?: boolean;
  tags?: TrainingTag[];
  name: string;
  title: string;
  schedule: string;
  dates: string[];
  scheduledDate?: string;
  skippedDate?: string;
  repeatFlag?: string;
  notes: string;
  links: { title: string; url: string }[];
}
export interface TrainingCompletion { project: string; date: string }
export interface TrainingSource {
  year: number; tasks: TrainingTask[]; connected: boolean; syncedAt: string | null;
  completions?: TrainingCompletion[]; entries?: LifeEntries; periodDays?: string[];
  calendarCompletions?: TrainingCompletion[];
  settings?: TrainingSettings;
  plan?: TrainingPlan;
  hairWash?: HairWashSchedule | null;
}

export interface TrainingProject { key: string; name: string; notes: string; rotation: boolean; tags?: TrainingTag[] }
export const WEEKLY_TRAINING = ['自动', '健身', '力量', '有氧'] as const;
export type WeeklyTraining = typeof WEEKLY_TRAINING[number];
export const TRAINING_ROUTINES = { rotation: '自动轮换', weekly: '每周训练' } as const;
export type TrainingRoutine = keyof typeof TRAINING_ROUTINES;
export interface TrainingSettings {
  projects: TrainingProject[];
  revision: string;
  routine?: TrainingRoutine;
  weekly?: WeeklyTraining[]; // Same weekday indices as TrainingPlanRule (Sunday = 0).
}
// Existing accounts used the presence of a weekly schedule as their only switch.
export function activeTrainingRoutine(settings?: TrainingSettings): TrainingRoutine {
  return settings?.routine ?? (settings?.weekly ? 'weekly' : 'rotation');
}
const LIGHT_CARDIO = '轻有氧快走';
export interface TrainingPlanRule { key: string; weekdays: number[] }
export interface TrainingPlan { revision: string; rules: TrainingPlanRule[] }
export const DEFAULT_TRAINING_SETTINGS: TrainingSettings = { projects: [], revision: '' };
export const trainingIdentity = (task: TrainingTask) => task.key ?? trainingProjectKey(task.name);
export const isSwimmingTraining = (task: Pick<TrainingTask, 'title' | 'name'>) => `${task.title}${task.name}`.includes('游泳');

export function parseTrainingSettings(value: unknown): TrainingSettings {
  const input = value as TrainingSettings | null;
  if (!input || typeof input.revision !== 'string' || input.revision.length > 80
    || !Array.isArray(input.projects) || input.projects.length > 60) throw new Error('运动项目设置无效');
  const keys = new Set<string>(); const names = new Set<string>();
  const projects = input.projects.map((project) => {
    if (!project || typeof project.key !== 'string' || !project.key || project.key.length > 120
      || typeof project.name !== 'string' || !project.name.trim() || project.name.length > 60 || !trainingProjectKey(project.name)
      || typeof project.notes !== 'string' || project.notes.length > 500 || typeof project.rotation !== 'boolean') throw new Error('运动项目信息无效');
    if (project.tags !== undefined && (!Array.isArray(project.tags) || project.tags.length > TRAINING_TAGS.length
      || project.tags.some((tag) => !TRAINING_TAGS.includes(tag)))) throw new Error('运动项目标签无效');
    const name = trainingProjectKey(project.name);
    if (keys.has(project.key) || names.has(name)) throw new Error('运动项目不能重复');
    keys.add(project.key); names.add(name);
    return { key: project.key, name: project.name.trim(), notes: project.notes.trim(), rotation: project.rotation,
      ...(project.tags !== undefined ? { tags: TRAINING_TAGS.filter((tag) => project.tags!.includes(tag)) } : {}) };
  });
  const weekly = Array.isArray(input.weekly)
    ? input.weekly.map((day: string) => day === '轻有氧' ? '有氧' : day) : input.weekly;
  if (weekly !== undefined && (!Array.isArray(weekly) || weekly.length !== 7
    || !Array.from(weekly).every(day => WEEKLY_TRAINING.some(value => value === day)))) throw new Error('每周训练安排无效');
  const routine = input.routine;
  if (routine !== undefined && routine !== 'rotation' && routine !== 'weekly') throw new Error('训练方案无效');
  if (routine === 'weekly' && !weekly) throw new Error('每周训练安排不完整');
  return { projects, revision: input.revision, ...(routine ? { routine } : {}),
    ...(weekly && (routine || weekly.some(day => day !== '自动')) ? { weekly: [...weekly] as WeeklyTraining[] } : {}) };
}

export function trainingLibrary(tasks: TrainingTask[], settings = DEFAULT_TRAINING_SETTINGS): TrainingTask[] {
  const reusable = (name: string): TrainingTask => ({ id: `template:${name}`, key: trainingProjectKey(name), name, title: name,
    notes: '', rotation: false, schedule: '', dates: [], links: [] });
  const library = new Map(['爬坡', '游泳'].map((name) => [trainingProjectKey(name), reusable(name)]));
  for (const task of tasks) {
    const previous = [...library.values()].find(value => trainingProjectKey(value.name) === trainingProjectKey(task.name));
    const key = previous ? trainingIdentity(previous) : trainingIdentity(task);
    library.set(key, { ...task, key, name: trainingDisplayName(task.name), rotation: task.rotation ?? (task.name !== '健身'),
      aliases: [...new Set([...(previous?.aliases ?? []), ...(task.aliases ?? []), trainingIdentity(task)])] });
  }
  for (const project of settings.projects) {
    const previous = library.get(project.key) ?? [...library.values()].find(task => trainingProjectKey(task.name) === trainingProjectKey(project.name));
    // A local reusable project can later gain a same-name TickTick task. Keep
    // its saved identity and settings, but bind it to that task only once.
    if (previous && trainingIdentity(previous) !== project.key) library.delete(trainingIdentity(previous));
    library.set(project.key, { ...(previous ?? reusable(project.name)), ...project, name: trainingDisplayName(project.name),
      aliases: [...new Set([...(previous?.aliases ?? []), ...(previous ? [trainingIdentity(previous)] : [])])], id: previous?.id ?? `template:${project.key}` });
  }
  return [...library.values()].filter((task) => !isTrainingCategory(task.name)).map((task) => ({ ...task, tags: trainingTags(task) }));
}

// A planned cardio slot deliberately leaves the choice of exercise open. Never
// add the category itself to the editable project list or mark its children done.
export function trainingPlanLibrary(tasks: TrainingTask[], settings?: TrainingSettings): TrainingTask[] {
  const library = trainingLibrary(tasks, settings);
  const parent = tasks.find(task => task.name === '有氧');
  if (parent || (activeTrainingRoutine(settings) === 'weekly' && settings?.weekly?.includes('有氧'))) {
    library.push({ id: 'template:有氧', title: '有氧', schedule: '', dates: [], notes: '', links: [],
      ...parent, key: '有氧', name: '有氧', rotation: false, tags: ['有氧'] });
  }
  // A fixed gym day works before the first TickTick sync as well.
  if (activeTrainingRoutine(settings) === 'weekly' && settings?.weekly?.includes('健身')
    && !library.some(task => task.name === '健身')) {
    library.push({ id: 'template:健身', title: '健身', name: '健身', key: '健身', rotation: false,
      tags: ['力量'], schedule: '', dates: [], notes: '', links: [] });
  }
  return library;
}

export function reuseTrainingProjects(tasks: TrainingTask[]): TrainingRecord {
  const plan = tasks.map((task) => `${task.name}${task.notes ? ` · ${task.notes.replace(/\n/g, '；')}` : ''}`).join('\n');
  if (plan.length > 1000) throw new Error('运动内容过长，请减少项目或简化项目内容');
  return { plan, projects: tasks.map(trainingIdentity), effort: 'normal', completed: false, mode: 'manual' };
}

export function recordedTrainingProjects(record: TrainingRecord, tasks: TrainingTask[]) {
  if (record.effort === 'rest') return [];
  const keys = new Set(tasks.map(trainingIdentity));
  const resolve = trainingProjectResolver(tasks);
  // New records carry explicit project identities. Legacy/manual text is matched
  // only as an exact exercise heading, never as a mention such as “今天没练有氧”.
  return [...new Set((record.projects?.map(key => resolve(key) ?? '')
    ?? record.plan.split('\n').map((line) => resolve(line.split(' · ')[0].trim()) ?? ''))
    .filter((key) => keys.has(key)))];
}

function trainingProjectResolver(tasks: TrainingTask[]) {
  const names = new Map(tasks.flatMap(task => [task.name, trainingIdentity(task), ...(task.aliases ?? [])]
    .map(name => [trainingProjectKey(name), trainingIdentity(task)] as const)));
  return (value: string) => {
    const key = trainingProjectKey(value);
    // Older completion snapshots removed parentheses before storing the key.
    return names.get(key) ?? names.get(key.replace(/\d+(?:m|h)$/i, ''));
  };
}

export function completedTrainingRecord(date: string, tasks: TrainingTask[], saved?: TrainingRecord, completions: TrainingCompletion[] = []): TrainingRecord {
  const imported = recordedTrainingProjects({ plan: '', projects: completions.filter(item => item.date === date).map(item => item.project),
    effort: 'normal', completed: true }, tasks);
  const projects = [...new Set([...(saved?.completed ? recordedTrainingProjects(saved, tasks) : []), ...imported])];
  return { plan: tasks.filter(task => projects.includes(trainingIdentity(task))).map(task => task.name).join('\n'),
    projects, effort: 'normal', completed: projects.length > 0, mode: projects.length ? 'manual' : 'auto' };
}

// Personal defaults based on the user's template, not physiological performance guarantees.
// Evidence supports individual adjustment: https://pmc.ncbi.nlm.nih.gov/articles/PMC7497427/
export function personalTraining(date: string, tasks: TrainingTask[], settings: CycleSettings, periods: string[], effort: TrainingRecord['effort'] = 'normal'): string {
  if (effort === 'rest') return '休息';
  const phase = cycleDay(date, settings, periods);
  if (effort === 'easy' || (phase?.phase === 'menstrual' && phase.day <= 3)) return '轻松散步 15 分钟 · 舒缓拉伸 5 分钟';
  if (!tasks.length) return '休息 · 可选散步或拉伸';
  return [...new Set(tasks.map((task) => {
    if (!phase || task.name === '有氧' || task.name === '健身') return task.name;
    if (phase?.phase === 'menstrual' || phase?.phase === 'lateLuteal') {
      if (phase.phase === 'menstrual' && /HIIT|间歇/i.test(task.name)) return '低强度有氧 20 分钟';
      return `${task.name} · 轻量`;
    }
    if (phase.phase === 'earlyLuteal' && trainingTags(task).includes('力量')) return `${task.name} · 可加量`;
    return task.name;
  }))].join('\n');
}

export function automaticTraining(date: string, tasks: TrainingTask[] | undefined, settings: CycleSettings, periods: string[], effort: TrainingRecord['effort'] = 'normal'): TrainingRecord {
  const record: TrainingRecord = { plan: tasks ? personalTraining(date, tasks, settings, periods, effort) : suggestedTraining(date, settings, periods, effort),
    effort, completed: false, mode: 'auto' };
  if (tasks) record.projects = recordedTrainingProjects(record, tasks);
  return record;
}

// Replan future automatic entries whenever cycle/source data changes. Manual, legacy and
// completed entries remain snapshots; opening or syncing the calendar never rewrites them.
export function plannedTraining(date: string, today: string, tasks: TrainingTask[] | undefined, settings: CycleSettings, periods: string[], saved?: TrainingRecord): TrainingRecord {
  if (saved && (saved.completed || saved.mode !== 'auto' || date < today)) return saved;
  if (date < today) return { plan: '', effort: 'normal', completed: false, mode: 'auto' };
  return automaticTraining(date, tasks, settings, periods, saved?.effort);
}

export function monthlyTrainingPlan(year: number, month: number, today: string, tasksByDate: Map<string, TrainingTask[]> | undefined, settings: CycleSettings, periods: string[], entries: LifeEntries) {
  return new Map(calendarCells(year, month).filter((date): date is string => Boolean(date)).map((date) => [date,
    plannedTraining(date, today, tasksByDate ? tasksByDate.get(date) ?? [] : undefined, settings, periods, entries[`training:${date}`]?.training)]));
}

const shiftDay = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
// Use the backend's ordering everywhere: a Chinese browser's default collation
// otherwise picks different pending workouts from the same completion history.
const compareTrainingOrder = (left: string, right: string) => left.localeCompare(right, 'en');

// Personal scheduling preference: at least two recovery days in every rolling
// seven days, and at most three consecutive main-training days. Swimming is
// independent and never consumes or resets this main-training allowance.
const RECOVERY_DAYS = 2;
const MAX_CONSECUTIVE_TRAINING_DAYS = 3;
export type TrainingRecoveryReason = 'consecutive' | 'weekly';
function requiredTrainingRecovery(date: string, activeDays: ReadonlySet<string>): TrainingRecoveryReason | null {
  if (Array.from({ length: MAX_CONSECUTIVE_TRAINING_DAYS }, (_, index) => shiftDay(date, -index - 1))
    .every(day => activeDays.has(day))) return 'consecutive';
  const recent = Array.from({ length: 6 }, (_, index) => shiftDay(date, -index - 1)).filter(day => activeDays.has(day)).length;
  return recent >= 7 - RECOVERY_DAYS ? 'weekly' : null;
}

// Swimming is independent of the main rotation. Snap each pending occurrence
// to a non-menstrual hair-wash day; several deferred occurrences merge there.
export function swimmingTrainingDates(task: TrainingTask, today: string, through: string, settings: CycleSettings, periods: string[],
  hairWash?: HairWashSchedule | null, allowsDay: (date: string) => boolean = () => true) {
  const dates = new Set<string>();
  const allowed = swimmingHairWashDates(hairWash, today, through, settings, periods).filter(allowsDay);
  if (!allowed.length) return dates;
  const add = (date: string) => {
    const target = allowed.find(day => day >= date && day >= today);
    if (target) dates.add(target);
  };
  if (task.scheduledDate) {
    add(task.scheduledDate);
    if (task.repeatFlag) {
      const rule = ICAL.Recur.fromString(task.repeatFlag.replace(/^RRULE:/i, ''));
      const iterator = rule.iterator(ICAL.Time.fromDateString(task.scheduledDate));
      for (let i = 0; i < 150_000; i++) {
        const next = iterator.next();
        if (!next) break;
        const date = next.toString().slice(0, 10);
        if (date > through) break;
        if (date >= today) add(date);
      }
    }
  } else if (task.dates.length) task.dates.forEach(add);
  else if (!task.schedule) add(today); // An enabled undated local project has one next session, no invented repeat rule.
  return dates;
}

function visibleTrainingRecord(saved: TrainingRecord | undefined, done: TrainingTask[], tasks: TrainingTask[]): TrainingRecord {
  if (!done.length) return saved ?? { plan: '', effort: 'normal', completed: false, mode: 'auto' };
  const doneKeys = done.map(trainingIdentity);
  const savedCompleted = saved?.completed ? recordedTrainingProjects(saved, tasks) : [];
  if (saved?.completed && doneKeys.every(key => savedCompleted.includes(key))) return saved;
  const completed = [...new Set([...savedCompleted, ...doneKeys])];
  if (saved?.plan.trim() && !saved.completed && saved.effort !== 'rest') {
    const pending = recordedTrainingProjects(saved, tasks);
    return { ...saved, plan: [saved.plan, ...done.map(task => `${task.name} · 已完成`)].join('\n'),
      projects: [...new Set([...pending, ...doneKeys])], completed: false };
  }
  return { ...saved, plan: tasks.filter(task => completed.includes(trainingIdentity(task))).map(task => task.name).join('\n'),
    projects: completed, effort: saved?.effort === 'rest' ? 'normal' : saved?.effort ?? 'normal', completed: true, mode: saved?.mode ?? 'auto' };
}

export function rollingTrainingPlan(year: number, month: number, today: string, source: TrainingSource,
  settings: CycleSettings, periods: string[], localEntries: LifeEntries, allowed: (task: TrainingTask, date: string) => boolean = () => true) {
  // Category-only TickTick tasks remain readable as history, but cannot become
  // a selectable project or count as a completed climb/swim session.
  const categoryHistory: TrainingTask[] = [
    { id: 'history:walk', name: LIGHT_CARDIO, title: LIGHT_CARDIO, notes: '', schedule: '', dates: [], links: [] },
    ...source.tasks.filter((task) => isTrainingCategory(task.name)),
    ...(source.settings?.projects ?? []).filter((project) => isTrainingCategory(project.name)).map((project) => ({
      ...project, id: `history:${project.key}`, title: project.name, schedule: '', dates: [], links: [],
    })),
    ...(source.completions ?? []).filter((completion) => isTrainingCategory(completion.project)).map((completion) => ({
      id: `history:${completion.project}`, key: completion.project, name: completion.project, title: completion.project,
      notes: '', schedule: '', dates: [], links: [],
    })),
  ];
  const tasks = [...new Map([...categoryHistory.map((task) => ({ ...task, rotation: false })),
    ...trainingPlanLibrary([...source.tasks].sort((a, b) => compareTrainingOrder(a.id, b.id)), source.settings)]
    .map((task) => [trainingIdentity(task), task])).values()];
  const byKey = new Map(tasks.map((task) => [trainingIdentity(task), task]));
  const resolveKey = trainingProjectResolver(tasks);
  const entries = { ...source.entries, ...localEntries };
  const actual = new Map<string, Set<string>>();
  const add = (date: string, projects: string[]) => {
    if (!isCalendarDate(date) || date > today) return;
    const done = actual.get(date) ?? new Set<string>();
    projects.forEach(key => { const resolved = resolveKey(key); if (resolved) done.add(resolved); });
    actual.set(date, done);
  };
  for (const completion of source.completions ?? []) add(completion.date, [completion.project]);
  for (const [key, entry] of Object.entries(entries)) {
    if (key.startsWith('training:') && entry.training?.completed) add(key.slice(9), recordedTrainingProjects(entry.training, tasks));
  }
  const last = new Map<string, string>();
  for (const [date, projects] of actual) for (const key of projects) if (date > (last.get(key) ?? '')) last.set(key, date);
  const coverage = tasks.filter((task) => task.rotation !== false).map((task) => ({ task, lastCompleted: last.get(trainingIdentity(task)),
    completed: (last.get(trainingIdentity(task)) ?? '') >= shiftDay(today, -6) }));
  const plans = new Map<string, TrainingRecord>();
  const byDate = new Map<string, TrainingTask[]>();
  const recoveryByDate = new Map<string, TrainingRecoveryReason>();
  // Missed automatic entries are not activity. Only actual completions seed
  // recovery; future projected sessions are added below without saving history.
  const isMainProject = (key: string) => { const resolved = resolveKey(key); return resolved ? !isSwimmingTraining(byKey.get(resolved)!) : !key.includes('游泳'); };
  const weekly = activeTrainingRoutine(source.settings) === 'weekly' ? source.settings?.weekly : undefined;
  // In a weekly plan, cardio slots do not displace scheduled strength sessions.
  const countsForRecovery = (key: string) => {
    const resolved = resolveKey(key) ?? key;
    if (resolved === LIGHT_CARDIO || !isMainProject(key)) return false;
    const tags = trainingTags(byKey.get(resolved) ?? { name: resolved });
    return !weekly || !tags.includes('有氧') || tags.includes('力量');
  };
  const activeDays = new Set([...actual].filter(([, projects]) => [...projects].some(countsForRecovery)).map(([date]) => date));
  for (const completion of source.completions ?? []) {
    if (completion.project && countsForRecovery(completion.project) && isCalendarDate(completion.date) && completion.date <= today) activeDays.add(completion.date);
  }
  const days = calendarCells(year, month).filter((date): date is string => Boolean(date));
  // The library groups exercise names for display and completions. Forecast each
  // concrete TickTick row from its own date, recurrence and eligible days.
  const variantsByProject = new Map<string, TrainingTask[]>();
  for (const task of source.tasks.filter(item => item.rotation !== false && isSwimmingTraining(item))) {
    const key = resolveKey(trainingIdentity(task)) ?? resolveKey(task.name);
    if (!key) continue;
    const variants = variantsByProject.get(key) ?? [];
    variants.push(task);
    variantsByProject.set(key, variants);
  }
  const swimmingByProject = new Map<string, Map<string, TrainingTask[]>>();
  for (const project of tasks.filter(task => task.rotation !== false && isSwimmingTraining(task))) {
    const key = trainingIdentity(project);
    const byDay = new Map<string, TrainingTask[]>();
    for (const task of variantsByProject.get(key) ?? [project]) {
      const dates = swimmingTrainingDates(task, today, days.at(-1)!, settings, periods, source.hairWash, date => allowed(task, date));
      for (const date of dates) {
        const matches = byDay.get(date) ?? [];
        matches.push(task);
        byDay.set(date, matches);
      }
    }
    swimmingByProject.set(key, byDay);
  }
  for (const date of days) {
    const done = [...(actual.get(date) ?? [])].map((key) => byKey.get(key)!);
    byDate.set(date, done);
    const saved = entries[`training:${date}`]?.training;
    plans.set(date, visibleTrainingRecord(saved, done, tasks));
  }
  // Future days are a forecast. Each new visit starts from actual completions,
  // so an uncompleted past plan cannot silently move the rotation forward.
  for (let date = today; date <= days[days.length - 1]; date = shiftDay(date, 1)) {
    const saved = entries[`training:${date}`]?.training;
    const done = [...(actual.get(date) ?? [])].map((key) => byKey.get(key)!);
    // A swimming-only entry records the independent session, not a replacement
    // for the whole day's main workout. Keep the saved entry itself untouched.
    const savedProjects = saved ? recordedTrainingProjects(saved, tasks) : [];
    const independentSwimming = saved && (saved.completed || saved.mode !== 'auto')
      && (!saved.completed || date === today) && savedProjects.length && savedProjects.every(key => !isMainProject(key)) ? saved : undefined;
    const phase = cycleDay(date, settings, periods);
    const mainDone = done.some(task => !isSwimmingTraining(task));
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const slot = weekly?.[weekday] ?? '自动';
    const ruled = new Set((source.plan?.rules ?? []).map(rule => rule.key));
    const scheduled = (source.plan?.rules ?? []).filter(rule => rule.weekdays.includes(weekday))
      .map(rule => byKey.get(rule.key)).filter((task): task is TrainingTask => Boolean(task));
    const main = scheduled.length ? scheduled.filter(task => allowed(task, date) && !isSwimmingTraining(task) && !mainDone
      && !(phase?.phase === 'menstrual' && /HIIT|间歇/i.test(task.name))) : tasks.filter((task) => {
      if (mainDone || isSwimmingTraining(task) || !allowed(task, date) || ruled.has(trainingIdentity(task))) return false;
      if (slot === '健身') return task.name === '健身';
      if (slot === '有氧') return trainingIdentity(task) === '有氧';
      if (task.rotation === false || (slot !== '自动' && !trainingTags(task).includes(slot))) return false;
      if (phase?.phase === 'menstrual' && /HIIT|间歇/i.test(task.name)) return false;
      return true;
    }).sort((a, b) => compareTrainingOrder(last.get(trainingIdentity(a)) ?? '', last.get(trainingIdentity(b)) ?? '')
      || compareTrainingOrder(trainingIdentity(a), trainingIdentity(b))).slice(0, 1);
    // Suppress the selected occurrence without rotating in another workout,
    // advancing completion history, or overriding a manual session.
    let suggested = [...main.filter(task => task.skippedDate !== date), ...tasks.filter(task => swimmingByProject.get(trainingIdentity(task))?.has(date)
      && !actual.get(date)?.has(trainingIdentity(task)))];
    if (independentSwimming) suggested = suggested.filter(task => !savedProjects.includes(trainingIdentity(task)));
    let record: TrainingRecord;
    if (saved && !independentSwimming && (saved.completed || saved.mode !== 'auto')) {
      record = visibleTrainingRecord(saved, done, tasks);
    } else {
      const effort = independentSwimming ? 'normal' : saved?.effort ?? 'normal';
      record = automaticTraining(date, suggested, settings, periods, effort);
      if (!mainDone && recordedTrainingProjects(record, tasks).some(countsForRecovery)) {
        const recovery = requiredTrainingRecovery(date, activeDays);
        if (recovery) {
          recoveryByDate.set(date, recovery);
          suggested = suggested.filter(isSwimmingTraining);
          record = automaticTraining(date, suggested, settings, periods, effort);
        }
      }
      const pendingSwimming = independentSwimming ? savedProjects.filter(key => !actual.get(date)?.has(key)) : [];
      if (independentSwimming && pendingSwimming.length) {
        const pending = recordedTrainingProjects(record, tasks);
        record = { ...record, plan: [...(pending.length ? [record.plan] : []), independentSwimming.plan].join('\n'),
          projects: [...pending, ...pendingSwimming] };
        suggested = [...suggested, ...pendingSwimming.map(key => byKey.get(key)!)];
      }
      if (done.length) {
        const pending = recordedTrainingProjects(record, tasks);
        const completedPlans = done.filter(task => !independentSwimming || pendingSwimming.length || !savedProjects.includes(trainingIdentity(task)))
          .map(task => `${task.name}${pending.length ? ' · 已完成' : ''}`);
        if (independentSwimming && !pendingSwimming.length) completedPlans.push(`${independentSwimming.plan}${pending.length ? ' · 已完成' : ''}`);
        record = { ...record, completed: pending.length === 0,
          plan: [...(pending.length ? [record.plan] : []), ...completedPlans].join('\n'),
          projects: [...new Set([...pending, ...done.map(trainingIdentity)])] };
      }
      if (recoveryByDate.has(date)) {
        const hasSwimming = recordedTrainingProjects(record, tasks).some(key => !isMainProject(key));
        record = { ...record, effort: hasSwimming ? effort : 'rest',
          plan: hasSwimming ? `主训练休息\n${record.plan}` : '休息' };
      }
    }
    // Only simulate future planned sessions; they never enter the actual history.
    const projects = recordedTrainingProjects(record, tasks);
    for (const key of projects) last.set(key, date);
    if (projects.some(countsForRecovery)) activeDays.add(date);
    if (plans.has(date)) { plans.set(date, record); byDate.set(date, record.completed ? done : suggested); }
  }
  return { plans, byDate, coverage, completedByDate: actual, recoveryByDate, swimmingByProject };
}
