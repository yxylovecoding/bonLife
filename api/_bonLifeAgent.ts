import { createHash, randomUUID } from 'node:crypto';
import { kv as accountKv } from './_accountKv.js';
import { authorizeAccountScope, runAccountRequest } from './_accountScope.js';
import { kv as rawKv } from './_storage.js';
import {
  accountBindKey, bindingAuthVersion, bindingModules, bindingSubject, bonlifePreviewKey,
  canonicalWxUin, CONSUME_SITE_BIND, isBonAccountId, readSiteBindCode, SITE_SCOPE, siteBindCodeKey,
  UPDATE_BONLIFE_PREVIEW, wxBindKey, type WxBinding,
} from './_bonfitBind.js';
import { queryBonfit } from './_bonfitTraining.js';
import {
  calendarDateInTimeZone, decryptTickTickToken, readAllTickTickTasks, routineTaskDate, routineTaskPayload,
  TICKTICK_CONNECTION_KEY, TickTickOpenApiClient,
  type TickTickApi, type TickTickConnection, type TickTickTask,
} from './_ticktickTrips.js';
import { isPendingTickTickTask } from './_ticktickTaskState.js';
import {
  DAILY_PLAN_KEY, DAILY_PLAN_SETTINGS_KEY, estimateTaskMinutes, planTickTickDay, type DailyPlanState,
} from './_ticktickDailyPlan.js';
import { availabilityProfile } from './_dailyAvailability.js';
import { readBonCalInputs } from './_bonCal/repository.js';
import { resolveCalendarState } from '../src/boncal/daily.js';
import type { OutlookAvailability } from '../src/boncal/events.js';

export const BONLIFE_PREVIEW_TTL_SECONDS = 600;
const PREVIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODULE_NAMES: Record<string, string> = {
  log: 'BonLog', fit: 'BonFit', well: 'BonWell', done: 'DoneList',
  orche: 'Orche', bills: 'BonBills', clothes: 'BonClothes', cv: 'BonCV',
};
const OUTLOOK_SNAPSHOTS_KEY = 'outlook:calendar-snapshots:v1';
const DAY = 86_400_000;
const addDays = (date: string, count: number) => new Date(Date.parse(`${date}T00:00:00Z`) + count * DAY).toISOString().slice(0, 10);

export interface BonlifeResponse {
  status: number;
  body: { ok: true; data: unknown } | { ok: false; error: { code: string; message?: string } };
}

export const bonlifeOk = (data: unknown, status = 200): BonlifeResponse => ({ status, body: { ok: true, data } });
export const bonlifeError = (code: string, status = 400, message?: string): BonlifeResponse => ({
  status, body: { ok: false, error: { code, ...(message ? { message } : {}) } },
});

export interface SitePreview {
  previewId: string;
  subject: string;
  appuin: string;
  wxUin: string;
  bonAccountId: string;
  accountLabel: string;
  modules: string[];
  writeModules: string[];
  mode: 'code' | 'reuse';
  codeKey?: string;
  legacyBindingId?: string;
  status: 'pending' | 'committing' | 'done' | 'conflict' | 'expired';
  createdAt: string;
  expiresAt: number;
  result?: unknown;
}

export interface OrcheChange {
  id: string; projectId: string; title: string; from: string | null; to: string | null; minutes: number;
}

export interface ActionPreview {
  previewId: string;
  kind: 'action' | 'orche';
  subject: string;
  appuin: string;
  wxUin: string;
  bonAccountId: string;
  bindingId: string;
  authVersion: number;
  module: string;
  action: string;
  target: { projectId: string; projectName: string };
  changes: Record<string, unknown>;
  before: unknown;
  after: unknown;
  external: Record<string, unknown>;
  connectionId: string;
  status: 'pending' | 'committing' | 'done' | 'cancelled' | 'expired' | 'uncertain' | 'failed' | 'partial';
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
  result?: Record<string, unknown>;
  reserve?: { minutes: number; title: string; start: string; end: string; date: string };
  trialChanges?: OrcheChange[];
  unfitted?: Array<{ id: string; projectId: string; title: string; minutes: number }>;
  snapshot?: string;
}

const bindPreviewKey = (id: string) => `auth:bonlife-bind-preview:v1:${id}`;
const iso = (now = Date.now()) => new Date(now).toISOString();
const codeOf = (value: unknown) => Array.isArray(value) ? Number(value[0]) : Number.NaN;
const localDay = (now = Date.now()) => calendarDateInTimeZone(new Date(now).toISOString(), 'Asia/Shanghai')!;

function validAppuin(value: unknown): string | null {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const appuin = Number(value);
  return appuin > 0 && appuin <= 0xffffffff ? String(appuin) : null;
}

export function toolSubject(appuin: string, wxUin: string): string | null {
  const tool = validAppuin(appuin);
  const uin = canonicalWxUin(wxUin);
  if (!tool || !uin) return null;
  return bindingSubject(`mt:${tool}:${uin}`);
}

function legacyAppuin(): string | null {
  return validAppuin(process.env.BONFIT_LEGACY_TOOL_APPUIN?.trim() ?? '');
}

async function readBinding(subject: string): Promise<WxBinding | null> {
  return rawKv.get<WxBinding>(wxBindKey(subject));
}

async function activeBinding(subject: string): Promise<WxBinding | null> {
  const binding = await readBinding(subject);
  return binding && binding.status === 'active' && isBonAccountId(binding.bonAccountId) ? binding : null;
}

async function legacyBinding(wxUin: string): Promise<WxBinding | null> {
  const legacy = legacyAppuin();
  if (!legacy) return null;
  const subject = bindingSubject(`mt:${legacy}:${wxUin}`);
  return subject ? activeBinding(subject) : null;
}

