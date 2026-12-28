import { generateResultRef, isValidResultRef, resultKey } from './_bonfitResultRef.js';
import { C10_CREATE,C10_COMMIT,C10_RESULT,C10_CANCEL } from './_bonfitResultScripts.js';
import { readCalendarBinding,checkCalendarBinding,calendarReadDenied,calendarBindingState } from './_bonfitCacheScope.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { kv as accountKv } from './_accountKv.js';
import { accountStorageKey, authorizeAccountScope, runAccountRequest } from './_accountScope.js';
import { entriesKey, LIFE_SETTINGS_KEY, LIFE_TRAINING_ENTRIES_KEY, SAVE_LIFE_ENTRY } from './_bonLife.js';
import { bindingSubject, canonicalWxUin, isBonAccountId, wxBindKey, type WxBinding } from './_bonfitBind.js';
import { writeGrantKey, type MiniToolWriteAuth } from './_bonfitWriteGrant.js';
import { ensureGuestAccount } from './_bonfitConnect.js';
import { kv as rawKv } from './_storage.js';
import { shanghaiDay } from './_lifeDone.js';
import { readBonFitYear, readTrainingCompletions, readTrainingProjectSources, readTrainingProjectSourcesWithCompletions } from './_lifeTraining.js';
import { DEFAULT_CYCLE, LIFE_TEXT_LIMIT, parseCycleSettings, type CycleSettings, type LifeEntry, type LifeGender, type TrainingRecord } from '../src/utils/bonLife.js';
import { recordedTrainingProjects, rollingTrainingPlan, trainingPlanLibrary, isTrainingCategory, parseTrainingSettings, trainingDisplayName, trainingIdentity, trainingLibrary, trainingProjectKey, trainingProjectName, type TrainingPlan, type TrainingPlanRule, type TrainingProject, type TrainingSettings } from '../src/utils/lifeTraining.js';

export const BONFIT_PREVIEW_TTL_SECONDS = 600;
const PREVIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BonfitDayProject { key: string; name: string }
export interface BonfitDayView {
  date: string;
  revision: string;
  completed: boolean;
  effort: 'normal' | 'easy' | 'rest';
  mode: 'auto' | 'manual' | null;
  projects: BonfitDayProject[];
  note: string;
}
export interface BonfitProjectChange { op: string; project: string; replacement?: string }
export interface BonfitLibraryProject { name: string; notes: string }
export interface BonfitResult { status: number; body: Record<string, unknown> }

interface StoredPreview {
  kind?: 'day' | 'library' | 'gender' | 'plan';
  wxUin: string;
  date: string;
  baseRevision: string;
  text: string;
  after?: TrainingRecord;
  settings?: TrainingSettings;
  gender?: LifeGender;
  plan?: TrainingPlan;
  expiresAt: number;
}

function invalid(error: string): BonfitResult {
  return { status: 400, body: { error } };
}

