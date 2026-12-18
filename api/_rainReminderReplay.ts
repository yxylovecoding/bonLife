import type { SchedulingRun, SchedulingRuleConfig } from '../src/utils/schedulingRules.js';
import { createHash } from 'node:crypto';
import { readBonCalInputs } from './_bonCal/repository.js';
import { kv } from './_accountKv.js';
import { runAccountRequest, authorizeAccountScope } from './_accountScope.js';
import { acquireTickTickLock, releaseTickTickLock } from './_ticktickLock.js';
import { sleepWindow } from './_ticktickSleepTags.js';
import { TickTickOpenApiClient, decryptTickTickToken, readAllTickTickTasks, type TickTickConnection, type TickTickTask } from './_ticktickTrips.js';
import { DAILY_PLAN_KEY, refreshDailyHistory, type DailyPlanState } from './_ticktickDailyPlan.js';
import { readAbandonedTaskRecords, abandonedTodayTaskIds } from './_ticktickAbandoned.js';
import { PLAN_RUN_KEY, RULE_RUN_KEY, readSchedulingRules, executeRuleGraph, schedulingRuleFailureReason, waitsForDate } from './_schedulingRules.js';
import { RuleTaskDraft, ruleTaskFailureReason } from './_ruleTaskDraft.js';
import { planRainReminder, readRainReminderForecast, isRainReminderOnDay, rainReminderKey } from './_ticktickRainReminder.js';

interface ReplayRequest { date: string; projectId: string; requestId: string; mode: 'inspect' | 'run'; accountId: 'legacy' }
export function parseRainReplay(raw: string, now = new Date()): ReplayRequest {
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['date', 'projectId', 'requestId', 'mode', 'accountId'].includes(key))
    || value.date !== sleepWindow(now).day || value.accountId !== 'legacy'
    || !['inspect', 'run'].includes(value.mode) || typeof value.projectId !== 'string' || !/^(?:[a-f0-9]{24}|inbox\d{1,20})$/.test(value.projectId)
    || typeof value.requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(value.requestId)) {
    throw new Error('补跑参数无效或日期已过期');
  }
  return value;
}
const taskEvidence = ({ id, projectId, title, status, startDate, dueDate, timeZone, isAllDay, tags, reminders }: TickTickTask) =>
  ({ id, projectId, title, status, startDate, dueDate, timeZone, isAllDay, tags, reminders });