function scopeOf(binding: WxBinding) {
  const version = bindingAuthVersion(binding);
  return 'bl1_' + createHash('sha256').update(`${binding.bindingId}:${version}`).digest('hex').slice(0, 32);
}

function permissionsOf(binding: WxBinding) {
  const scope = bindingModules(binding);
  const permission = (id: string) => ({ read: scope.modules.includes(id), write: scope.writeModules.includes(id) });
  return { fit: permission('fit'), done: permission('done'), orche: permission('orche') };
}

function moduleInfo(scope: { modules: string[]; writeModules: string[] }) {
  return scope.modules.map(id => ({
    id, name: MODULE_NAMES[id] ?? id, read: true, write: scope.writeModules.includes(id),
  }));
}

function accountLabel(binding: Pick<WxBinding, 'accountLabel' | 'bonAccountId'>) {
  return typeof binding.accountLabel === 'string' && binding.accountLabel ? binding.accountLabel : '已连接账号';
}

async function externalStatus(accountId: string) {
  const connection = await runAccountRequest(() => {
    authorizeAccountScope(accountId);
    return accountKv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY);
  });
  return { ticktick: Boolean(connection) };
}

export async function bonlifeStatus(subject: string, wxUin: string): Promise<BonlifeResponse> {
  const binding = await activeBinding(subject);
  if (binding) {
    const scope = bindingModules(binding);
    return bonlifeOk({
      connected: true, scope: scopeOf(binding), account: accountLabel(binding),
      permissions: permissionsOf(binding), modules: moduleInfo(scope),
      authVersion: bindingAuthVersion(binding),
      ...(process.env.BONLIFE_PERSONAL_AGENT_INTENT === '1' ? { personalAgent: 'bonlife-intent-v1' } : {}),
      external: await externalStatus(binding.bonAccountId),
    });
  }
  const legacy = await legacyBinding(wxUin);
  return bonlifeOk({
    connected: false, canBind: true, canReuse: Boolean(legacy),
    ...(legacy ? { legacy: { account: accountLabel(legacy), modules: moduleInfo({ modules: ['fit'], writeModules: [] }) } } : {}),
  });
}

export async function bonlifeBindPreview(subject: string, wxUin: string, appuin: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  const keys = Object.keys(params).sort();
  const reuse = keys.length === 1 && keys[0] === 'reuse' && params.reuse === true;
  const codeOnly = keys.length === 1 && keys[0] === 'code';
  if (!reuse && !codeOnly) return bonlifeError('INVALID', 400);
  if (await activeBinding(subject)) return bonlifeError('CONFLICT', 409, '当前微信已绑定 BonLife 账号');
  const now = Date.now();
  let preview: Omit<SitePreview, 'previewId' | 'createdAt' | 'expiresAt' | 'status'>;
  if (codeOnly) {
    if (typeof params.code !== 'string' || !/^[a-f0-9]{32}$/.test(params.code)) return bonlifeError('INVALID', 400);
    const code = await readSiteBindCode(params.code, now);
    if (!code) return bonlifeError('INVALID', 400, '全站码无效或已过期，请在网页重新生成');
    preview = {
      subject, appuin, wxUin, bonAccountId: code.bonAccountId,
      accountLabel: typeof code.accountLabel === 'string' && code.accountLabel ? code.accountLabel : '已连接账号',
      modules: [...SITE_SCOPE.modules], writeModules: [...SITE_SCOPE.writeModules],
      mode: 'code', codeKey: siteBindCodeKey(params.code),
    };
  } else {
    const legacy = await legacyBinding(wxUin);
    if (!legacy) return bonlifeError('UNBOUND', 400, '请先在网页生成 BonLife 全站绑定码');
    preview = {
      subject, appuin, wxUin, bonAccountId: legacy.bonAccountId,
      accountLabel: accountLabel(legacy),
      modules: [...SITE_SCOPE.modules], writeModules: [...SITE_SCOPE.writeModules],
      mode: 'reuse', legacyBindingId: legacy.bindingId,
    };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const previewId = randomUUID();
    const record: SitePreview = {
      previewId, ...preview, status: 'pending', createdAt: iso(now),
      expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000,
    };
    const saved = await rawKv.set(bindPreviewKey(previewId), record, { nx: true, ex: BONLIFE_PREVIEW_TTL_SECONDS });
    if (saved) {
      return bonlifeOk({
        id: previewId, mode: preview.mode, account: preview.accountLabel,
        modules: moduleInfo({ modules: preview.modules, writeModules: preview.writeModules })
          .map(({ name, read, write }) => ({ name, read, write })),
        expiresAt: record.expiresAt,
      });
    }
  }
  throw new Error('绑定预览保存失败');
}