function unbound(): BonfitResult {
  return { status: 403, body: { error: '当前微信还没有绑定 Bon 账号' } };
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function nextCalendarDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function datesInRange(start: string, end: string): string[] | null {
  if (!isCalendarDate(start) || !isCalendarDate(end) || start.slice(0, 4) !== end.slice(0, 4) || end < start) return null;
  const dates: string[] = [];
  for (let date = start; date <= end; date = nextCalendarDate(date)) {
    dates.push(date);
    if (dates.length > 31) return null;
  }
  return dates;
}

function projectName(value: string): string | null {
  const name = value.normalize('NFKC').trim();
  if (!name || name.length > 60 || /[\u0000-\u001f]/.test(name)) return null;
  return name;
}

function previewKey(id: string) {
  return `bonfit:preview:v1:${id}`;
}

async function withBinding<T>(wxUin: string, work: (uin: string, binding: WxBinding) => Promise<T>, existingOnly = false): Promise<T | BonfitResult> {
  const uin = existingOnly ? bindingSubject(wxUin) : canonicalWxUin(wxUin);
  if (!uin) return invalid('微信身份无效');
  let binding = await rawKv.get<WxBinding>(wxBindKey(uin));
  if (!binding || binding.status !== 'active' || !isBonAccountId(binding.bonAccountId)) {
    if (existingOnly || (await ensureGuestAccount(uin)) !== 'ready') return unbound();
    binding = await rawKv.get<WxBinding>(wxBindKey(uin));
  }
  if (!binding || binding.status !== 'active' || !isBonAccountId(binding.bonAccountId)) return unbound();
  const currentBinding = binding;
  const accountId = binding.bonAccountId;
  return runAccountRequest(() => {
    authorizeAccountScope(accountId);
    return work(uin, currentBinding);
  });
}

async function librarySettings(): Promise<TrainingSettings> {
  const settings = await accountKv.hget<TrainingSettings>(LIFE_SETTINGS_KEY, 'trainingProjects');
  const projects = Array.isArray(settings?.projects)
    ? settings.projects.filter(item => item && typeof item.key === 'string' && typeof item.name === 'string') : [];
  return { projects, ...(settings?.weekly ? { weekly: settings.weekly } : {}),
    ...(settings?.routine ? { routine: settings.routine } : {}), revision: typeof settings?.revision === 'string' ? settings.revision : '' };
}

async function library(): Promise<TrainingProject[]> {
  return (await librarySettings()).projects;
}

function visibleLibraryFromSources(saved: TrainingSettings, sources: Awaited<ReturnType<typeof readTrainingProjectSources>>): TrainingProject[] {
  const imported = trainingLibrary(sources, saved);
  const savedKeys = new Set(saved.projects.map(item => item.key));
  const synced = imported.filter(item => !savedKeys.has(trainingIdentity(item)) && item.aliases?.length);
  return [...saved.projects.map(item => ({ ...item, name: trainingDisplayName(item.name) })), ...synced.map(item => ({
    key: trainingProjectKey(item.name), name: item.name, notes: item.notes, rotation: item.rotation ?? false,
  }))];
}

async function visibleLibrary(settings?: TrainingSettings): Promise<TrainingProject[]> {
  const saved = settings ?? await librarySettings();
  return visibleLibraryFromSources(saved, await readTrainingProjectSources(saved));
}

function publicProjects(projects: TrainingProject[]): BonfitLibraryProject[] {
  return projects.map(item => ({ name: item.name, notes: item.notes ?? '' }));
}

async function readEntry(date: string): Promise<LifeEntry | null> {
  return await accountKv.hget<LifeEntry>(entriesKey(Number(date.slice(0, 4))), `training:${date}`);
}

function dayView(date: string, entry: LifeEntry | null, projects: TrainingProject[]): BonfitDayView | null {
  const training = entry?.training;
  const note = typeof entry?.text === 'string' ? entry.text : '';
  if (!training || typeof training !== 'object') {
    if (!note) return null;
    return { date, revision: typeof entry?.revision === 'string' ? entry.revision : '', completed: false, effort: 'normal', mode: null, projects: [], note };
  }
  const keys = Array.isArray(training.projects) ? training.projects.filter((key): key is string => typeof key === 'string') : [];
  const effort = training.effort === 'easy' || training.effort === 'rest' ? training.effort : 'normal';
  return {
    date,
    revision: typeof entry?.revision === 'string' ? entry.revision : '',
    completed: training.completed === true,
    effort,
    mode: training.mode === 'auto' || training.mode === 'manual' ? training.mode : null,
    projects: keys.map(key => ({ key, name: projects.find(item => item.key === key)?.name ?? trainingDisplayName(key) })),
    note,
  };
}

function namesOf(keys: string[], projects: TrainingProject[]) {
  return keys.map(key => projects.find(item => item.key === key)?.name ?? trainingDisplayName(key));
}

function nextRecord(keys: string[], previous: TrainingRecord | undefined, projects: TrainingProject[]): TrainingRecord | BonfitResult {
  if (keys.length > 30 || keys.some(key => key.length > 120)) return invalid('运动项目过多');
  const plan = namesOf(keys, projects).join('\n');
  if (plan.length > 1000) return invalid('运动内容过长');
  const completed = keys.length > 0;
  const kept = previous?.effort === 'easy' || previous?.effort === 'rest' || previous?.effort === 'normal' ? previous.effort : 'normal';
  const effort = previous?.effort === 'rest' && completed ? 'normal' : kept;
  return { plan, projects: keys, effort, completed, mode: 'manual' };
}

function candidates(reason: 'unknown' | 'ambiguous', names: string[]): BonfitResult {
  return { status: 200, body: { written: false, reason, candidates: [...new Set(names)].slice(0, 30) } };
}

function unchanged(day: BonfitDayView | null, reason: 'unchanged' | 'duplicate' = 'unchanged'): BonfitResult {
  return { status: 200, body: { written: false, reason, day } };
}

function libraryHits(projects: TrainingProject[], wanted: string) {
  return projects.filter(item => item.key === wanted || trainingProjectKey(item.name) === wanted);
}

function dayHits(keys: string[], wanted: string, projects: TrainingProject[]) {
  return keys.filter(key => {
    const saved = projects.find(item => item.key === key);
    return key === wanted || trainingProjectKey(key) === wanted
      || trainingProjectKey(saved?.name ?? trainingDisplayName(key)) === wanted;
  });
}

function syncedNamesOn(date: string, completions: { date: string; project: string }[]): string[] {
  return completions.filter(item => item.date === date).map(item => item.project);
}

function includeSyncedCompletions(date: string, saved: BonfitDayView | null, syncedNames: string[], library: TrainingProject[]): BonfitDayView | null {
  if (!syncedNames.length) return saved;
  const projects = new Map<string, BonfitDayProject>();
  // A planned exercise counts as completed only after it was logged or synced.
  if (saved?.completed && saved.effort !== 'rest') {
    for (const project of saved.projects) projects.set(trainingProjectKey(project.name) || project.key, project);
  }
  for (const name of syncedNames) {
    const key = trainingProjectKey(name);
    if (!key || projects.has(key)) continue;
    const known = library.find(item => item.key === key || trainingProjectKey(item.name) === key);
    projects.set(key, { key: known?.key ?? key, name: known?.name ?? trainingDisplayName(name) });
  }
  if (!projects.size) return saved;
  return {
    date, revision: saved?.revision ?? '', completed: true, effort: saved?.effort === 'easy' ? 'easy' : 'normal',
    mode: saved?.mode ?? 'auto', projects: [...projects.values()], note: saved?.note ?? '',
  };
}

// Use the same account snapshot and schedule as the web calendar. Project only
// exercise names; calendar notes, task details and cycle data stay on the server.
async function calendarMonth(year: number, month: number, today: string, includeRest = false) {
  const { training, entries, cycle, periodDays } = await readBonFitYear(year);
  const forecast = new Map<string, BonfitDayView>();
  if (training.tasks.length || training.settings?.projects.length) {
    const tasks = trainingPlanLibrary(training.tasks, training.settings);
    const names = new Map(tasks.map(task => [trainingIdentity(task), task.name]));
    const { plans } = rollingTrainingPlan(year, month, today, training, cycle ?? DEFAULT_CYCLE, periodDays, entries);
    for (const [date, plan] of plans) {
      if ((includeRest ? date < today : date <= today) || plan.completed || (!includeRest && plan.effort === 'rest')) continue;
      const projects = recordedTrainingProjects(plan, tasks).map(key => ({ key, name: names.get(key)! }));
      if (projects.length || (includeRest && plan.effort === 'rest')) forecast.set(date, {
        date, projects, completed: false, effort: plan.effort, mode: plan.mode ?? 'auto', revision: '', note: '',
      });
    }
  }
  return { projects: training.settings?.projects ?? [], entries, completions: training.completions ?? [], forecast };
}

async function recordedDays(year: number) {
  const [projects, stored, indexed, completions] = await Promise.all([
    library(),
    accountKv.hgetall<Record<string, LifeEntry>>(entriesKey(year)),
    accountKv.hgetall<Record<string, LifeEntry>>(LIFE_TRAINING_ENTRIES_KEY),
    readTrainingCompletions(),
  ]);
  return { projects, entries: { ...stored, ...indexed }, completions, forecast: new Map<string, BonfitDayView>() };
}

export async function queryBonfit(wxUin: string, input: { startDate: string; endDate: string; project?: string }, existingOnly = false, includeCacheScope = false, includePlans = false): Promise<BonfitResult> {
  const dates = datesInRange(input.startDate, input.endDate);
  if (!dates) return invalid('日期范围无效');
  if (input.project !== undefined && !projectName(input.project)) return invalid('项目名称无效');
  const result = await withBinding(wxUin, async (uin, binding) => {
    const snapshot = includeCacheScope ? calendarBindingState(uin, binding) : null;
    if (snapshot && snapshot.status !== 'ok') return calendarReadDenied(snapshot);
    const year = Number(dates[0].slice(0, 4));
    const today = shanghaiDay();
    const month = Number(input.startDate.slice(5, 7));
    const fullMonth = input.startDate.endsWith('-01') && dates.length === new Date(Date.UTC(year, month, 0)).getUTCDate();
    const { projects, entries, completions, forecast } = existingOnly && !input.project && ((includeCacheScope && fullMonth && input.endDate > today)
      || (includePlans && input.endDate >= today))
      ? await calendarMonth(year, month, today, includePlans)
      : await recordedDays(year);
    const syncedByDate = new Map<string, string[]>();
    for (const { date, project } of completions) {
      if (date < input.startDate || date > input.endDate) continue;
      const names = syncedByDate.get(date);
      if (names) names.push(project);
      else syncedByDate.set(date, [project]);
    }
    const wanted = input.project === undefined ? '' : trainingProjectKey(projectName(input.project) ?? '');
    const days: BonfitDayView[] = [];
    for (const date of dates) {
      const field = `training:${date}`;
      const saved = dayView(date, entries[field] ?? null, projects);
      const actual = includeSyncedCompletions(date, saved, syncedByDate.get(date) ?? [], projects);
      const view = actual?.completed || actual?.effort === 'rest' ? actual : forecast.get(date) ?? actual;
      if (!view) continue;
      if (wanted && !view.projects.some(item => item.key === wanted || trainingProjectKey(item.name) === wanted)) continue;
      days.push(view);
    }
    if (existingOnly) {
      if (snapshot?.status === 'ok') {
        const changed = await checkCalendarBinding(snapshot);
        if (changed) return changed;
      }
      const safe = days.map(({ date, completed, effort, projects }) => {
        const matching = wanted ? projects.filter(item => item.key === wanted || trainingProjectKey(item.name) === wanted) : projects;
        const seen = new Set<string>();
        return { date, completed, effort, projects: matching.filter(item => {
          const key = item.key || trainingProjectKey(item.name);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }).map(({ name }) => ({ name })) };
      });
      return { status: 200, body: { bound: true, days: safe, count: safe.length,
        ...(snapshot?.status === 'ok' ? { cacheScope: snapshot.cacheScope } : {}) } };
    }
    return { status: 200, body: { bound: true, days, count: days.length } };
  }, existingOnly);
  if (includeCacheScope && result.status === 403 && !result.body.code) {
    return { status: result.status, body: { ...result.body, code: 'UNBOUND' } };
  }
  return result;
}

export async function previewBonfitDay(wxUin: string, input: { date: string; op: string; project: string; replacement?: string }, now = Date.now(), existingOnly = false): Promise<BonfitResult> {
  if (!isCalendarDate(input.date) || !['add', 'replace', 'remove'].includes(input.op)) return invalid('请求无效');
  const project = projectName(input.project);
  if (!project) return invalid('项目名称无效');
  const replacement = input.replacement === undefined ? undefined : projectName(input.replacement);
  if (input.op === 'replace' && !replacement) return invalid('项目名称无效');
  if (input.op !== 'replace' && input.replacement !== undefined) return invalid('请求无效');
  return withBinding(wxUin, async uin => {
    const [settings, entry] = await Promise.all([librarySettings(), readEntry(input.date)]);
    const { tasks, completions } = await readTrainingProjectSourcesWithCompletions(settings);
    const projects = visibleLibraryFromSources(settings, tasks);
    const syncedNames = syncedNamesOn(input.date, completions);
    const current = dayView(input.date, entry, projects);
    const before = includeSyncedCompletions(input.date, current, syncedNames, projects);
    const keys = current?.projects.map(item => item.key) ?? [];
    const wanted = trainingProjectKey(project);
    const resolved = resolveChange(input.op, project, replacement, wanted, keys, projects, current);
    if ('status' in resolved) return resolved;
    const record = nextRecord(resolved.keys, entry?.training, projects);
    if ('status' in record) return record;
    const preview: StoredPreview = {
      wxUin: uin, date: input.date, baseRevision: current?.revision ?? '', text: entry?.text ?? '',
      after: record, expiresAt: now + BONFIT_PREVIEW_TTL_SECONDS * 1000,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = randomUUID();
      const saved = await accountKv.set(previewKey(id), preview, { nx: true, ex: BONFIT_PREVIEW_TTL_SECONDS });
      if (saved) {
        return {
          status: 200,
          body: {
            preview_id: id, date: input.date, revision: preview.baseRevision, before,
            after: includeSyncedCompletions(input.date, dayView(input.date,
              { text: preview.text, revision: preview.baseRevision, training: record }, projects), syncedNames, projects),
          },
        };
      }
    }
    throw new Error('运动记录保存失败');
  }, existingOnly);
}

function concreteName(value: string): string | null {
  const name = trainingProjectName(value);
  if (!name || !trainingProjectKey(name) || isTrainingCategory(name)) return null;
  return name;
}

function libraryOutcome(reason: 'unchanged' | 'duplicate' | 'unknown' | 'ambiguous', projects: TrainingProject[]): BonfitResult {
  return { status: 200, body: { written: false, reason, candidates: publicProjects(projects).map(item => item.name) } };
}

const GENDERS: Record<string, LifeGender> = { none: 'none', male: 'male', female: 'female', 无: 'none', 男: 'male', 女: 'female' };

async function readCycle(): Promise<CycleSettings> {
  const stored = await accountKv.hget<CycleSettings>(LIFE_SETTINGS_KEY, 'cycle');
  if (!stored || typeof stored !== 'object') return { ...DEFAULT_CYCLE };
  try { return parseCycleSettings({ ...DEFAULT_CYCLE, ...stored, revision: stored.revision ?? '' }); }
  catch { return { ...DEFAULT_CYCLE, gender: stored.gender }; }
}

async function readPlan(): Promise<TrainingPlan> {
  const stored = await accountKv.hget<TrainingPlan>(LIFE_SETTINGS_KEY, 'trainingPlan');
  const rules = Array.isArray(stored?.rules) ? stored.rules.filter(rule => rule && typeof rule.key === 'string' && Array.isArray(rule.weekdays)) : [];
  return { revision: typeof stored?.revision === 'string' ? stored.revision : '', rules };
}

function namedRules(rules: TrainingPlanRule[], projects: TrainingProject[]) {
  return rules.map(rule => ({ project: projects.find(item => item.key === rule.key)?.name ?? trainingDisplayName(rule.key), weekdays: rule.weekdays }));
}

// Use the caller's authorized account scope, including saved and synced projects.
export async function readBonfitProjectNames(): Promise<string[]> {
  return (await visibleLibrary()).map(({ name }) => name);
}

export async function listBonfitLibrary(wxUin: string, existingOnly = false): Promise<BonfitResult> {
  if (existingOnly) {
    return withBinding(wxUin, async () => ({
      status: 200, body: { projects: (await readBonfitProjectNames()).map(name => ({ name })) },
    }), true);
  }
  return withBinding(wxUin, async () => {
    const [projects, cycle] = await Promise.all([visibleLibrary(), readCycle()]);
    return { status: 200, body: { projects: publicProjects(projects), gender: cycle.gender ?? 'none' } };
  });
}

export async function previewBonfitGender(wxUin: string, gender: string, now = Date.now()): Promise<BonfitResult> {
  const next = GENDERS[gender];
  if (!next) return invalid('性别无效');
  return withBinding(wxUin, async uin => {
    const current = await readCycle();
    if ((current.gender ?? 'none') === next) return { status: 200, body: { written: false, reason: 'unchanged', gender: next } };
    const id = await storePreview({
      kind: 'gender', gender: next, wxUin: uin, date: '', baseRevision: current.revision ?? '', text: '',
      expiresAt: now + BONFIT_PREVIEW_TTL_SECONDS * 1000,
    });
    return { status: 200, body: { preview_id: id, before: { gender: current.gender ?? 'none' }, after: { gender: next } } };
  });
}

export async function previewBonfitPlan(wxUin: string, rules: { project: string; weekdays: number[] }[], now = Date.now()): Promise<BonfitResult> {
  if (!Array.isArray(rules) || rules.length > 30) return invalid('请求无效');
  return withBinding(wxUin, async uin => {
    const projects = await library();
    const current = await readPlan();
    const next: TrainingPlanRule[] = [];
    for (const rule of rules) {
      const name = projectName(rule.project);
      if (!name || !Array.isArray(rule.weekdays)) return invalid('请求无效');
      const weekdays = [...new Set(rule.weekdays)].sort((left, right) => left - right);
      if (!weekdays.length || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return invalid('星期无效');
      const known = libraryHits(projects, trainingProjectKey(name));
      if (!known.length) return candidates('unknown', projects.map(item => item.name));
      if (known.length > 1) return candidates('ambiguous', known.map(item => item.name));
      if (next.some(item => item.key === known[0].key)) return invalid('项目重复');
      next.push({ key: known[0].key, weekdays });
    }
    const same = current.rules.length === next.length && current.rules.every((rule, index) => rule.key === next[index].key && rule.weekdays.join() === next[index].weekdays.join());
    if (same) return { status: 200, body: { written: false, reason: 'unchanged', rules: namedRules(current.rules, projects) } };
    const id = await storePreview({
      kind: 'plan', plan: { revision: current.revision, rules: next }, wxUin: uin, date: '', baseRevision: current.revision, text: '',
      expiresAt: now + BONFIT_PREVIEW_TTL_SECONDS * 1000,
    });
    return { status: 200, body: { preview_id: id, before: { rules: namedRules(current.rules, projects) }, after: { rules: namedRules(next, projects) } } };
  });
}

export async function previewBonfitProject(wxUin: string, input: { op: string; name: string; replacement?: string }, now = Date.now()): Promise<BonfitResult> {
  if (!['add', 'rename'].includes(input.op)) return invalid('请求无效');
  const name = projectName(input.name);
  if (!name) return invalid('项目名称无效');
  const replacement = input.replacement === undefined ? undefined : projectName(input.replacement);
  if (input.op === 'rename' && !replacement) return invalid('项目名称无效');
  return withBinding(wxUin, async uin => {
    const current = await librarySettings();
    const nextName = concreteName(input.op === 'add' ? name : replacement ?? '');
    if (!nextName) return invalid('请填写具体运动项目');
    const visible = await visibleLibrary(current);
    const known = libraryHits(current.projects, trainingProjectKey(name));
    if (input.op === 'rename' && known.length === 0) return libraryOutcome('unknown', current.projects);
    if (input.op === 'rename' && known.length > 1) return libraryOutcome('ambiguous', known);
    const kept = input.op === 'rename' ? known[0] : undefined;
    if (visible.some(item => item.key !== kept?.key && trainingProjectKey(item.name) === trainingProjectKey(nextName))) {
      return libraryOutcome('duplicate', visible);
    }
    if (kept && trainingProjectKey(kept.name) === trainingProjectKey(nextName)) return libraryOutcome('unchanged', current.projects);
    if (input.op === 'add' && current.projects.length >= 60) return invalid('运动项目过多');
    const projects = input.op === 'add'
      ? [...current.projects, { key: randomUUID(), name: nextName, notes: '', rotation: false }]
      : current.projects.map(item => item.key === kept?.key ? { ...item, name: nextName } : item);
    let settings: TrainingSettings;
    try { settings = parseTrainingSettings({ ...current, projects }); }
    catch { return invalid('运动项目设置无效'); }
    const id = await storePreview({
      kind: 'library', wxUin: uin, date: '', baseRevision: current.revision, text: '', settings,
      expiresAt: now + BONFIT_PREVIEW_TTL_SECONDS * 1000,
    });
    return { status: 200, body: { preview_id: id, before: { projects: publicProjects(current.projects) }, after: { projects: publicProjects(settings.projects) } } };
  });
}

function explicitRecord(keys: string[], projects: TrainingProject[], effort: TrainingRecord['effort'], completed: boolean): TrainingRecord | BonfitResult {
  if (keys.length > 30 || keys.some(key => key.length > 120)) return invalid('运动项目过多');
  const plan = namesOf(keys, projects).join('\n');
  if (plan.length > 1000) return invalid('运动内容过长');
  return { plan, projects: keys, effort, completed, mode: 'manual' };
}

export async function previewBonfitRecord(wxUin: string, input: { date: string; changes?: BonfitProjectChange[]; effort?: string; completed?: boolean; note?: string }, now = Date.now()): Promise<BonfitResult> {
  if (!isCalendarDate(input.date)) return invalid('请求无效');
  if (input.effort !== undefined && input.effort !== 'normal' && input.effort !== 'easy' && input.effort !== 'rest') return invalid('请求无效');
  if (input.completed !== undefined && typeof input.completed !== 'boolean') return invalid('请求无效');
  const note = input.note === undefined ? undefined : input.note.normalize('NFKC');
  if (note !== undefined && (note.length > LIFE_TEXT_LIMIT || /[\u0000-\u001f]/.test(note))) return invalid('备注过长');
  return withBinding(wxUin, async uin => {
    const [settings, entry] = await Promise.all([librarySettings(), readEntry(input.date)]);
    const { tasks, completions } = await readTrainingProjectSourcesWithCompletions(settings);
    const projects = visibleLibraryFromSources(settings, tasks);
    const syncedNames = syncedNamesOn(input.date, completions);
    const current = dayView(input.date, entry, projects);
    const before = includeSyncedCompletions(input.date, current, syncedNames, projects);
    let keys = current?.projects.map(item => item.key) ?? [];
    if (input.changes) {
      for (const change of input.changes) {
        const project = projectName(change.project);
        if (!project || !['add', 'replace', 'remove'].includes(change.op)) return invalid('请求无效');
        const replacement = change.replacement === undefined ? undefined : projectName(change.replacement);
        if (change.op === 'replace' && !replacement) return invalid('项目名称无效');
        const resolved = resolveChange(change.op, project, replacement, trainingProjectKey(project), keys, projects, current);
        if (!('keys' in resolved)) {
          if (resolved.body.reason === 'unchanged' || resolved.body.reason === 'duplicate') continue;
          return resolved;
        }
        keys = resolved.keys;
      }
    }
    const effort = input.effort === 'easy' || input.effort === 'rest' || input.effort === 'normal' ? input.effort : current?.effort ?? 'normal';
    const completed = input.completed !== undefined ? input.completed : current?.completed ?? keys.length > 0;
    const text = note ?? entry?.text ?? '';
    const editing = Boolean(input.changes || input.effort !== undefined || input.completed !== undefined);
    const after = editing ? explicitRecord(keys, projects, effort, completed) : entry?.training;
    if (after && 'status' in after) return after;
    const sameProjects = (current?.projects.map(item => item.key) ?? []).join('\0') === keys.join('\0');
    if (sameProjects && effort === (current?.effort ?? 'normal') && completed === (current?.completed ?? false) && text === (entry?.text ?? '')) {
      return unchanged(current);
    }
    const id = await storePreview({
      kind: 'day', wxUin: uin, date: input.date, baseRevision: current?.revision ?? '', text, after,
      expiresAt: now + BONFIT_PREVIEW_TTL_SECONDS * 1000,
    });
    const afterEntry: LifeEntry = { text, revision: current?.revision ?? '', ...(after ? { training: after } : {}) };
    return {
      status: 200,
      body: { preview_id: id, date: input.date, revision: current?.revision ?? '', before,
        after: includeSyncedCompletions(input.date, dayView(input.date, afterEntry, projects), syncedNames, projects) },
    };
  });
}

async function storePreview(preview: StoredPreview): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const id = randomUUID();
    if (await accountKv.set(previewKey(id), preview, { nx: true, ex: BONFIT_PREVIEW_TTL_SECONDS })) return id;
  }
  throw new Error('运动记录保存失败');
}

