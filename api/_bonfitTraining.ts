import { randomBytes, randomUUID } from 'node:crypto';
import { kv as accountKv } from './_accountKv.js';
import { authorizeAccountScope, runAccountRequest } from './_accountScope.js';
import { entriesKey, LIFE_SETTINGS_KEY, LIFE_TRAINING_ENTRIES_KEY, SAVE_LIFE_ENTRY } from './_bonLife.js';
import { canonicalWxUin, isBonAccountId, wxBindKey, type WxBinding } from './_bonfitBind.js';
import { kv as rawKv } from './_storage.js';
import type { LifeEntry, TrainingRecord } from '../src/utils/bonLife.js';
import { trainingDisplayName, trainingProjectKey, type TrainingProject, type TrainingSettings } from '../src/utils/lifeTraining.js';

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
}
export interface BonfitResult { status: number; body: Record<string, unknown> }

interface StoredPreview {
  wxUin: string;
  date: string;
  baseRevision: string;
  text: string;
  after: TrainingRecord;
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

async function withBinding<T>(wxUin: string, work: (uin: string) => Promise<T>): Promise<T | BonfitResult> {
  const uin = canonicalWxUin(wxUin);
  if (!uin) return invalid('微信身份无效');
  const binding = await rawKv.get<WxBinding>(wxBindKey(uin));
  if (!binding || binding.status !== 'active' || !isBonAccountId(binding.bonAccountId)) return unbound();
  return runAccountRequest(() => {
    authorizeAccountScope(binding.bonAccountId);
    return work(uin);
  });
}

async function library(): Promise<TrainingProject[]> {
  const settings = await accountKv.hget<TrainingSettings>(LIFE_SETTINGS_KEY, 'trainingProjects');
  return Array.isArray(settings?.projects) ? settings.projects.filter(item => item && typeof item.key === 'string' && typeof item.name === 'string') : [];
}

async function readEntry(date: string): Promise<LifeEntry | null> {
  return await accountKv.hget<LifeEntry>(entriesKey(Number(date.slice(0, 4))), `training:${date}`);
}

function dayView(date: string, entry: LifeEntry | null, projects: TrainingProject[]): BonfitDayView | null {
  const training = entry?.training;
  if (!training || typeof training !== 'object') return null;
  const keys = Array.isArray(training.projects) ? training.projects.filter((key): key is string => typeof key === 'string') : [];
  const effort = training.effort === 'easy' || training.effort === 'rest' ? training.effort : 'normal';
  return {
    date,
    revision: typeof entry?.revision === 'string' ? entry.revision : '',
    completed: training.completed === true,
    effort,
    mode: training.mode === 'auto' || training.mode === 'manual' ? training.mode : null,
    projects: keys.map(key => ({ key, name: projects.find(item => item.key === key)?.name ?? trainingDisplayName(key) })),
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

function dayHits(keys: string[], wanted: string, name: string) {
  return keys.filter(key => key === wanted || trainingProjectKey(key) === wanted || trainingDisplayName(key) === name);
}

export async function queryBonfit(wxUin: string, input: { startDate: string; endDate: string; project?: string }): Promise<BonfitResult> {
  const dates = datesInRange(input.startDate, input.endDate);
  if (!dates) return invalid('日期范围无效');
  if (input.project !== undefined && !projectName(input.project)) return invalid('项目名称无效');
  const result = await withBinding(wxUin, async () => {
    const year = Number(dates[0].slice(0, 4));
    const [projects, stored] = await Promise.all([
      library(),
      accountKv.hgetall<Record<string, LifeEntry>>(entriesKey(year)),
    ]);
    const wanted = input.project === undefined ? '' : trainingProjectKey(projectName(input.project) ?? '');
    const days: BonfitDayView[] = [];
    for (const date of dates) {
      const view = dayView(date, stored?.[`training:${date}`] ?? null, projects);
      if (!view) continue;
      if (wanted && !view.projects.some(item => item.key === wanted || trainingProjectKey(item.name) === wanted)) continue;
      days.push(view);
    }
    return { status: 200, body: { bound: true, days, count: days.length } };
  });
  return result;
}

export async function previewBonfitDay(wxUin: string, input: { date: string; op: string; project: string; replacement?: string }, now = Date.now()): Promise<BonfitResult> {
  if (!isCalendarDate(input.date) || !['add', 'replace', 'remove'].includes(input.op)) return invalid('请求无效');
  const project = projectName(input.project);
  if (!project) return invalid('项目名称无效');
  const replacement = input.replacement === undefined ? undefined : projectName(input.replacement);
  if (input.op === 'replace' && !replacement) return invalid('项目名称无效');
  if (input.op !== 'replace' && input.replacement !== undefined) return invalid('请求无效');
  return withBinding(wxUin, async uin => {
    const projects = await library();
    const entry = await readEntry(input.date);
    const current = dayView(input.date, entry, projects);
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
            preview_id: id, date: input.date, revision: preview.baseRevision, before: current,
            after: { projects: namesOf(record.projects ?? [], projects).map((name, index) => ({ key: record.projects?.[index] ?? '', name })), completed: record.completed, effort: record.effort, mode: 'manual' },
          },
        };
      }
    }
    throw new Error('运动记录保存失败');
  });
}