export async function bonlifeBindConfirm(subject: string, wxUin: string, appuin: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  const previewId = typeof params.id === 'string' ? params.id
    : typeof params.previewId === 'string' ? params.previewId : '';
  if (Object.keys(params).length !== 1 || !PREVIEW_ID.test(previewId)) return bonlifeError('INVALID', 400);
  const current = await activeBinding(subject);
  if (current) {
    if ((current as WxBinding & { sourcePreviewId?: string }).sourcePreviewId === previewId && current.bonAccountId) {
      return bonlifeOk({ connected: true, idempotent: true });
    }
    return bonlifeError('CONFLICT', 409, '当前微信已绑定其他 BonLife 账号');
  }
  const preview = await rawKv.get<SitePreview>(bindPreviewKey(previewId));
  if (!preview || preview.subject !== subject || preview.appuin !== appuin || preview.wxUin !== wxUin) {
    return bonlifeError('EXPIRED', 400, '确认已失效，请重新生成绑定码');
  }
  if (preview.status !== 'pending') return bonlifeError('EXPIRED', 400, '确认已失效，请重新生成绑定码');
  const now = Date.now();
  if (preview.expiresAt <= now) {
    await rawKv.del(bindPreviewKey(previewId));
    return bonlifeError('EXPIRED', 400, '确认已过期，请重新生成绑定码');
  }
  const binding: WxBinding & { sourcePreviewId: string } = {
    bindingId: randomUUID(), bonAccountId: preview.bonAccountId, status: 'active',
    boundAt: iso(now), revokedAt: null, tool: 'bonlife',
    modules: preview.modules, writeModules: preview.writeModules, authVersion: 1,
    accountLabel: preview.accountLabel, sourcePreviewId: previewId,
  };
  const legacy = legacyAppuin();
  const legacySubject = preview.mode === 'reuse' && legacy && canonicalWxUin(wxUin)
    ? `mt:${legacy}:${canonicalWxUin(wxUin)}` : '';
  const outcome = codeOf(await rawKv.eval(CONSUME_SITE_BIND, [
    preview.mode === 'code' ? preview.codeKey ?? '' : '',
    wxBindKey(subject), accountBindKey(preview.bonAccountId), legacySubject ? wxBindKey(legacySubject) : '',
  ], [
    String(now), preview.bonAccountId, JSON.stringify(binding), subject, binding.bindingId,
    preview.mode, preview.legacyBindingId ?? '',
  ]));
  if (outcome === 1) {
    await rawKv.del(bindPreviewKey(previewId));
    return bonlifeOk({ connected: true });
  }
  if (outcome === 2) {
    const active = await activeBinding(subject);
    if (active && (active as WxBinding & { sourcePreviewId?: string }).sourcePreviewId === previewId) {
      return bonlifeOk({ connected: true, idempotent: true });
    }
    return bonlifeError('CONFLICT', 409, '当前微信已绑定其他 BonLife 账号');
  }
  if (outcome === -1) return bonlifeError('EXPIRED', 400, '全站码已过期，请在网页重新生成');
  if (outcome === -3) return bonlifeError('CONFLICT', 409, '原 BonFit 绑定已变化，请重新生成全站码');
  return bonlifeError('INVALID', 400, '全站码无效或已使用，请在网页重新生成');
}

function requireModule(binding: WxBinding, module: string, write: boolean): BonlifeResponse | null {
  const scope = bindingModules(binding);
  if (!scope.modules.includes(module)) return bonlifeError('ACCESS', 403, '当前绑定未授权该模块');
  if (write && !scope.writeModules.includes(module)) return bonlifeError('ACCESS', 403, '当前绑定仅可查看该模块');
  return null;
}

function tickTickClient(connection: TickTickConnection): TickTickApi {
  const secret = (process.env.SYNC_SECRET || '').trim();
  const token = decryptTickTickToken(connection.encryptedToken, secret);
  return new TickTickOpenApiClient(token, (process.env.TICKTICK_API_BASE_URL || '').trim() || undefined);
}

function connectionFingerprint(connection: TickTickConnection) {
  return createHash('sha256').update(connection.encryptedToken.data).digest('hex');
}

async function readConnection(accountId: string): Promise<TickTickConnection | null> {
  return runAccountRequest(() => {
    authorizeAccountScope(accountId);
    return accountKv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY);
  });
}

interface PendingTask {
  id: string; projectId: string; projectName: string; title: string;
  scheduled: boolean; startDate: string | null; dueDate: string | null;
  priority: number | null; tags: string[]; status: number; date: string | null;
}

async function readPendingTasks(api: TickTickApi): Promise<{ records: PendingTask[]; complete: true }> {
  const [projects, filtered, inbox] = await Promise.all([
    api.listProjects(), api.filterTasks(undefined, [0]), api.getProjectData('inbox'),
  ]);
  const inboxIds = new Set(['inbox', ...inbox.tasks.map(task => task.projectId)]);
  const projectIds = [...new Set([...projects.map(project => project.id), ...filtered.map(task => task.projectId)])]
    .filter(projectId => !inboxIds.has(projectId));
  const projectData = await Promise.all(projectIds.map(projectId => api.getProjectData(projectId)));
  const names = new Map<string, string>();
  for (const project of [...projects, ...(inbox.project ? [inbox.project] : []),
    ...projectData.map(data => data.project).filter((project): project is NonNullable<typeof project> => Boolean(project))]) {
    if (typeof project.name === 'string') names.set(project.id, project.name);
  }
  const grouped = new Map<string, TickTickTask[]>();
  for (const task of [...inbox.tasks, ...projectData.flatMap(data => data.tasks), ...filtered]) {
    if (!task || typeof task.id !== 'string' || !task.id || typeof task.projectId !== 'string' || !task.projectId
      || typeof task.title !== 'string') throw new Error('待办来源字段不完整');
    const list = grouped.get(task.id);
    if (list) list.push(task); else grouped.set(task.id, [task]);
  }
  const merged: TickTickTask[] = [];
  for (const [id, list] of grouped) {
    const projectIdsSeen = new Set(list.map(task => task.projectId));
    const pendingSeen = new Set(list.map(task => isPendingTickTickTask(task)));
    if (projectIdsSeen.size > 1 || pendingSeen.size > 1) {
      const candidates = [...new Set(list.map(task => task.projectId))];
      let resolved: TickTickTask | null = null;
      for (const projectId of candidates) {
        const current = await api.getTask(projectId, id);
        if (current && current.id === id && current.projectId === projectId) { resolved = current; break; }
      }
      if (!resolved) throw new Error('待办跨来源冲突未确认');
      merged.push(resolved);
    } else {
      merged.push(list.reduce((current, next) => ({ ...next, ...current })));
    }
  }
  const records = merged.filter(isPendingTickTickTask).map(task => ({
    id: task.id, projectId: task.projectId, projectName: names.get(task.projectId) ?? '',
    title: task.title, scheduled: Boolean(task.startDate || task.dueDate),
    startDate: task.startDate ?? null, dueDate: task.dueDate ?? null,
    priority: typeof task.priority === 'number' ? task.priority : null,
    tags: Array.isArray(task.tags) ? task.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    status: typeof task.status === 'number' ? task.status : 0,
    date: taskLocalDate(task),
  })).sort((left, right) => {
    const leftDate = left.dueDate || left.startDate || '';
    const rightDate = right.dueDate || right.startDate || '';
    return leftDate === rightDate ? left.id.localeCompare(right.id) : leftDate.localeCompare(rightDate);
  });
  return { records, complete: true };
}