function resolveChange(op: string, project: string, replacement: string | undefined, wanted: string, keys: string[], projects: TrainingProject[], current: BonfitDayView | null): { keys: string[] } | BonfitResult {
  if (!wanted) return candidates('unknown', projects.map(item => item.name));
  if (op === 'add') {
    const present = dayHits(keys, wanted, projects);
    if (present.length === 1) return unchanged(current);
    if (present.length > 1) return candidates('ambiguous', namesOf(present, projects));
    const known = libraryHits(projects, wanted);
    if (known.length === 0) return candidates('unknown', projects.map(item => item.name));
    if (known.length > 1) return candidates('ambiguous', known.map(item => item.name));
    return { keys: [...keys, known[0].key] };
  }
  const present = dayHits(keys, wanted, projects);
  if (present.length === 0) return candidates('unknown', namesOf(keys, projects));
  if (present.length > 1) return candidates('ambiguous', namesOf(present, projects));
  if (op === 'remove') return { keys: keys.filter(key => key !== present[0]) };
  const nextName = replacement ?? '';
  const nextWanted = trainingProjectKey(nextName);
  const known = libraryHits(projects, nextWanted);
  if (!nextWanted || known.length === 0) return candidates('unknown', projects.map(item => item.name));
  if (known.length > 1) return candidates('ambiguous', known.map(item => item.name));
  if (present[0] === known[0].key) return unchanged(current);
  if (keys.includes(known[0].key)) return unchanged(current, 'duplicate');
  return { keys: keys.map(key => key === present[0] ? known[0].key : key) };
}