// No public HTTP route. Only an explicitly configured operator request runs at
// startup, in the same owner scope and lock as the existing cloud scheduler.
export async function runRainReminderReplay(raw: string | undefined, report: (value: unknown) => void) {
  if (!raw?.trim()) return;
  let request: ReplayRequest;
  try { request = parseRainReplay(raw); }
  catch { report({ phase: 'rejected', reason: '补跑参数无效或日期已过期' }); return; }
  return runAccountRequest(async () => {
    authorizeAccountScope(request.accountId);
    const context = { requestId: request.requestId, mode: request.mode, date: request.date };
    const emit = (value: Record<string, unknown>) => report({ ...context, ...value });
    const lock = await acquireTickTickLock();
    if (!lock) { emit({ phase: 'busy', reason: 'Orche 正在执行，未补跑' }); return; }
    const key = `ticktick:rain-replay:v1:${request.requestId}:${request.mode}`;
    let started = false;
    try {
      if (await kv.get(key)) { emit({ phase: 'already-attempted', reason: '该请求已执行或结果未确认，不自动重试' }); return; }
      const connection = await kv.get<TickTickConnection>('ticktick:connection:v1');
      if (!connection || connection.projectId !== request.projectId) {
        emit({ phase: 'rejected', reason: 'TickTick 目标清单未确认', configuredProjectId: connection?.projectId }); return;
      }
      // Persist before any external writes. An interrupted attempt needs an
      // operator to inspect provider state; a restart never blindly retries it.
      if (!await kv.set(key, { ...context, phase: 'started', at: new Date().toISOString() }, { nx: true })) return;
      started = true;
      const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
      const connectionId = createHash('sha256').update(token).digest('hex');
      const api = new TickTickOpenApiClient(token, (process.env.TICKTICK_API_BASE_URL || '').trim() || undefined);
      const [tasks, calendar, saved, config] = await Promise.all([readAllTickTickTasks(api, [0, 2]), readBonCalInputs().then(value => value.calendar),
        kv.get<DailyPlanState>(DAILY_PLAN_KEY), readSchedulingRules()]);
      const now = new Date();
      const history: DailyPlanState = saved?.connectionId === connectionId ? structuredClone(saved) : { connectionId, history: [], deadlines: {} };
      const abandoned = await readAbandonedTaskRecords(api, [...tasks.map(task => task.projectId), request.projectId]);
      const protectedIds = abandonedTodayTaskIds(tasks, abandoned, request.date, now);
      const abandonedTasks = abandoned.filter(task => Date.parse(task.completedTime!) <= now.getTime());
      await refreshDailyHistory(api, tasks, history, now, [request.projectId]);
      const sameDay = (task: TickTickTask) => isRainReminderOnDay(task, request.date);
      const existing = [...tasks, ...history.history, ...abandonedTasks].filter(sameDay);
      let forecast: Awaited<ReturnType<typeof readRainReminderForecast>> | undefined, forecastError: string | undefined;
      try { forecast = await readRainReminderForecast(request.date, calendar ?? {}, value => emit({ phase: 'source', ...value })); }
      catch (error) { forecastError = schedulingRuleFailureReason(error); }
      emit({ phase: 'preflight', checkedDay: await kv.get(rainReminderKey(connectionId)),
        city: forecast?.city.name, latitude: forecast?.city.latitude, longitude: forecast?.city.longitude,
        forecast: forecast ? { code: forecast.weather.code, precipitation: forecast.weather.precipitation, fetchedAt: forecast.fetchedAt, rainy: forecast.rainy } : { error: forecastError },
        tasks: [...new Map(existing.map(task => [`${task.projectId}:${task.id}`, taskEvidence(task)])).values()] });
      if (request.mode === 'inspect') {
        await kv.set(key, { ...context, phase: 'inspected', at: new Date().toISOString() });
        emit({ phase: 'inspected' }); return;
      }
      // Never invent a past clock or change cron's normal morning gate.
      if (sleepWindow(new Date()).day !== request.date) throw new Error('补跑日期必须是北京时间今天');
      const { draft, rule } = await executeRainOnly({ api, config, connectionId, projectId: request.projectId, date: request.date,
        tasks, completedTasks: history.history, protectedIds, abandonedTasks, calendar });
      const result = { ...context, phase: 'finished', rule, checkedDay: await kv.get(rainReminderKey(connectionId)),
        tasks: rule.status === 'success' ? draft.committedValues().filter(sameDay).map(taskEvidence) : [], at: new Date().toISOString() };
      await kv.set(key, result); emit(result);
    } catch (error) {
      const result = { ...context, phase: 'failed', reason: schedulingRuleFailureReason(error), at: new Date().toISOString() };
      if (started) await kv.set(key, result);
      emit(result);
    } finally { await releaseTickTickLock(lock); }
  });
}

async function executeRainOnly({ api, config, connectionId, projectId, date, tasks, completedTasks, protectedIds,
  abandonedTasks, calendar, automatic, retryForecast }: {
  api: TickTickOpenApiClient; config: SchedulingRuleConfig; connectionId: string; projectId: string; date: string;
  tasks: TickTickTask[]; completedTasks: TickTickTask[]; protectedIds: Set<string>; abandonedTasks: TickTickTask[];
  calendar: unknown; automatic?: boolean; retryForecast?: Parameters<typeof planRainReminder>[1]['retryForecast'];
}) {
  const sameDay = (task: TickTickTask) => isRainReminderOnDay(task, date);
  const draft = new RuleTaskDraft(api, tasks, protectedIds);
  const run = await executeRuleGraph(config, 'hourly', { 'rain-reminder': async () => {
    const branch = draft.branch('rain-reminder');
    try {
      const outcome = await planRainReminder(branch.api, { connectionId, projectId, tasks: draft.values(),
        completedTasks, abandonedTasks, calendarState: calendar ?? {}, now: new Date(), manualDate: automatic ? undefined : date, retryForecast,
        verifyReminder: async () => {
          if ([...completedTasks, ...abandonedTasks].some(sameDay)) return true;
          const candidates = draft.committedValues().filter(sameDay);
          const verified = await Promise.all(candidates.map(async task => {
            const current = await api.getTask(task.projectId, task.id);
            return current?.id === task.id && current.projectId === task.projectId && sameDay(current);
          }));
          return verified.some(Boolean);
        }, deferState: save => draft.saveAfterCommit('rain-reminder', save, { afterAllWrites: true }) });
      branch.accept(); return outcome;
    } catch (error) { branch.reject(); throw error; }
  } }, { save: false });
  const rule = run.results.find(result => result.id === 'rain-reminder')!;
  const updated = await draft.commit({ order: config.order, createOnly: true, allowed: id => id === 'rain-reminder' && rule.status === 'success',
    afterRule: async () => {}, failed: (_ids, error) => { rule.status = 'failed'; rule.reason = ruleTaskFailureReason(error); } });
  rule.updated = updated;
  return { draft, rule };
}