function taskLocalDate(task: TickTickTask): string | null {
  const value = task.dueDate || task.startDate;
  return value ? calendarDateInTimeZone(value, task.timeZone || 'Asia/Shanghai') : null;
}

interface OrcheContext {
  today: string;
  now: Date;
  connection: TickTickConnection | null;
  connectionId: string;
  api: TickTickApi | null;
  tasks: TickTickTask[];
  state: DailyPlanState;
  settings: { budgetMinutes?: number | null; availabilityProfile?: string } | null;
  calendarState: unknown;
  availability?: OutlookAvailability;
  outlookConnected: boolean;
  outlookRequestedAt: number | null;
}

async function loadOrcheContext(accountId: string, now = new Date()): Promise<OrcheContext> {
  const today = localDay(now.getTime());
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const [connection, saved, settings, bonCalInput, outlookSaved] = await Promise.all([
      accountKv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY),
      accountKv.get<DailyPlanState>(DAILY_PLAN_KEY),
      accountKv.get<{ budgetMinutes?: number | null; availabilityProfile?: string }>(DAILY_PLAN_SETTINGS_KEY),
      readBonCalInputs(),
      accountKv.get<{ requestedAt?: number; snapshots?: Array<{ startDate: string; endDate: string; availability?: OutlookAvailability }> }>(OUTLOOK_SNAPSHOTS_KEY),
    ]);
    let connectionId = '';
    let api: TickTickApi | null = null;
    let tasks: TickTickTask[] = [];
    if (connection) {
      const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
      connectionId = createHash('sha256').update(token).digest('hex');
      api = new TickTickOpenApiClient(token, (process.env.TICKTICK_API_BASE_URL || '').trim() || undefined);
      tasks = await readAllTickTickTasks(api, [0, 2]);
    }
    const state: DailyPlanState = saved && saved.connectionId === connectionId
      ? structuredClone(saved) : { connectionId, history: [], deadlines: {} };
    const snapshot = outlookSaved?.snapshots?.find(item => item.startDate <= today && today < item.endDate);
    return {
      today, now, connection, connectionId, api, tasks, state, settings,
      calendarState: resolveCalendarState(bonCalInput.rawConfig, bonCalInput.calendar),
      availability: snapshot?.availability,
      outlookConnected: Boolean(snapshot?.availability),
      outlookRequestedAt: typeof outlookSaved?.requestedAt === 'number' ? outlookSaved.requestedAt : null,
    };
  });
}

function reserveWindow(today: string, minutes: number, start?: string, end?: string, title = '运动') {
  const base = Date.parse(`${today}T20:00:00+08:00`);
  const from = start && Number.isFinite(Date.parse(start)) ? Date.parse(start) : base;
  const to = end && Number.isFinite(Date.parse(end)) ? Date.parse(end) : from + minutes * 60_000;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('预留时间无效');
  return { minutes, title, start: new Date(from).toISOString(), end: new Date(to).toISOString(), date: today };
}