async function readPreview(uin: string, previewId: string, now: number): Promise<StoredPreview | null> {
  if (!PREVIEW_ID.test(previewId)) return null;
  const id = previewId.toLowerCase();
  const preview = await accountKv.get<StoredPreview>(previewKey(id));
  if (!preview || preview.wxUin !== uin) return null;
  if (preview.expiresAt <= now) {
    await accountKv.del(previewKey(id));
    return null;
  }
  return preview;
}

function evalPair(value: unknown): [boolean, LifeEntry | null] {
  if (!Array.isArray(value)) throw new Error('运动记录保存失败');
  const raw = value[1];
  const entry = typeof raw === 'string' ? (raw ? JSON.parse(raw) as LifeEntry : null) : raw && typeof raw === 'object' ? raw as LifeEntry : null;
  return [Number(value[0]) === 1, entry];
}

// Both mini tools edit the same web entry and training index, with the same revision check.
// The caller must already have entered the authorized account scope.
export async function saveTrainingDay(date: string, base: string, revision: string, text: string, training?: TrainingRecord) {
  const entry = { text, revision, ...(training ? { training } : {}) };
  return evalPair(await accountKv.eval(SAVE_LIFE_ENTRY, [entriesKey(Number(date.slice(0, 4))), LIFE_TRAINING_ENTRIES_KEY],
    [`training:${date}`, base, revision, JSON.stringify(entry), '', '']));
}