// Only the scheduler can resume a specific failed forecast. Never turn a stale
// retry into a new plan, or use the operator's afternoon override.
export async function retryMorningRain(generatedAt: unknown) {
  const stop = { ok: false, rulesComplete: false, busy: false };
  const now = new Date(), { day, hidden } = sleepWindow(now);
  const noon = Date.parse(`${day}T12:00:00+08:00`);
  if (typeof generatedAt !== 'string' || hidden || now.getTime() >= noon) return stop;
  const lock = await acquireTickTickLock();
  if (!lock) return { ...stop, busy: true };
  try {
    const [plan, connection, config] = await Promise.all([kv.get<SchedulingRun>(PLAN_RUN_KEY),
      kv.get<TickTickConnection>('ticktick:connection:v1'), readSchedulingRules()]);
    if (!plan || plan.generatedAt !== generatedAt || sleepWindow(new Date(plan.generatedAt)).day !== day
        || !connection || plan.version !== config.version || config.removed?.includes('rain-reminder')) return stop;
    const previous = plan.results.find(r => r.id === 'rain-reminder');
    if (previous?.status !== 'failed' || previous.reason !== '当天降雨预报未确认') return stop;
    const parents = config.predecessors['rain-reminder'] ?? [];
    if (!parents.every(id => plan.results.some(r => r.id === id && r.status === 'success' && !r.deferred))) return stop;
    const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
    const connectionId = createHash('sha256').update(token).digest('hex');
    const saved = await kv.get<DailyPlanState>(DAILY_PLAN_KEY);
    if (saved?.connectionId !== connectionId) return stop;
    const partial = { ...stop, partial: true, rules: plan };
    const calendar = (await readBonCalInputs()).calendar ?? {};
    let retryForecast: Parameters<typeof planRainReminder>[1]['retryForecast'];
    if (await kv.get(rainReminderKey(connectionId)) !== day) {
      try {
        retryForecast = { checkedAt: new Date(), forecast: await readRainReminderForecast(day, calendar) };
      } catch (error) {
        return schedulingRuleFailureReason(error) === '当天降雨预报未确认' ? { ...partial, rainRetry: generatedAt } : partial;
      }
    }
    const api = new TickTickOpenApiClient(token, (process.env.TICKTICK_API_BASE_URL || '').trim() || undefined);
    const tasks = retryForecast?.forecast.rainy ? await readAllTickTickTasks(api, [0, 2]) : [];
    const history = structuredClone(saved);
    let abandoned: TickTickTask[] = [];
    if (retryForecast?.forecast.rainy) {
      abandoned = await readAbandonedTaskRecords(api, [...tasks.map(t => t.projectId), connection.projectId]);
      await refreshDailyHistory(api, tasks, history, new Date(), [connection.projectId]);
    }
    const checked = new Date();
    if (checked.getTime() >= noon) return partial;
    // Predecessors already succeeded in this exact plan. Do not execute them again.
    const { rule } = await executeRainOnly({ api, config: { ...config, predecessors: { ...config.predecessors, 'rain-reminder': [] } },
      connectionId, projectId: connection.projectId, date: day, tasks, completedTasks: history.history,
      protectedIds: abandonedTodayTaskIds(tasks, abandoned, day, checked),
      abandonedTasks: abandoned.filter(t => Date.parse(t.completedTime!) <= checked.getTime()), calendar, automatic: true, retryForecast });
    const success = rule.status === 'success' && await kv.get(rainReminderKey(connectionId)) === day;
    if (rule.status === 'success' && !success) return partial;
    plan.results = plan.results.map(item => item.id === 'rain-reminder' ? rule : item);
    const latest = await kv.get<SchedulingRun>(RULE_RUN_KEY);
    await kv.set(PLAN_RUN_KEY, plan);
    if (latest?.generatedAt === generatedAt) await kv.set(RULE_RUN_KEY, plan);
    if (saved.briefing?.rules?.generatedAt === generatedAt) {
      saved.briefing.rules = plan;
      await kv.set(DAILY_PLAN_KEY, saved);
    }
    return success && !plan.results.some(waitsForDate) ? { ok: true, busy: false, rulesComplete: true } : partial;
  } finally { await releaseTickTickLock(lock); }
}