function computeOrchePlan(ctx: OrcheContext, reserve?: { minutes: number; title: string; start: string; end: string; date: string }) {
  const baseAvailability: OutlookAvailability = ctx.availability ?? {
    startDate: ctx.today, endDate: addDays(ctx.today, 1), events: [],
  };
  const availability: OutlookAvailability = reserve ? {
    ...baseAvailability,
    endDate: baseAvailability.endDate > ctx.today ? baseAvailability.endDate : addDays(ctx.today, 1),
    events: [...baseAvailability.events, { title: reserve.title, start: reserve.start, end: reserve.end }],
  } : baseAvailability;
  const state = structuredClone(ctx.state);
  const result = planTickTickDay({
    tasks: ctx.tasks, calendarState: ctx.calendarState, today: ctx.today, state,
    budgetMinutes: ctx.settings?.budgetMinutes ?? null, availability,
    availabilityProfile: availabilityProfile(ctx.settings?.availabilityProfile),
    timezone: 'Asia/Shanghai', now: ctx.now,
  });
  const changes: OrcheChange[] = [];
  for (const task of ctx.tasks) {
    if (!isPendingTickTickTask(task)) continue;
    const from = routineTaskDate(task);
    const to = result.dates.get(task.id) ?? from;
    if (from !== to) changes.push({ id: task.id, projectId: task.projectId, title: task.title, from, to, minutes: estimateTaskMinutes(task) });
  }
  changes.sort((a, b) => a.id.localeCompare(b.id));
  const unfitted = [...result.overBudget].map(id => {
    const task = ctx.tasks.find(item => item.id === id)!;
    return { id: task.id, projectId: task.projectId, title: task.title, minutes: estimateTaskMinutes(task) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  return { result, state, availability, changes, unfitted };
}

function orcheSnapshot(ctx: OrcheContext) {
  const tasks = ctx.tasks.map(task => [
    task.id, task.projectId, task.title, task.status ?? 0, task.startDate ?? null, task.dueDate ?? null,
    task.isAllDay ?? null, task.timeZone ?? null, task.repeatFlag ?? null, task.priority ?? null, task.tags ?? [],
  ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const events = (ctx.availability?.events ?? []).map(event => [event.title, event.start, event.end]).sort();
  return createHash('sha256').update(JSON.stringify({
    today: ctx.today, connectionId: ctx.connectionId, tasks, events,
  })).digest('hex');
}

function orcheTodayView(ctx: OrcheContext) {
  const plan = computeOrchePlan(ctx);
  const pending = ctx.tasks.filter(isPendingTickTickTask);
  const schedule = pending.filter(task => routineTaskDate(task) === ctx.today).map(task => ({
    id: task.id, projectId: task.projectId, title: task.title,
    minutes: estimateTaskMinutes(task), startDate: task.startDate ?? null, dueDate: task.dueDate ?? null,
    isAllDay: task.isAllDay ?? null, priority: task.priority ?? 0,
    source: task.isAllDay === false ? 'timed' : 'ticktick',
  })).sort((a, b) => (a.startDate ?? '~').localeCompare(b.startDate ?? '~') || a.id.localeCompare(b.id));
  const unscheduled = pending.filter(task => routineTaskDate(task) === null).map(task => ({
    id: task.id, projectId: task.projectId, title: task.title, minutes: estimateTaskMinutes(task),
  })).sort((a, b) => a.id.localeCompare(b.id));
  const completedToday = ctx.tasks.filter(task => task.status === 2 && task.completedTime
    && calendarDateInTimeZone(task.completedTime, task.timeZone || 'Asia/Shanghai') === ctx.today)
    .map(task => ({ id: task.id, projectId: task.projectId, title: task.title, minutes: estimateTaskMinutes(task), completedTime: task.completedTime! }));
  const events = (ctx.availability?.events ?? []).filter(event => {
    const start = calendarDateInTimeZone(event.start, 'Asia/Shanghai');
    return start === ctx.today;
  }).map(event => ({ title: event.title, start: event.start, end: event.end }));
  const breakdown = plan.state.briefing?.breakdown;
  const summary = plan.result.summary;
  return {
    date: ctx.today, timezone: 'Asia/Shanghai', updatedAt: iso(ctx.now.getTime()),
    planGeneratedAt: ctx.state.briefing?.date === ctx.today ? ctx.state.briefing.generatedAt : null,
    schedule, events, unscheduled, completedToday,
    timeAllocation: {
      availableMinutes: summary.availableMinutes,
      plannedMinutes: summary.plannedMinutes,
      todayCount: summary.todayCount,
      deferredCount: summary.deferredCount,
      importantCount: summary.importantCount,
      remainingWindows: breakdown?.remainingWindows ?? [],
      calendarEvents: breakdown?.calendarEvents ?? [],
      windowMinutes: breakdown?.windowMinutes ?? null,
      occupiedMinutes: breakdown?.occupiedMinutes ?? null,
      freeMinutes: breakdown?.freeMinutes ?? null,
      unallocatedMinutes: breakdown?.unallocatedMinutes ?? null,
      dailyLimitMinutes: breakdown?.dailyLimitMinutes ?? null,
      completedTodayMinutes: breakdown?.completedTodayMinutes ?? null,
    },
    external: {
      ticktick: true, outlook: ctx.outlookConnected,
      outlookUpdatedAt: ctx.outlookRequestedAt ? iso(ctx.outlookRequestedAt) : null,
    },
  };
}

export async function bonlifeQuery(subject: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const module = typeof params.module === 'string' ? params.module : '';
  const resource = typeof params.resource === 'string' ? params.resource : '';
  const allowed = new Set(['module', 'resource', 'start', 'end', 'start_date', 'end_date', 'month', 'timezone', 'cursor']);
  if (Object.keys(params).some(key => !allowed.has(key))) return bonlifeError('INVALID', 400);
  const denied = requireModule(binding, module, false);
  if (denied) return denied;
  const scope = scopeOf(binding);
  if (module === 'fit' && resource === 'calendar') {
    let start = typeof params.start === 'string' ? params.start
      : typeof params.start_date === 'string' ? params.start_date : '';
    let end = typeof params.end === 'string' ? params.end
      : typeof params.end_date === 'string' ? params.end_date : '';
    if (typeof params.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.month)) {
      const [year, monthNumber] = params.month.split('-').map(Number);
      const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      start = `${params.month}-01`; end = `${params.month}-${String(last).padStart(2, '0')}`;
    }
    if (!start || !end || start.slice(0, 7) !== end.slice(0, 7)) return bonlifeError('INVALID', 400);
    const result = await queryBonfit(subject, { startDate: start, endDate: end }, true);
    if (result.status !== 200) {
      const error = (result.body as { error?: string }).error ?? '';
      return bonlifeError(error.includes('绑定') ? 'UNBOUND' : 'INVALID', result.status, error || undefined);
    }
    const body = result.body as { days?: Array<{ date: string; completed?: boolean; effort?: string; projects?: Array<{ name: string }> }>; bound?: boolean };
    if (body.bound === false) return bonlifeError('UNBOUND', 403);
    const records = (body.days ?? []).map(day => {
      const names = (day.projects ?? []).map(project => project.name).filter(Boolean);
      const rest = day.effort === 'rest' || (day.completed === true && names.length === 0);
      return { date: day.date, projects: names, completed: day.completed === true, rest };
    });
    return bonlifeOk({ scope, completeness: 'complete', records, updatedAt: iso() });
  }
  if (module === 'done' && resource === 'pending') {
    const connection = await readConnection(binding.bonAccountId);
    if (!connection) return bonlifeOk({ scope, completeness: 'unconnected', records: [], updatedAt: iso() });
    try {
      const source = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return readPendingTasks(tickTickClient(connection));
      });
      const records = source.records.map(task => ({ id: task.id, title: task.title, date: task.date }));
      return bonlifeOk({ scope, completeness: 'complete', records, updatedAt: iso() });
    } catch {
      return bonlifeError('SOURCE_INCOMPLETE', 503, '待办没查全，请稍后重试');
    }
  }
  if (module === 'orche' && resource === 'today') {
    const ctx = await loadOrcheContext(binding.bonAccountId);
    if (!ctx.connection) return bonlifeOk({ scope, completeness: 'unconnected', records: [], updatedAt: iso() });
    const view = orcheTodayView(ctx);
    return bonlifeOk({ scope, completeness: 'complete', ...view });
  }
  return bonlifeError('INVALID', 400);
}

function validTaskChange(value: unknown): { title: string; date: string | null } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const change = value as Record<string, unknown>;
  if (Object.keys(change).some(key => key !== 'title' && key !== 'date')) return null;
  if (typeof change.title !== 'string' || !change.title.trim() || change.title.length > 100) return null;
  const date = change.date === null || change.date === undefined ? null : change.date;
  if (date !== null && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) return null;
  return { title: change.title.trim(), date };
}

function validReserveChange(value: unknown, today: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const change = value as Record<string, unknown>;
  const allowed = new Set(['reserveMinutes', 'title', 'start', 'end', 'date']);
  if (Object.keys(change).some(key => !allowed.has(key))) return null;
  const minutes = Number(change.reserveMinutes);
  if (!Number.isInteger(minutes) || minutes < 10 || minutes > 240) return null;
  const title = change.title === undefined ? '运动' : change.title;
  if (typeof title !== 'string' || !title.trim() || title.length > 30) return null;
  if (change.date !== undefined && (typeof change.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(change.date))) return null;
  const date = typeof change.date === 'string' ? change.date : today;
  if (change.start !== undefined && (typeof change.start !== 'string' || !Number.isFinite(Date.parse(change.start)))) return null;
  if (change.end !== undefined && (typeof change.end !== 'string' || !Number.isFinite(Date.parse(change.end)))) return null;
  try {
    return reserveWindow(date, minutes, change.start as string | undefined, change.end as string | undefined, title.trim());
  } catch { return null; }
}

async function resolveProject(api: TickTickApi, projectId: string): Promise<{ id: string; name: string } | null> {
  const [projects, inbox] = await Promise.all([api.listProjects(), api.getProjectData('inbox')]);
  const inboxId = inbox.project?.id || 'inbox';
  if (projectId === 'inbox' || projectId === inboxId) return { id: inboxId, name: inbox.project?.name || '收件箱' };
  const project = projects.find(item => item.id === projectId);
  return project ? { id: project.id, name: project.name } : null;
}

async function listProjects(api: TickTickApi): Promise<Array<{ id: string; label: string }>> {
  const [projects, inbox] = await Promise.all([api.listProjects(), api.getProjectData('inbox')]);
  const rows = projects.filter(item => typeof item.id === 'string' && typeof item.name === 'string')
    .map(item => ({ id: item.id, label: item.name }));
  const inboxId = inbox.project?.id || 'inbox';
  if (inbox.project?.name && !rows.some(row => row.id === inboxId)) rows.push({ id: inboxId, label: inbox.project.name });
  return rows;
}

export async function bonlifePreviewAction(subject: string, wxUin: string, appuin: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const allowed = new Set(['module', 'action', 'target', 'change']);
  if (Object.keys(params).some(key => !allowed.has(key))) return bonlifeError('INVALID', 400);
  const scope = scopeOf(binding);
  const now = Date.now();
  if (params.module === 'done' && params.action === 'add') {
    const denied = requireModule(binding, 'done', true);
    if (denied) return denied;
    const change = validTaskChange(params.change);
    if (!change) return bonlifeError('INVALID', 400);
    const connection = await readConnection(binding.bonAccountId);
    if (!connection) return bonlifeError('NOT_CONNECTED', 409, '请先连接 TickTick');
    let projects: Array<{ id: string; label: string }> = [];
    try {
      projects = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return listProjects(tickTickClient(connection));
      });
    } catch {
      return bonlifeError('SOURCE_INCOMPLETE', 503, '待办来源没查全，请稍后重试');
    }
    if (typeof params.target !== 'string' || !params.target) {
      if (!projects.length) return bonlifeError('INVALID', 400, '没有可用清单');
      return bonlifeOk({ scope, choices: projects });
    }
    const project = projects.find(item => item.id === params.target);
    if (!project) return bonlifeError('INVALID', 400, '目标清单不存在');
    const external = {
      service: 'TickTick', operation: 'create-task', projectId: project.id, projectName: project.label,
      affects: ['TickTick', 'BonLog', 'DoneList'],
    };
    const impact = `新增到「${project.label}」${change.date ? `，日期 ${change.date}` : '，不设日期'}；会同步到 TickTick 和 BonLog。`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const previewId = randomUUID();
      const record: ActionPreview = {
        previewId, kind: 'action', subject, appuin, wxUin, bonAccountId: binding.bonAccountId,
        bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding),
        module: 'done', action: 'add', target: { projectId: project.id, projectName: project.label },
        changes: { title: change.title, date: change.date }, before: null,
        after: { title: change.title, projectId: project.id, projectName: project.label, date: change.date },
        external, connectionId: connectionFingerprint(connection),
        status: 'pending', createdAt: iso(now), updatedAt: iso(now),
        expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: BONLIFE_PREVIEW_TTL_SECONDS });
      if (saved) {
        return bonlifeOk({
          scope, id: previewId, operation: 'add', account: accountLabel(binding),
          target: project.label, date: change.date, before: null, after: change.title,
          impact, expiresAt: record.expiresAt,
        });
      }
    }
    throw new Error('待办预览保存失败');
  }
  if (params.module === 'orche' && params.action === 'replan') {
    const denied = requireModule(binding, 'orche', true);
    if (denied) return denied;
    const today = localDay(now);
    const reserve = validReserveChange(params.change, today);
    if (!reserve) return bonlifeError('INVALID', 400);
    const ctx = await loadOrcheContext(binding.bonAccountId, new Date(now));
    if (!ctx.connection) return bonlifeError('NOT_CONNECTED', 409, '请先连接 TickTick');
    const base = computeOrchePlan(ctx);
    const trial = computeOrchePlan(ctx, reserve);
    const before = {
      date: today, todayCount: base.result.summary.todayCount, plannedMinutes: base.result.summary.plannedMinutes,
      availableMinutes: base.result.summary.availableMinutes,
      scheduled: ctx.tasks.filter(task => isPendingTickTickTask(task) && routineTaskDate(task) === today)
        .map(task => ({ id: task.id, projectId: task.projectId, title: task.title, minutes: estimateTaskMinutes(task), date: today })),
    };
    const after = {
      date: today, todayCount: trial.result.summary.todayCount, plannedMinutes: trial.result.summary.plannedMinutes,
      availableMinutes: trial.result.summary.availableMinutes,
      scheduled: ctx.tasks.filter(task => isPendingTickTickTask(task)
        && (trial.result.dates.get(task.id) ?? routineTaskDate(task)) === today)
        .map(task => ({ id: task.id, projectId: task.projectId, title: task.title, minutes: estimateTaskMinutes(task), date: today })),
    };
    const impact = `调整 ${trial.changes.length} 项待办日期；写入 TickTick${trial.unfitted.length ? `；${trial.unfitted.length} 项排不下` : ''}。`;
    const snapshot = orcheSnapshot(ctx);
    const external = { service: 'TickTick', operation: 'replan-dates', affects: ['TickTick', 'Orche'], reserve, impact };
    for (let attempt = 0; attempt < 2; attempt++) {
      const previewId = randomUUID();
      const record: ActionPreview = {
        previewId, kind: 'orche', subject, appuin, wxUin, bonAccountId: binding.bonAccountId,
        bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding),
        module: 'orche', action: 'replan', target: { projectId: '', projectName: '今日安排' },
        changes: { reserve }, before, after, external, connectionId: connectionFingerprint(ctx.connection),
        status: 'pending', createdAt: iso(now), updatedAt: iso(now),
        expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000,
        reserve, trialChanges: trial.changes, unfitted: trial.unfitted, snapshot,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: BONLIFE_PREVIEW_TTL_SECONDS });
      if (saved) {
        return bonlifeOk({
          scope, id: previewId, operation: 'replan', account: accountLabel(binding),
          target: '今日安排', date: today, before, after, changes: trial.changes, unfitted: trial.unfitted,
          impact, expiresAt: record.expiresAt,
        });
      }
    }
    throw new Error('重排预览保存失败');
  }
  return bonlifeError('INVALID', 400);
}