export async function trainingSnapshot(date: string) {
  const [settings, entry] = await Promise.all([librarySettings(), readEntry(date)]);
  const { tasks, completions } = await readTrainingProjectSourcesWithCompletions(settings);
  const projects = visibleLibraryFromSources(settings, tasks);
  const synced = syncedNamesOn(date, completions);
  return { entry, projects, synced, libraryRevision: settings.revision };
}

export { readEntry as readTrainingDay, resolveChange as resolveTrainingChange, explicitRecord as buildTrainingRecord };

export async function commitBonfitDay(wxUin: string, previewId: string, now = Date.now(), existingOnly = false): Promise<BonfitResult> {
  if (!PREVIEW_ID.test(previewId)) return invalid('预览不存在或已失效');
  return withBinding(wxUin, async uin => {
    const id = previewId.toLowerCase();
    const preview = await readPreview(uin, id, now);
    if (!preview) return invalid('预览不存在或已失效');
    if (preview.kind === 'library') return commitLibrary(id, preview);
    if (preview.kind === 'gender') return commitGender(id, preview);
    if (preview.kind === 'plan') return commitPlan(id, preview);
    const [projects, completions] = await Promise.all([library(), readTrainingCompletions()]);
    const syncedNames = syncedNamesOn(preview.date, completions);
    const mutationId = randomBytes(16).toString('hex');
    const [ok, stored] = await saveTrainingDay(preview.date, preview.baseRevision, mutationId, preview.text, preview.after);
    await accountKv.del(previewKey(id));
    const day = includeSyncedCompletions(preview.date, dayView(preview.date, stored, projects), syncedNames, projects);
    if (!ok) return { status: 409, body: { error: '这一天的记录已在其他地方更新', current: day } };
    return { status: 200, body: { committed: true, day } };
  }, existingOnly);
}

async function commitSetting(id: string, field: string, baseRevision: string, value: unknown, marker: string) {
  const mutationId = randomBytes(16).toString('hex');
  const next = { ...(value as object), revision: mutationId };
  const saved = await accountKv.eval(SAVE_LIFE_ENTRY, [LIFE_SETTINGS_KEY],
    [field, baseRevision, mutationId, JSON.stringify(next), marker]);
  const [ok, stored] = evalPair(saved);
  await accountKv.del(previewKey(id));
  return { ok, stored, revision: mutationId };
}