function resolveChange(op: string, project: string, replacement: string | undefined, wanted: string, keys: string[], projects: TrainingProject[], current: BonfitDayView | null): { keys: string[] } | BonfitResult {
  if (!wanted) return candidates('unknown', projects.map(item => item.name));
  if (op === 'add') {
    const present = dayHits(keys, wanted, project);
    if (present.length === 1) return unchanged(current);
    if (present.length > 1) return candidates('ambiguous', namesOf(present, projects));
    const known = libraryHits(projects, wanted);
    if (known.length === 0) return candidates('unknown', projects.map(item => item.name));
    if (known.length > 1) return candidates('ambiguous', known.map(item => item.name));
    return { keys: [...keys, known[0].key] };
  }
  const present = dayHits(keys, wanted, project);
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

export async function commitBonfitDay(wxUin: string, previewId: string, now = Date.now()): Promise<BonfitResult> {
  if (!PREVIEW_ID.test(previewId)) return invalid('预览不存在或已失效');
  return withBinding(wxUin, async uin => {
    const id = previewId.toLowerCase();
    const preview = await readPreview(uin, id, now);
    if (!preview) return invalid('预览不存在或已失效');
    const projects = await library();
    const mutationId = randomBytes(16).toString('hex');
    const year = Number(preview.date.slice(0, 4));
    const field = `training:${preview.date}`;
    const entry = { text: preview.text, revision: mutationId, training: preview.after };
    const saved = await accountKv.eval(SAVE_LIFE_ENTRY, [entriesKey(year), LIFE_TRAINING_ENTRIES_KEY],
      [field, preview.baseRevision, mutationId, JSON.stringify(entry), '', '']);
    const [ok, stored] = evalPair(saved);
    await accountKv.del(previewKey(id));
    const day = dayView(preview.date, stored, projects);
    if (!ok) return { status: 409, body: { error: '这一天的记录已在其他地方更新', current: day } };
    return { status: 200, body: { committed: true, day } };
  });
}

export async function cancelBonfitPreview(wxUin: string, previewId: string, now = Date.now()): Promise<BonfitResult> {
  if (!PREVIEW_ID.test(previewId)) return invalid('预览不存在或已失效');
  return withBinding(wxUin, async uin => {
    const preview = await readPreview(uin, previewId, now);
    if (!preview) return invalid('预览不存在或已失效');
    await accountKv.del(previewKey(previewId.toLowerCase()));
    return { status: 200, body: { cancelled: true } };
  });
}