function stateOf(status: ActionPreview['status']): string {
  switch (status) {
    case 'done': return 'completed';
    case 'cancelled': return 'cancelled';
    case 'expired': return 'expired';
    case 'committing':
    case 'uncertain': return 'pending';
    case 'partial': return 'partial';
    case 'failed': return 'conflict';
    default: return 'pending';
  }
}

async function finishPreview(preview: ActionPreview, status: ActionPreview['status'], result: Record<string, unknown>) {
  await rawKv.eval(UPDATE_BONLIFE_PREVIEW, [bonlifePreviewKey(preview.previewId), wxBindKey(preview.subject)], [
    'finish', String(Date.now()), iso(), preview.bindingId, String(preview.authVersion), status, JSON.stringify(result),
  ]);
}

function previewOutcome(preview: ActionPreview, scope: string): BonlifeResponse {
  const state = stateOf(preview.status);
  const base = {
    scope, state,
    ...(preview.kind === 'orche' ? {
      changes: preview.trialChanges ?? [], unfitted: preview.unfitted ?? [],
      before: preview.before, after: preview.after, impact: preview.external?.impact,
    } : {
      module: preview.module, action: preview.action, target: preview.target,
      before: preview.before, after: preview.after,
    }),
    ...(preview.result ? { result: preview.result } : {}),
  };
  return bonlifeOk(base);
}