async function commitGender(id: string, preview: StoredPreview): Promise<BonfitResult> {
  if (!preview.gender) return invalid('预览不存在或已失效');
  const current = await readCycle();
  const next = parseCycleSettings({ ...current, gender: preview.gender, revision: current.revision ?? '' });
  const saved = await commitSetting(id, 'cycle', preview.baseRevision, next, 'cycle');
  if (!saved.ok) return { status: 409, body: { error: '性别已在其他地方更新', current: { gender: current.gender ?? 'none' } } };
  return { status: 200, body: { committed: true, gender: preview.gender } };
}

async function commitPlan(id: string, preview: StoredPreview): Promise<BonfitResult> {
  if (!preview.plan) return invalid('预览不存在或已失效');
  const saved = await commitSetting(id, 'trainingPlan', preview.baseRevision, { rules: preview.plan.rules }, 'training-plan');
  const projects = await library();
  if (!saved.ok) return { status: 409, body: { error: '训练课表已在其他地方更新', current: { rules: namedRules((await readPlan()).rules, projects) } } };
  return { status: 200, body: { committed: true, rules: namedRules(preview.plan.rules, projects) } };
}

async function commitLibrary(id: string, preview: StoredPreview): Promise<BonfitResult> {
  if (!preview.settings) return invalid('预览不存在或已失效');
  const mutationId = randomBytes(16).toString('hex');
  const next = { ...preview.settings, revision: mutationId };
  const saved = await accountKv.eval(SAVE_LIFE_ENTRY, [LIFE_SETTINGS_KEY],
    ['trainingProjects', preview.baseRevision, mutationId, JSON.stringify(next), 'training-settings']);
  const [ok, stored] = evalPair(saved);
  await accountKv.del(previewKey(id));
  const projects = stored && typeof stored === 'object' && Array.isArray((stored as TrainingSettings).projects)
    ? (stored as TrainingSettings).projects : preview.settings.projects;
  if (!ok) return { status: 409, body: { error: '项目库已在其他地方更新', current: { projects: publicProjects(projects) } } };
  return { status: 200, body: { committed: true, projects: publicProjects(projects) } };
}

export async function cancelBonfitPreview(wxUin: string, previewId: string, now = Date.now(), existingOnly = false): Promise<BonfitResult> {
  if (!PREVIEW_ID.test(previewId)) return invalid('预览不存在或已失效');
  return withBinding(wxUin, async uin => {
    const preview = await readPreview(uin, previewId, now);
    if (!preview) return invalid('预览不存在或已失效');
    await accountKv.del(previewKey(previewId.toLowerCase()));
    return { status: 200, body: { cancelled: true } };
  }, existingOnly);
}

// ---- 小工具专用运动日预览与取消 ----
// 独立于旧 PA/项目库/计划预览：只允许 day，固定绑定主体、账号、bindingId、授权版本、
// 日记录版本、操作、目标项目和替换项；只存短时申请，不写运动记录。
export const MINITOOL_PREVIEW_KIND = 'minitool-day';
const MINITOOL_PREVIEW_PREFIX = 'bonfit:minitool-preview:v1:';

export interface MiniToolMonthDay { date: string; projects: string[]; completed: boolean; rest: boolean }
export interface MiniToolPreviewRecord {
  kind: typeof MINITOOL_PREVIEW_KIND | 'minitool-day-c10-r1';
  resultRef?: string;
  subject: string;
  bindingId: string;
  accountId: string;
  grantVersion: string;
  date: string;
  op: 'add' | 'replace' | 'remove';
  project: string;
  projectKey: string;
  replacement?: string;
  replacementKey?: string;
  baseRevision: string;
  libraryRevision: string;
  text: string;
  record?: TrainingRecord;
  before: MiniToolMonthDay | null;
  after: MiniToolMonthDay | null;
  expiresAt: number;
}

function miniToolPreviewKey(id: string) {
  return `${MINITOOL_PREVIEW_PREFIX}${id}`;
}

function miniToolMonthDay(view: BonfitDayView | null): MiniToolMonthDay | null {
  if (!view) return null;
  return { date: view.date, projects: view.projects.map(item => item.name), completed: view.completed, rest: view.effort === 'rest' };
}

function miniToolOutcome(result: BonfitResult): BonfitResult {
  const reason = result.body.reason;
  if (reason === 'unchanged' || reason === 'duplicate') return { status: 200, body: { written: false, reason } };
  if (reason === 'unknown' || reason === 'ambiguous') {
    return { status: 200, body: { written: false, reason, candidates: result.body.candidates } };
  }
  return result;
}

export async function previewMiniToolDay(auth: MiniToolWriteAuth, input: { date: string; op: string; project: string; replacement?: string; resultCapability?: boolean }, now = Date.now()): Promise<BonfitResult> {
  if (input.resultCapability && process.env.STORAGE_BACKEND !== 'turso') return {status:503,body:{code:'UPSTREAM'}};
  if (!isCalendarDate(input.date) || !['add', 'replace', 'remove'].includes(input.op)) return invalid('请求无效');
  const project = projectName(input.project);
  if (!project) return invalid('项目名称无效');
  const replacement = input.replacement === undefined ? undefined : projectName(input.replacement);
  if (input.op === 'replace' && !replacement) return invalid('项目名称无效');
  if (input.op !== 'replace' && input.replacement !== undefined) return invalid('请求无效');
  const op = input.op as MiniToolPreviewRecord['op'];
  return runAccountRequest(async () => {
    authorizeAccountScope(auth.binding.bonAccountId);
    const binding = await rawKv.get<WxBinding>(wxBindKey(auth.subject));
    if (!binding || binding.status !== 'active' || !isBonAccountId(binding.bonAccountId)
        || binding.bindingId !== auth.binding.bindingId || binding.bonAccountId !== auth.binding.bonAccountId) {
      return { status: 403, body: { error: '当前微信还没有绑定 Bon 账号', code: 'UNBOUND' } };
    }
    const [settings, entry] = await Promise.all([librarySettings(), readEntry(input.date)]);
    const { tasks, completions } = await readTrainingProjectSourcesWithCompletions(settings);
    const projects = visibleLibraryFromSources(settings, tasks);
    const syncedNames = syncedNamesOn(input.date, completions);
    const current = dayView(input.date, entry, projects);
    const beforeFull = includeSyncedCompletions(input.date, current, syncedNames, projects);
    const keys = current?.projects.map(item => item.key) ?? [];
    const wanted = trainingProjectKey(project);
    const resolved = resolveChange(op, project, replacement, wanted, keys, projects, current);
    if ('status' in resolved) return miniToolOutcome(resolved);
    if (beforeFull?.effort === 'rest') {
      return { status: 409, body: { error: '休息日不能直接修改运动项目', code: 'CONFLICT' } };
    }
    if (current && !current.completed && current.projects.length > 0 && (op === 'add' || op === 'replace')) {
      return { status: 409, body: { error: '计划日尚未完成，请先在网页确认完成', code: 'CONFLICT' } };
    }
    if (current && current.completed && current.projects.length > 0 && op === 'remove' && current.projects.length === 1 && beforeFull && beforeFull.projects.length > 1) {
      return { status: 409, body: { error: '这一天还有同步记录，暂不能只删除本项', code: 'CONFLICT' } };
    }
    const record = nextRecord(resolved.keys, entry?.training, projects);
    if ('status' in record) return record;
    const text = entry?.text ?? '';
    const afterEntry: LifeEntry = { text, revision: current?.revision ?? '', training: record };
    const afterFull = includeSyncedCompletions(input.date, dayView(input.date, afterEntry, projects), syncedNames, projects);
    const preview: MiniToolPreviewRecord = {
      kind: MINITOOL_PREVIEW_KIND,
      subject: auth.subject, bindingId: auth.binding.bindingId, accountId: auth.binding.bonAccountId, grantVersion: auth.grantVersion,
      date: input.date, op, project, projectKey: wanted,
      ...(replacement === undefined ? {} : { replacement, replacementKey: trainingProjectKey(replacement) }),
      baseRevision: current?.revision ?? '', libraryRevision: settings.revision, text, record,
      before: miniToolMonthDay(beforeFull), after: miniToolMonthDay(afterFull),
      expiresAt: now + BONFIT_PREVIEW_TTL_SECONDS * 1000,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = randomUUID();
      const resultRef=input.resultCapability?generateResultRef():undefined;
      const record=resultRef?{kind:'bonfit-result',resultRef,previewId:id,subject:auth.subject,accountId:auth.binding.bonAccountId,bindingId:auth.binding.bindingId,month:input.date.slice(0,7),expiresAt:preview.expiresAt,status:'pending',createdAt:now}:null;
      const created=record
        ?await rawKv.eval(C10_CREATE,[accountStorageKey(miniToolPreviewKey(id)),accountStorageKey(resultKey(resultRef!))],[JSON.stringify({...preview,kind:'minitool-day-c10-r1',resultRef}),JSON.stringify(record),String(BONFIT_PREVIEW_TTL_SECONDS)])
        :await accountKv.set(miniToolPreviewKey(id),preview,{nx:true,ex:BONFIT_PREVIEW_TTL_SECONDS});
      if (created) {
        if(record)preview.expiresAt=Number(created);
        return {
          status: 200,
          body: {
            preview_id: id, date: input.date, op,
            ...(resultRef?{result_ref:resultRef,result_capability:'c10-r1',cacheScope:(calendarBindingState(auth.subject,auth.binding) as {cacheScope?:string}).cacheScope}:{}),
            before: preview.before, after: preview.after, expiresAt: preview.expiresAt,
          },
        };
      }
    }
    throw new Error('运动记录保存失败');
  });
}

export const COMMIT_MINITOOL_DAY = `
local previewRaw = redis.call('get', KEYS[1])
if not previewRaw or previewRaw == '' then return {-1, ''} end
local preview = cjson.decode(previewRaw)
if preview.kind ~= 'minitool-day' or preview.subject ~= ARGV[1] or preview.accountId ~= ARGV[3] or preview.date ~= ARGV[11] then return {-1, ''} end
if tonumber(preview.expiresAt) <= tonumber(ARGV[4]) then
  redis.call('del', KEYS[1])
  return {-2, ''}
end
local bindingRaw = redis.call('get', KEYS[4])
if not bindingRaw or bindingRaw == '' then
  redis.call('del', KEYS[1])
  return {-3, ''}
end
local binding = cjson.decode(bindingRaw)
if binding.status ~= 'active' or binding.bindingId ~= ARGV[2] or binding.bonAccountId ~= ARGV[3] or preview.bindingId ~= ARGV[2] then
  redis.call('del', KEYS[1])
  return {-3, ''}
end
local grantRaw = redis.call('get', KEYS[5])
if grantRaw and grantRaw ~= '' then
  local grant = cjson.decode(grantRaw)
  if grant.subject ~= ARGV[1] or grant.bindingId ~= ARGV[2] or grant.accountId ~= ARGV[3] or grant.scope ~= 'day-edit-v1'
     or grant.revokedAt ~= cjson.null or grant.version ~= ARGV[5] or preview.grantVersion ~= ARGV[5] then
    redis.call('del', KEYS[1])
    return {-4, ''}
  end
else
  if ARGV[6] ~= '1' or ARGV[5] ~= 'env' or preview.grantVersion ~= 'env' then
    redis.call('del', KEYS[1])
    return {-4, ''}
  end
end
local settingsRaw = redis.call('hget', KEYS[6], 'trainingProjects')
local libraryRevision = ''
if settingsRaw and settingsRaw ~= '' then
  local settings = cjson.decode(settingsRaw)
  if settings and settings.revision then libraryRevision = settings.revision end
end
if libraryRevision ~= ARGV[7] or preview.libraryRevision ~= ARGV[7] then
  redis.call('del', KEYS[1])
  return {-5, ''}
end
local currentRaw = redis.call('hget', KEYS[2], ARGV[8])
local currentRevision = ''
if currentRaw and currentRaw ~= '' then
  local current = cjson.decode(currentRaw)
  if current and current.revision then currentRevision = current.revision end
end
if currentRevision ~= ARGV[9] or preview.baseRevision ~= ARGV[9] then
  redis.call('del', KEYS[1])
  return {-6, currentRaw or ''}
end
local nextEntry = {}
if currentRaw and currentRaw ~= '' then
  local current = cjson.decode(currentRaw)
  for k, v in pairs(current) do nextEntry[k] = v end
end
nextEntry.text = preview.text or ''
nextEntry.revision = ARGV[10]
nextEntry.training = preview.record
local encoded = cjson.encode(nextEntry)
redis.call('hset', KEYS[2], ARGV[8], encoded)
redis.call('hset', KEYS[3], ARGV[8], encoded)
redis.call('del', KEYS[1])
return {1, encoded}
`.trim();

export const CANCEL_MINITOOL_PREVIEW = `
local previewRaw = redis.call('get', KEYS[1])
if not previewRaw or previewRaw == '' then return {-1, ''} end
local preview = cjson.decode(previewRaw)
if preview.kind ~= 'minitool-day' or preview.subject ~= ARGV[1] or preview.accountId ~= ARGV[2] then return {-1, ''} end
if tonumber(preview.expiresAt) <= tonumber(ARGV[3]) then
  redis.call('del', KEYS[1])
  return {-2, ''}
end
redis.call('del', KEYS[1])
return {1, ''}
`.trim();

function evalOutcome(value: unknown): [number, unknown] {
  if (!Array.isArray(value)) throw new Error('运动记录保存失败');
  return [Number(value[0]), value[1]];
}