export async function bonlifeCommit(subject: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  if (Object.keys(params).length !== 1 || typeof params.id !== 'string' || !PREVIEW_ID.test(params.id)) {
    return bonlifeError('INVALID', 400);
  }
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const scope = scopeOf(binding);
  const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(params.id));
  if (!preview || preview.subject !== subject) return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
  if (preview.status !== 'pending') return previewOutcome(preview, scope);
  const now = Date.now();
  const claim = await rawKv.eval(UPDATE_BONLIFE_PREVIEW, [bonlifePreviewKey(preview.previewId), wxBindKey(subject)], [
    'claim', String(now), iso(now), preview.bindingId, String(preview.authVersion),
  ]);
  const code = codeOf(claim);
  if (code !== 1) {
    const latest = await rawKv.get<ActionPreview>(bonlifePreviewKey(preview.previewId));
    if (!latest) return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
    if (code === 3 || latest.status === 'expired') return bonlifeOk({ scope, state: 'expired' });
    if (code === 4) return bonlifeError('ACCESS', 403, '授权已变化，请重新绑定或刷新');
    return previewOutcome(latest, scope);
  }
  if (preview.kind === 'orche') return commitOrche(preview, scope, binding);
  return commitTodoAdd(preview, scope, binding);
}

async function commitTodoAdd(preview: ActionPreview, scope: string, binding: WxBinding): Promise<BonlifeResponse> {
  const connection = await readConnection(preview.bonAccountId);
  if (!connection || connectionFingerprint(connection) !== preview.connectionId) {
    await finishPreview(preview, 'failed', { code: 'CONNECTION_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'CONNECTION_CHANGED' } });
  }
  let api: TickTickApi;
  let project: { id: string; name: string } | null;
  try {
    api = tickTickClient(connection);
    project = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return resolveProject(api, preview.target.projectId);
    });
  } catch {
    await finishPreview(preview, 'failed', { code: 'SOURCE_INCOMPLETE' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'SOURCE_INCOMPLETE' } });
  }
  if (!project || project.id !== preview.target.projectId || project.name !== preview.target.projectName) {
    await finishPreview(preview, 'failed', { code: 'TARGET_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'TARGET_CHANGED' } });
  }
  const title = String(preview.changes.title ?? '').trim();
  const date = typeof preview.changes.date === 'string' ? preview.changes.date : null;
  let created: TickTickTask;
  try {
    const payload: Record<string, unknown> = {
      projectId: project.id, title,
      ...(date ? { startDate: `${date}T00:00:00.000+0800`, dueDate: `${date}T00:00:00.000+0800`, timeZone: 'Asia/Shanghai', isAllDay: true } : {}),
    };
    created = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return api.createTask(payload);
    });
  } catch {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY' });
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY' } });
  }
  if (!created || typeof created.id !== 'string' || !created.id) {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY' });
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY' } });
  }
  let readback: TickTickTask | null = null;
  try {
    readback = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return api.getTask(project!.id, created.id);
    });
  } catch { readback = null; }
  if (!readback || readback.id !== created.id || readback.projectId !== project.id || readback.title !== title) {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY', taskId: created.id, projectId: project.id });
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY', taskId: created.id, projectId: project.id } });
  }
  const result = {
    taskId: readback.id, projectId: readback.projectId, projectName: project.name,
    title: readback.title, date, status: typeof readback.status === 'number' ? readback.status : 0,
  };
  await finishPreview(preview, 'done', result);
  return bonlifeOk({ scope, state: 'completed', result });
}

async function commitOrche(preview: ActionPreview, scope: string, binding: WxBinding): Promise<BonlifeResponse> {
  if (!preview.reserve || !preview.snapshot) {
    await finishPreview(preview, 'failed', { code: 'INVALID_PREVIEW' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'INVALID_PREVIEW' } });
  }
  const ctx = await loadOrcheContext(binding.bonAccountId);
  if (!ctx.connection || !ctx.api) {
    await finishPreview(preview, 'failed', { code: 'CONNECTION_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'CONNECTION_CHANGED' } });
  }
  if (orcheSnapshot(ctx) !== preview.snapshot) {
    await finishPreview(preview, 'failed', { code: 'CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'CHANGED' } });
  }
  const trial = computeOrchePlan(ctx, preview.reserve);
  const expected = preview.trialChanges ?? [];
  if (JSON.stringify(trial.changes) !== JSON.stringify(expected)) {
    await finishPreview(preview, 'failed', { code: 'CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'CHANGED' } });
  }
  const applied: OrcheChange[] = [];
  try {
    for (const change of trial.changes) {
      const task = ctx.tasks.find(item => item.id === change.id);
      if (!task || task.projectId !== change.projectId || routineTaskDate(task) !== change.from) {
        await finishPreview(preview, 'partial', { applied, code: 'TASK_CHANGED' });
        return bonlifeOk({ scope, state: 'partial', result: { applied, code: 'TASK_CHANGED' } });
      }
      await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return ctx.api!.updateTask(task.id, routineTaskPayload(task, change.to));
      });
      const readback = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return ctx.api!.getTask(task.projectId, task.id);
      });
      if (!readback || readback.id !== task.id || readback.projectId !== task.projectId
        || routineTaskDate(readback) !== change.to) {
        await finishPreview(preview, 'uncertain', { applied, code: 'PENDING_VERIFY', taskId: task.id });
        return bonlifeOk({ scope, state: 'pending', result: { applied, code: 'PENDING_VERIFY', taskId: task.id } });
      }
      applied.push(change);
    }
  } catch {
    await finishPreview(preview, applied.length ? 'partial' : 'uncertain', { applied, code: 'PENDING_VERIFY' });
    return bonlifeOk({ scope, state: applied.length ? 'partial' : 'pending', result: { applied, code: 'PENDING_VERIFY' } });
  }
  await runAccountRequest(async () => {
    authorizeAccountScope(binding.bonAccountId);
    await accountKv.set(DAILY_PLAN_KEY, trial.state);
  });
  const result = { applied, unfitted: trial.unfitted, updatedAt: iso() };
  await finishPreview(preview, 'done', result);
  return bonlifeOk({ scope, state: 'completed', changes: trial.changes, unfitted: trial.unfitted, result });
}

export async function bonlifeCancel(subject: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  if (Object.keys(params).length !== 1 || typeof params.id !== 'string' || !PREVIEW_ID.test(params.id)) {
    return bonlifeError('INVALID', 400);
  }
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const scope = scopeOf(binding);
  const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(params.id));
  if (!preview || preview.subject !== subject) return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
  if (preview.status === 'pending') {
    await rawKv.eval(UPDATE_BONLIFE_PREVIEW, [bonlifePreviewKey(preview.previewId), wxBindKey(subject)], [
      'cancel', String(Date.now()), iso(), preview.bindingId, String(preview.authVersion), '', '',
    ]);
  }
  const latest = await rawKv.get<ActionPreview>(bonlifePreviewKey(preview.previewId));
  return latest ? previewOutcome(latest, scope) : bonlifeError('EXPIRED', 404, '预览不存在或已失效');
}

export async function bonlifeResult(subject: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  if (Object.keys(params).length !== 1 || typeof params.id !== 'string' || !PREVIEW_ID.test(params.id)) {
    return bonlifeError('INVALID', 400);
  }
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const scope = scopeOf(binding);
  const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(params.id));
  if (!preview || preview.subject !== subject) return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
  return previewOutcome(preview, scope);
}