function decodeEntryValue(raw: unknown): LifeEntry | null {
  if (typeof raw === 'string') return raw ? JSON.parse(raw) as LifeEntry : null;
  return raw && typeof raw === 'object' ? raw as LifeEntry : null;
}

export async function commitMiniToolDay(auth: MiniToolWriteAuth, previewId: string, now = Date.now()): Promise<BonfitResult> {
  if (!PREVIEW_ID.test(previewId)) return { status: 400, body: { error: '预览不存在或已失效', code: 'NOT_FOUND' } };
  const id = previewId.toLowerCase();
  const accountId = auth.binding.bonAccountId;
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const preview = await accountKv.get<MiniToolPreviewRecord>(miniToolPreviewKey(id));
    if (!preview || ![MINITOOL_PREVIEW_KIND,'minitool-day-c10-r1'].includes(preview.kind) || preview.subject !== auth.subject
        || preview.accountId !== accountId || !isCalendarDate(preview.date)) {
      return { status: 400, body: { error: '预览不存在或已失效', code: 'NOT_FOUND' } };
    }
    const year = Number(preview.date.slice(0, 4));
    const field = `training:${preview.date}`;
    const mutationId = randomBytes(16).toString('hex');
    const keys = [
      accountStorageKey(miniToolPreviewKey(id)),
      accountStorageKey(entriesKey(year)),
      accountStorageKey(LIFE_TRAINING_ENTRIES_KEY),
      wxBindKey(auth.subject),
      writeGrantKey(auth.subject),
      accountStorageKey(LIFE_SETTINGS_KEY),
    ];
    const args = [
      auth.subject, auth.binding.bindingId, accountId, String(now),
      auth.grantVersion, auth.grantVersion === 'env' ? '1' : '0',
      preview.libraryRevision ?? '', field, preview.baseRevision, mutationId, preview.date,
    ];
    const c10=preview.kind==='minitool-day-c10-r1';
    if(c10){
      if(process.env.STORAGE_BACKEND!=='turso'||!isValidResultRef(preview.resultRef!))return {status:503,body:{code:'UPSTREAM'}};
      keys.push(accountStorageKey(resultKey(preview.resultRef!)));args.push(preview.resultRef!,id);
    }
    const raw = await rawKv.eval(c10?C10_COMMIT:COMMIT_MINITOOL_DAY, keys, args);
    const [code, storedRaw] = evalOutcome(raw);
    if (code === 1) {
      const stored = decodeEntryValue(storedRaw);
      const settings = await librarySettings();
      const { tasks, completions } = await readTrainingProjectSourcesWithCompletions(settings);
      const projects = visibleLibraryFromSources(settings, tasks);
      const syncedNames = syncedNamesOn(preview.date, completions);
      const day = includeSyncedCompletions(preview.date, dayView(preview.date, stored, projects), syncedNames, projects);
      return { status: 200, body: { committed: true, day: miniToolMonthDay(day) } };
    }
    if (code === -2) return { status: 400, body: { error: '预览已过期', code: 'EXPIRED' } };
    if (code === -3) return { status: 403, body: { error: '当前微信还没有绑定 Bon 账号', code: 'UNBOUND' } };
    if (code === -4) return { status: 403, body: { error: '当前小工具未获编辑授权', code: 'READ_ONLY' } };
    if (code === -5) return { status: 409, body: { error: '运动项目库已更新，请重新预览', code: 'CONFLICT' } };
    if (code === -6) return { status: 409, body: { error: '这一天的记录已在其他地方更新', code: 'CONFLICT' } };
    return { status: 400, body: { error: '预览不存在或已失效', code: 'NOT_FOUND' } };
  });
}

export async function cancelMiniToolPreview(subject: string, previewId: string, now = Date.now()): Promise<BonfitResult> {
  const uin = bindingSubject(subject);
  if (!uin || !uin.startsWith('mt:')) return { status: 403, body: { error: '小工具身份无效', code: 'READ_ONLY' } };
  if (!PREVIEW_ID.test(previewId)) return { status: 400, body: { error: '预览不存在或已失效', code: 'NOT_FOUND' } };
  const binding = await rawKv.get<WxBinding>(wxBindKey(uin));
  if (!binding || binding.status !== 'active' || !isBonAccountId(binding.bonAccountId)) {
    return { status: 403, body: { error: '当前微信还没有绑定 Bon 账号', code: 'UNBOUND' } };
  }
  const accountId = binding.bonAccountId;
  const id = previewId.toLowerCase();
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const preview=await accountKv.get<MiniToolPreviewRecord>(miniToolPreviewKey(id));
    const c10=preview?.kind==='minitool-day-c10-r1';
    if(c10&&(process.env.STORAGE_BACKEND!=='turso'||!isValidResultRef(preview.resultRef!)))return {status:503,body:{code:'UPSTREAM'}};
    const raw = await rawKv.eval(c10?C10_CANCEL:CANCEL_MINITOOL_PREVIEW,c10?[accountStorageKey(miniToolPreviewKey(id)),accountStorageKey(resultKey(preview!.resultRef!))]:[accountStorageKey(miniToolPreviewKey(id))],c10?[uin,accountId,binding.bindingId]:[uin,accountId,String(now)]);
    const [code] = evalOutcome(raw);
    if (code === 1) return { status: 200, body: { cancelled: true } };
    if (code === -2) return { status: 400, body: { error: '预览已过期', code: 'EXPIRED' } };
    return { status: 400, body: { error: '预览不存在或已失效', code: 'NOT_FOUND' } };
  });
}

export async function queryMiniToolResult(subject:string,ref:string):Promise<BonfitResult>{
  if(!isValidResultRef(ref))return {status:400,body:{code:'INVALID'}};
  if(process.env.STORAGE_BACKEND!=='turso')return {status:503,body:{code:'UPSTREAM'}};
  const snapshot=await readCalendarBinding(subject);
  if(snapshot.status!=='ok')return calendarReadDenied(snapshot);
  return runAccountRequest(async()=>{
    authorizeAccountScope(snapshot.binding.bonAccountId);
    const raw=await rawKv.eval(C10_RESULT,[accountStorageKey(resultKey(ref)),wxBindKey(subject)],[subject,snapshot.binding.bonAccountId,snapshot.binding.bindingId,accountStorageKey(MINITOOL_PREVIEW_PREFIX)]);
    const changed=await checkCalendarBinding(snapshot);if(changed)return changed;
    if(!raw)return {status:200,body:{result_ref:ref,cacheScope:snapshot.cacheScope,status:'unknown'}};
    const rec=typeof raw==='string'?JSON.parse(raw):raw;
    return {status:200,body:{result_ref:ref,month:rec.month,cacheScope:snapshot.cacheScope,status:rec.status,committed:rec.status==='saved'}};
  });
}
