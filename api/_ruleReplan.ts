import { readBonCalInputs, readBonCalView, repairBonCalStorage } from './_bonCal/repository.js';
import { readBonCalSchedulingState } from './_bonCal/service.js';
import { abandonedTodayTaskIds, readAbandonedTaskRecords, readAbandonedTodayTaskIds } from './_ticktickAbandoned.js';
import { schedulingStage } from './_schedulingFailure.js';
import { createHash } from 'node:crypto';
import { kv } from './_accountKv.js';
import { automaticRestWindow } from '../src/utils/schedulerTime.js';
import { resolveCalendarState } from '../src/utils/internship.js';
import { isHairWashSource } from '../src/utils/lifeSwimming.js';
import { SCHEDULING_RULES, type SchedulingRuleId, type SchedulingRuleResult, type SchedulingRuleConfig, type SchedulingRun } from '../src/utils/schedulingRules.js';
import { readSchedulingRules, executeRuleGraph, schedulingRuleFailureReason, RULE_RUN_KEY, PLAN_RUN_KEY, RuleDeferredError, WAITING_FOR_DATE, WAITING_FOR_DATE_DEPENDENCY, waitsForDate, type RuleHandler } from './_schedulingRules.js';
import { RuleTaskDraft, ruleTaskFailureReason } from './_ruleTaskDraft.js';
import { precedes, withRulePolicy, withActiveRule } from './_rulePolicy.js';
import { acquireTickTickLock, releaseTickTickLock } from './_ticktickLock.js';
import { timedEyeDropHolds, visibilityInputs, visibilityRules, visibilityDecision, visibilityReleaseBlocker } from './_taskVisibilityRules.js';
import { sleepWindow, sleepTagStateKey } from './_ticktickSleepTags.js';
import { hasHiddenTag } from './_ticktickNightRoutine.js';
import { withHiddenTag } from './_ticktickHiddenTag.js';
import { hasTaskLocation, nextTaskLocationDate, taskCityTags, taskLocationAllowed, taskLocationUnavailable } from './_ticktickLocation.js';
import { hairWashLocationDate } from './_hairWashLocation.js';
import { readTickTickLocationTags } from './_ticktickLocationTags.js';
import { syncOutlookCalendar, saveOutlookSnapshot, OUTLOOK_CONNECTION_KEY, OUTLOOK_READ_STATUS_KEY, type OutlookConnection } from './_outlookSync.js';
import { decryptOutlookConnection, readOutlookSnapshot } from './_outlookCalendar.js';
import { applyOutlookSnapshotToState, type OutlookAvailability } from '../src/utils/outlookCalendar.js';
import { availabilityProfile } from './_dailyAvailability.js';
import { DAILY_PLAN_KEY, DAILY_PLAN_SETTINGS_KEY, PLAN_SAVE_SEQ_KEY, dailyBudget, refreshDailyHistory, planTickTickDay, type DailyPlanState } from './_ticktickDailyPlan.js';
import { dailyPlanHistoryKey, projectRestrictedPlan } from './_ticktickPlanDetails.js';
import { syncExerciseSchedule, isExerciseTask } from './_ticktickExercise.js';
import { syncLaundrySchedule, isLaundryTask } from './_ticktickLaundry.js';
import { avoidsSwimmingPeriod, hasSwimmingTag, postponeSwimmingTasks, readHairWashSchedule, readSwimmingCycle } from './_lifeSwimming.js';
import { syncPeriodPredictionTask } from './_ticktickPeriodPrediction.js';
import { isRainReminder, isRainReminderOnDay, planRainReminder } from './_ticktickRainReminder.js';
import { syncLaundryOutlook } from './_outlookLaundry.js';
import { syncChargingOutlook } from './_outlookCharging.js';
import { syncHairWashOutlook } from './_outlookHairWash.js';
import { swimmingEventPlan, syncSwimmingOutlook } from './_outlookSwimming.js';
import { eyeDropAdvances, eyeDropStamp, isEyeDrops } from './_ticktickEyeDrops.js';
import { syncTickTickTemplates } from './_ticktickTemplateSync.js';
import { isElectricVehiclePickup, syncElectricVehiclePickup } from './_electricVehiclePickup.js';
import { OUTLOOK_WRITE_KEY } from './_outlookWrite.js';
import { TickTickOpenApiClient, decryptTickTickToken, readAllTickTickTasks, readConnectedTickTickTemplate,
  syncTickTickAlwaysToday, isAlwaysTodayTask, routineTaskDate, routineTaskPayload, routineScenes, routineRecurrence, fixedRepeatWeekdays, followsHairWash,
  calendarDateInTimeZone, matchCompletedOccurrences,
  nextRoutineSceneDate, separateTickTickSprays, SprayDatesUnavailable, sprayKind, buildTripSourcesFromSyncState, reconcileTickTickTrips, reconcileTickTickWishPreparations,
  getTickTickRoutineExcludedTaskIds, getTickTickRoutineTargetDates, type TickTickTask, type TickTickTemplate, type TickTickConnection, type TickTickTripSyncState } from './_ticktickTrips.js';

import { isPendingTickTickTask as pending } from './_ticktickTaskState.js';
const plusDay = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
// Period imports have their own freshness requirement. Saved boncal locations
// remain usable independently of subscription health or the last import time.
const PERIOD_SOURCE_MAX_AGE = 6 * 60 * 60_000;

interface RuleReplanResult {
  rainRetry?: string;
  busy: boolean; connected?: boolean; skipped?: string; updated?: number; rules?: SchedulingRun; rulesComplete?: boolean; partial?: boolean; error?: string;
  dailyPlan?: DailyPlanState['summary']; details?: DailyPlanState['briefing'];
  alwaysToday?: { matched: number; updated: number }; timedTasks?: { matched: number; updated: number };
}
export async function runRuleReplan(options: { scope: SchedulingRun['scope']; scheduled?: boolean; allowDisconnected?: boolean; lockHeld?: boolean; specialty?: 'swimming'; visibilityKind?: 'night' | 'daily' | 'all' | 'hair' | 'reading' | 'timed' }): Promise<RuleReplanResult> {
  if (options.scheduled && automaticRestWindow()) return { busy: false, skipped: 'rest-window' };
  const lock = options.lockHeld ? 'held' : await acquireTickTickLock();
  if (!lock) return { busy: true };
  let activeConfig: SchedulingRuleConfig | undefined, hasRunTrace = false;
  const saveRun = async (run: SchedulingRun) => {
    await kv.set(RULE_RUN_KEY, run);
    if (options.scope !== 'visibility') await kv.set(PLAN_RUN_KEY, run);
    hasRunTrace = true;
  };
  try {
    await repairBonCalStorage();
    const config = await readSchedulingRules(); activeConfig = config;
    return await withRulePolicy(config, async () => {
      const connection = await kv.get<TickTickConnection>('ticktick:connection:v1');
      const secret = (process.env.SYNC_SECRET || '').trim();
      const now = new Date(), today = sleepWindow(now).day;
      if (!connection) {
        if (options.scope === 'full') {
          let outlook: Awaited<ReturnType<typeof syncOutlookCalendar>> | undefined, failure = false;
          try { outlook = await syncOutlookCalendar(today, secret, { persist: false }); } catch { failure = true; }
          const handlers = Object.fromEntries(SCHEDULING_RULES.filter(rule => rule[3] === 'calendar').map(([id]) => [id, async () => {
            if (failure) throw new Error('Outlook 订阅读取失败');
          }]));
          for (const id of config.removed ?? []) delete handlers[id];
          const run = await executeRuleGraph(config, options.scope, handlers, { save: false });
          const complete = run.results.filter(result => handlers[result.id]).every(result => result.status === 'success');
          if (outlook?.connected && complete) await saveOutlookSnapshot(outlook.connection, outlook.snapshot, outlook.policy, outlook.requestedAt);
          await saveRun(run);
          return { busy: false, connected: false, rules: run, rulesComplete: complete,
            ...(!complete ? { error: 'Outlook 规则未完成，请查看规则状态' } : {}) };
        }
        if (options.allowDisconnected || options.scheduled) return { busy: false, connected: false, skipped: 'disconnected' };
        throw new Error('TickTick 未连接');
      }
      const token = decryptTickTickToken(connection.encryptedToken, secret);
      const connectionId = createHash('sha256').update(token).digest('hex');
      const trainingRevealKey = `ticktick:training-visible-day:v1:${connectionId}`;
      const firstTrainingRun = options.scope === 'full' && !options.specialty && !sleepWindow(now).hidden
        && await kv.get<string>(trainingRevealKey) !== today;
      let trainingDates = new Map<string, string>();
      let trainingRevealIds: string[] | undefined;
      const api = new TickTickOpenApiClient(token, (process.env.TICKTICK_API_BASE_URL || '').trim() || undefined);
      const [tasks, bonCalInput, storedTrips, settings, saved, locationTags] = await Promise.all([
        schedulingStage('tasks-read', true, () => readAllTickTickTasks(api, options.scope === 'visibility' ? [0] : [0, 2])), readBonCalView(),
        kv.get<TickTickTripSyncState>('ticktick:trip-sync:v1'),
        kv.get<{ budgetMinutes?: number | null; availabilityProfile?: string }>(DAILY_PLAN_SETTINGS_KEY), kv.get<DailyPlanState>(DAILY_PLAN_KEY),
        readTickTickLocationTags(api),
      ]);
      const { rawConfig: configState, calendar: storedCalendar, tripSettings: tripState } = bonCalInput;
      let calendarState = resolveCalendarState(configState, storedCalendar);
      let availability: OutlookAvailability | undefined, calendarError = false, locationError = false;
      const calendarCheckedAt = now.toISOString();
      let calendarEvidence: import('../src/utils/outlookCalendar.js').OutlookSnapshot | undefined;
      let outlookSnapshot: Awaited<ReturnType<typeof syncOutlookCalendar>> | undefined;
      if (options.scope !== 'visibility') {
        try {
          if (options.scope === 'hourly') {
            const outlook = await kv.get<OutlookConnection>(OUTLOOK_CONNECTION_KEY);
            if (outlook) {
              const input = decryptOutlookConnection(outlook.encrypted, secret);
              const end = new Date(Date.parse(`${today}T00:00:00Z`) + 31 * 86400000).toISOString().slice(0, 10);
              const requestedAt = Date.now();
              const snapshot = await readOutlookSnapshot(input, today, end, { startDate: today, endDate: end }, connection.timeZone);
              outlookSnapshot = { connected: true, connection: outlook, snapshot, policy: input.policy, requestedAt, availability: snapshot.availability, ...(snapshot.provider ? { provider: snapshot.provider } : {}) };
              calendarEvidence = snapshot; availability = snapshot.availability;
              calendarState = resolveCalendarState(configState, applyOutlookSnapshotToState((storedCalendar ?? {}) as Record<string, unknown>, snapshot, input.policy, today));
            }
          } else { outlookSnapshot = await syncOutlookCalendar(today, secret, { persist: false }); availability = outlookSnapshot?.availability; if (outlookSnapshot?.connected) calendarEvidence = outlookSnapshot.snapshot; }
          if (outlookSnapshot?.connected) calendarState = resolveCalendarState(configState, applyOutlookSnapshotToState((storedCalendar ?? {}) as Record<string, unknown>, outlookSnapshot.snapshot, outlookSnapshot.policy, today));
        } catch {
          calendarError = true;
          calendarState = resolveCalendarState(configState, storedCalendar);
          calendarEvidence = undefined; outlookSnapshot = undefined; availability = undefined;
          const connected = await kv.get<OutlookConnection>(OUTLOOK_CONNECTION_KEY);
          if (connected) await kv.set(OUTLOOK_READ_STATUS_KEY, { connectionId: connected.id, error: '日程订阅不可用，保留原安排' });
        }
      }
      // On subscription failure calendarState is still the saved boncal grid.
      // Only a failure to resolve that grid invalidates location evidence.
      try { calendarState = await readBonCalSchedulingState(calendarState, configState, today, bonCalInput); } catch { locationError = true; }
      if (locationTags !== undefined) calendarState = { ...calendarState, locationTags };
      const maintainsDates = options.scope !== 'visibility' || ['daily', 'all', 'night'].includes(options.visibilityKind ?? '')
        || (options.specialty === 'swimming' && tasks.some(task => pending(task) && hasSwimmingTag(task)));
      const runsRainReminder = options.scope !== 'visibility' && !options.specialty && !config.removed?.includes('rain-reminder');
      const abandonment = maintainsDates ? await schedulingStage('completion-history', true, async () => {
        // The rain target may have no open tasks after its last reminder was
        // abandoned. Query it explicitly instead of inferring empty history.
        const records = await readAbandonedTaskRecords(api, [...tasks.filter(pending).map(task => task.projectId),
          ...runsRainReminder ? [connection.projectId] : []]);
        return { records, protectedIds: abandonedTodayTaskIds(tasks, records, today, now) };
      }) : { records: [], protectedIds: new Set<string>() };
      const abandonedToday = abandonment.protectedIds;
      const abandonedTasks = abandonment.records.filter(task => Date.parse(task.completedTime!) <= now.getTime());
      const state: DailyPlanState = saved?.connectionId === connectionId ? structuredClone(saved) : { connectionId, history: [], deadlines: {} };
      let historyError = false;
      if (maintainsDates) {
        try { await refreshDailyHistory(api, tasks, state); } catch { historyError = true; }
      }
      const tripSync: TickTickTripSyncState = { ...storedTrips, instances: storedTrips?.instances ?? {} };
      let periodError = false;
      if (options.scope === 'full') {
        try { await (await import('./_bonLife.js')).syncRecentLifePeriods(); } catch { periodError = true; }
      } else {
        const [periodConnection, periodStatus, periods] = await Promise.all([
          kv.get<{ id: string }>('bonlife:outlook-connection:v1'),
          kv.get<{ error?: string }>('bonlife:period-read-status:v1'),
          kv.get<{ connectionId: string; syncedAt: string }>(`bonlife:periods:v1:${today.slice(0, 4)}`),
        ]);
        const age = periods ? now.getTime() - Date.parse(periods.syncedAt) : NaN;
        periodError = Boolean(periodConnection && (periods?.connectionId !== periodConnection.id || periodStatus?.error
          || !Number.isFinite(age) || age < 0 || age > PERIOD_SOURCE_MAX_AGE));
      }
      let template: TickTickTemplate | undefined;
      try { if (options.scope !== 'visibility' || ['night', 'all'].includes(options.visibilityKind ?? '')) template = await readConnectedTickTickTemplate(api, connection); } catch { /* Only template-dependent rules need this input. */ }
      const excluded = template ? getTickTickRoutineExcludedTaskIds(template, tripSync) : new Set<string>();
      const movingTemplateIds = new Set(tasks.filter(task => /^搬家模[板版]$/.test(task.title.trim())).map(task => task.id));
      let added = true;
      while (added) { added = false; for (const task of tasks) if (task.parentId && movingTemplateIds.has(task.parentId) && !movingTemplateIds.has(task.id)) { movingTemplateIds.add(task.id); added = true; } }
      for (const id of movingTemplateIds) excluded.add(id);
      for (const task of tasks) if (isRainReminder(task)) excluded.add(task.id);
      const trips = buildTripSourcesFromSyncState(calendarState, tripState);
      console.info('[scheduling-ready]', JSON.stringify({ scope: options.scope, phase: 'template' }));
      const skippedEyes = new Set(state.eyeDropSkips?.day === today && !config.removed?.includes('latest-eye-drops')
        ? state.eyeDropSkips.stamps : []);
      const protectedDates = new Set(abandonedToday);
      for (const task of tasks) if (skippedEyes.size && isEyeDrops(task) && skippedEyes.has(eyeDropStamp(task))) protectedDates.add(task.id);
      const draft = new RuleTaskDraft(api, tasks, protectedDates);
      const heldLocationDates = new Set<string>();
      const heldDates = new Set<string>();
      const visibility = { ...await visibilityInputs(connection.projectId, today, calendarState), eyeDropHolds: new Set<string>() };
      if (locationError) visibility.locations = null;
      const locationUnavailable = () => !visibility.locations;
      const needsLocation = (task: TickTickTask) => hasTaskLocation(task, calendarState);
      const locationTasks = () => draft.values().filter(task => pending(task) && needsLocation(task));
      const locationUses = new Map<SchedulingRuleId, Set<string>>();
      const useLocation = (id: SchedulingRuleId, task: TickTickTask) => {
        if (!needsLocation(task)) return;
        const ids = locationUses.get(id) ?? new Set<string>(); ids.add(task.id); locationUses.set(id, ids);
      };
      console.info('[scheduling-ready]', JSON.stringify({ scope: options.scope, phase: 'visibility' }));
      const journal = structuredClone(visibility.journal);
      const budgetHiddenKey = `ticktick:budget-hidden:v1:${connectionId}`;
      const budgetHidden = await kv.get<Record<string, string>>(budgetHiddenKey) ?? {};
      let overBudget: Set<string> | undefined;
      const sceneTodayOverBudget = new Set<string>();
      const managedVisibilityKey = `ticktick:visibility-owned:v1:${connectionId}`;
      const previousOwned = await kv.get<Record<string, SchedulingRuleId>>(managedVisibilityKey) ?? {};
      const legacyOwned = await kv.get<Record<string, { projectId: string; id: string }>>('ticktick:location-hidden:v1');
      for (const record of Object.values(legacyOwned ?? {})) if (tasks.some(task => task.id === record.id && task.projectId === record.projectId)) previousOwned[record.id] ??= 'visibility-location';
      const visibilityOwners: Record<string, SchedulingRuleId> = {};
      const visibilityReports: Partial<Record<SchedulingRuleId, Pick<SchedulingRuleResult, 'matched' | 'conflicts' | 'deferred' | 'reason'>>> = {};
      const visibilityDecisions = new Map<string, boolean>();
      const enabledVisibility = config.order.filter(id => visibilityRules.includes(id) && !config.removed?.includes(id));
      const handlers: Partial<Record<SchedulingRuleId, RuleHandler>> = {};
      const eyeTargets = new Map<string, string>();
      const calendarDependent = new Set<SchedulingRuleId>();
      const locationDependent = new Set<SchedulingRuleId>();
      const plan = (id: SchedulingRuleId, callback: (branch: ReturnType<RuleTaskDraft['branch']>) => ReturnType<RuleHandler>,
        sources: { history?: boolean; calendar?: boolean; location?: boolean } = { history: true, calendar: true, location: true }) => {
        if (sources.calendar) calendarDependent.add(id);
        if (sources.location) locationDependent.add(id);
        handlers[id] = async () => {
          if (sources.calendar && calendarError) throw new RuleDeferredError();
          if (sources.location && locationUnavailable()) throw new RuleDeferredError('boncal 地点未确认，保留原安排');
          if (sources.history && historyError) throw new Error('排期来源暂不可用');
          const branch = draft.branch(id);
          try { const outcome = await callback(branch); return { ...branch.accept(), ...outcome, ...visibilityReports[id] }; } catch (error) { branch.reject(); throw error; }
        };
      };
      for (const id of options.specialty ? [] : visibilityRules) {
        plan(id, async branch => {
          const report = visibilityReports[id] = { matched: 0, deferred: 0, reason: undefined as string | undefined, conflicts: [] as NonNullable<SchedulingRuleResult['conflicts']> };
          for (const task of draft.values().filter(pending)) {
            if (locationUnavailable() && needsLocation(task) || taskLocationUnavailable(task, calendarState, today)) {
              if (id === 'visibility-location' || visibilityDecision(id, task, { now, timeZone: connection.timeZone || 'Asia/Shanghai', ...visibility }) !== null) {
                report.deferred++; report.reason = '地点未确认，保留受影响待办显隐';
                draft.protect(id, [task.id], 'hidden');
              }
              continue;
            }
            const hidden = visibilityDecision(id, task, { now, timeZone: connection.timeZone || 'Asia/Shanghai', ...visibility });
            if (hidden === null) continue;
            useLocation(id, task);
            report.matched++;
            if (!hidden && visibilityReleaseBlocker(id, task,
              { now, timeZone: connection.timeZone || 'Asia/Shanghai', ...visibility }, enabledVisibility)) continue;
            if (visibilityOwners[task.id]) {
              if (hidden !== visibilityDecisions.get(task.id)) report.conflicts.push({ taskId: task.id, winner: visibilityOwners[task.id], field: 'hidden' });
              continue;
            }
            visibilityOwners[task.id] = id; visibilityDecisions.set(task.id, hidden);
            draft.claimVisibilityChange(id, task.id);
            if (hidden && id === 'visibility-sleep' && !hasHiddenTag(task)) journal[task.id] = { projectId: task.projectId, addedOn: today, phase: 'adding' };
            // A time/location becoming eligible cannot clear a separate budget hold.
            const budgetHold = budgetHidden[task.id] && !config.removed?.includes('daily-plan') && hasHiddenTag(task);
            const nextTags = withHiddenTag(task.tags, hidden || Boolean(budgetHold));
            if (JSON.stringify(task.tags ?? []) === JSON.stringify(nextTags)
              && (id !== 'visibility-night' || task.priority === 5)) continue;
            await branch.api.updateTask(task.id, { ...task, tags: nextTags,
              ...(id === 'visibility-night' ? { priority: 5 } : {}) });
          }
        }, {});
      }
      const sleeping = Boolean(options.scheduled && sleepWindow(now).hidden);
      if (runsRainReminder) {
        plan('rain-reminder', async branch => {
          // Use the saved boncal snapshot, as the calendar's weather view does.
          // An uncommitted Outlook refresh is not a prerequisite or a city source.
          const outcome = await planRainReminder(branch.api, { connectionId, projectId: connection.projectId,
            tasks: draft.values(), completedTasks: state.history, abandonedTasks, calendarState: storedCalendar ?? {}, now,
            verifyReminder: async () => {
              if ([...state.history, ...abandonedTasks].some(task => isRainReminderOnDay(task, today))) return true;
              const candidates = draft.committedValues().filter(task => isRainReminderOnDay(task, today));
              // Confirm unchanged existing tasks too: they may have been edited
              // externally while this run was planning, without a local write.
              const verified = await Promise.all(candidates.map(async task => {
                const current = await api.getTask(task.projectId, task.id);
                return current?.id === task.id && current.projectId === task.projectId && isRainReminderOnDay(current, today);
              }));
              return verified.some(Boolean);
            },
            deferState: save => draft.saveAfterCommit('rain-reminder', save, { afterAllWrites: true }) });
          const reminders = draft.values().filter(isRainReminder);
          for (const task of reminders) excluded.add(task.id);
          branch.claimDates(reminders.map(task => task.id));
          return outcome;
        }, { history: true });
      }
      if (options.scope !== 'visibility' && !sleeping) {
        // Refine aligned dates before the day budget reserves time for missed reminders.
        handlers['latest-eye-drops'] = async () => {
          if (historyError) throw new Error('排期来源暂不可用');
          const drops = draft.values().filter(isEyeDrops);
          if (drops.length < 2) return { matched: drops.length };
          const completed = matchCompletedOccurrences(tasks, state.history.filter(t => t.status === 2
            && calendarDateInTimeZone(t.completedTime, 'Asia/Shanghai') === today));
          const eligible = drops.filter(t => !protectedDates.has(t.id) && !excluded.has(t.id)
            && !completed(t) && !budgetHidden[t.id]
            && (!needsLocation(t) || (!locationUnavailable() && taskLocationAllowed(t, calendarState, today))));
          const context = { now, timeZone: connection.timeZone || 'Asia/Shanghai', ...visibility };
          const visible = eligible.map(t => hasHiddenTag(t) && enabledVisibility.includes('visibility-timed')
            && visibilityDecision('visibility-timed', t, context) === false
            && !visibilityReleaseBlocker('visibility-timed', t, context, enabledVisibility)
            ? { ...t, tags: withHiddenTag(t.tags, false) } : t);
          const advances = eyeDropAdvances(visible, today, now, connection.timeZone);
          const branch = draft.branch('latest-eye-drops', new Set(['always-today']));
          try {
            for (const next of advances) {
              useLocation('latest-eye-drops', next);
              await branch.api.updateTask(next.id, { startDate: next.startDate, dueDate: next.dueDate });
              eyeTargets.set(next.id, eyeDropStamp(next));
            }
            return { ...branch.accept(), matched: visible.length };
          } catch (error) { branch.reject(); throw error; }
        };
        for (const [id, mode] of [['template-content', 'content'], ['moving-date', 'dates']] as const) plan(id, async branch => {
          if (!draft.values().some(task => /^搬家模[板版]$/.test(task.title.trim()) || task.title.includes('搬家-'))) return;
          const result = await syncTickTickTemplates(branch.api, connection.templateRootId, connectionId, {
            mode, deferState: save => draft.saveAfterCommit(id, save), resolveIds: value => draft.resolveIds(value, true),
            completedTasks: historyError ? undefined : state.history, requireCompletionHistory: true,
          });
          branch.claimDates(result.managedTaskIds.filter(taskId => draft.values().some(task => task.id === taskId && pending(task))));
          for (const taskId of result.managedTaskIds) excluded.add(taskId);
        }, {});
      }
      if (options.scope !== 'visibility' || ['daily', 'all'].includes(options.visibilityKind ?? '')) {
        plan('always-today', async branch => {
          const held = new Set(locationTasks().filter(task => isAlwaysTodayTask(task)
            && (locationUnavailable() || taskLocationUnavailable(task, calendarState, today))).map(t => t.id));
          draft.protect('always-today', held);
          const candidates = draft.values().filter(task => !held.has(task.id));
          await syncTickTickAlwaysToday(branch.api, { tasks: candidates, today, calendarState, protectedTaskIds: protectedDates, history: state.history });
          const matched = candidates.filter(task => pending(task) && isAlwaysTodayTask(task));
          matched.forEach(task => useLocation('always-today', task));
          branch.claimDates(matched.map(t => t.id));
          return { deferred: held.size, ...(held.size ? { reason: '地点未确认，保留受影响待办日期' } : {}) };
        }, { history: true });
      }
      if (options.scope !== 'visibility' && !sleeping) {
        for (const [id, , , category] of SCHEDULING_RULES) if (category === 'calendar' || category === 'selection' || id === 'scene-eligibility') {
          if (id === 'scene-eligibility') locationDependent.add(id);
          handlers[id] = async () => {
            if (id === 'scene-eligibility') {
              if (locationUnavailable()) throw new RuleDeferredError('boncal 地点未确认，保留原安排');
            } else if (calendarError && id !== 'minimum-interval') throw new RuleDeferredError();
            if (category === 'selection' && historyError) throw new Error('数据未刷新');
            if (category !== 'calendar' || !calendarEvidence) return;
            const raw = (storedCalendar ?? {}) as { tagMap?: Record<string, string>; manualTagDates?: Record<string, boolean>; outlookApplied?: Record<string, { tag: string }> };
            let matched = 0; const conflicts: NonNullable<SchedulingRuleResult['conflicts']> = [];
            for (const [date, tag] of Object.entries(calendarEvidence.tags)) {
              const candidates = [...calendarEvidence.ruleCandidates?.[date] ?? [tag === 'travel' ? 'calendar-travel' : tag === 'home' ? 'calendar-home' : 'calendar-intern']] as SchedulingRuleId[];
              const previous = raw.outlookApplied?.[date], current = raw.tagMap?.[date];
              if (raw.manualTagDates?.[date] || previous && current !== previous.tag || !previous && current && current !== 'school') candidates.push('calendar-manual');
              if (!candidates.includes(id)) continue;
              matched++;
              const winner = config.order.find(rule => candidates.includes(rule))!;
              if (winner !== id) conflicts.push({ taskId: date, winner, field: 'calendar' });
            }
            return { matched, conflicts };
          };
        }
        plan('daily-plan', async branch => {
          if (!template) throw new Error('模板范围未确认');
          if (!availability && dailyBudget(settings?.budgetMinutes) === null) { state.summary = undefined; state.briefing = undefined; return; }
          const values = draft.values(), protectedIds = new Set([...excluded, ...abandonedToday]);
          for (const task of values) if (isExerciseTask(task) && (options.scope === 'hourly' || precedes('exercise', 'daily-plan') || precedes('exercise-rollover', 'daily-plan'))
            || isLaundryTask(task) && (options.scope === 'hourly' || precedes('laundry', 'daily-plan') || precedes('laundry-appointment', 'daily-plan') || precedes('laundry-travel', 'daily-plan'))) protectedIds.add(task.id);
          const candidates = values.map(task => budgetHidden[task.id] && visibility.locations && !visibilityDecisions.get(task.id)
            ? { ...task, tags: withHiddenTag(task.tags, false) } : task);
          const result = planTickTickDay({ tasks: candidates, calendarState, today, now, state, timezone: connection.timeZone,
            budgetMinutes: settings?.budgetMinutes, availability, availabilityProfile: availabilityProfile(settings?.availabilityProfile), excludedTaskIds: protectedIds });
          for (const [id, date] of result.dates) {
            const task = values.find(t => t.id === id)!;
            await branch.api.updateTask(id, { ...routineTaskPayload(task, date), ...(options.scope === 'hourly' && task.items ? { items: task.items } : {}) });
          }
          branch.claimDates(result.dates.keys());
          overBudget = result.overBudget;
        });
      }
      // Midnight alignment must not undo a previously separated pair.
      if ((options.scope !== 'visibility' && !sleeping) ||
          (handlers['always-today'] && tasks.some(t => pending(t) && sprayKind(t) && isAlwaysTodayTask(t)))) {
        plan('sprays', async () => {}, { history: true, location: tasks.some(t => sprayKind(t) && needsLocation(t)) });
      }
      if (options.scope !== 'visibility' && !sleeping) {
        plan('scene-date', async branch => {
          const values = draft.values();
          const wasCompleted = matchCompletedOccurrences(values, state.history.filter(record =>
            calendarDateInTimeZone(record.completedTime, 'Asia/Shanghai') === today));
          for (const task of values.filter(t => pending(t) && !excluded.has(t.id) && !isAlwaysTodayTask(t) && !isElectricVehiclePickup(t))) {
            if (followsHairWash(task) && precedes('hair-follow', 'scene-date')) continue;
            if (!hasTaskLocation(task, calendarState)) continue;
            if (!visibility.locations) throw new Error('地点读取失败，保留当前排期');
            const recurrence = routineRecurrence(task.repeatFlag), original = routineTaskDate(tasks.find(t => t.id === task.id) ?? task);
            if (recurrence === 'unknown') continue;
            const weekdays = fixedRepeatWeekdays(task.repeatFlag);
            if (weekdays) {
              // Location tags plus a fixed weekday land on the nearest such
              // weekday. A matching Monday cannot keep, or skip, a Thursday.
              const from = wasCompleted(task) ? plusDay(today) : today;
              const date = nextTaskLocationDate(task, calendarState, from, weekdays);
              if (date === today && overBudget?.has(task.id)) {
                draft.protect('daily-plan', [task.id]);
                sceneTodayOverBudget.add(task.id);
              }
              if (!date) heldLocationDates.add(task.id);
              else if (date !== routineTaskDate(task)) await branch.api.updateTask(task.id, routineTaskPayload(task, date));
              continue;
            }
            if (original && original > today && taskLocationAllowed(task, calendarState, original)) continue;
            if (recurrence === 'long' && original && original <= today
              && (routineScenes(task, calendarState).some(scene => scene !== 'home') || taskCityTags(task, calendarState).length > 0)
              && taskLocationAllowed(task, calendarState, today)) continue;
            const from = original && original > today ? original
              : recurrence === 'daily' && wasCompleted(task) ? plusDay(today) : today;
            const date = nextTaskLocationDate(task, calendarState, from);
            if (date === today && overBudget?.has(task.id)) {
              // An earlier rotation also owns a decision to keep a backlog date.
              draft.protect('daily-plan', [task.id]);
              sceneTodayOverBudget.add(task.id);
            }
            if (date) await branch.api.updateTask(task.id, routineTaskPayload(task, date));
            else heldLocationDates.add(task.id);
          }
        }, { history: true, location: true });
      }
      if (options.scope === 'full' && !sleeping) {
        plan('repeat-date', async branch => {
          const targets = getTickTickRoutineTargetDates(calendarState, today);
          branch.claimDates(draft.values().filter(t => pending(t) && !excluded.has(t.id) && !isAlwaysTodayTask(t) && !isElectricVehiclePickup(t)
            && routineRecurrence(t.repeatFlag) === 'long' && routineTaskDate(t)
            && taskLocationAllowed(t, calendarState, routineTaskDate(t)! > today ? routineTaskDate(t)! : today)
            && routineScenes(t, calendarState).some(scene => scene !== 'home' && targets[scene] === today)).map(t => t.id));
        }, { history: true, location: true });
        plan('hair-follow', async branch => {
          const values = draft.values(), followers = values.filter(t => pending(t) && followsHairWash(t) && !isAlwaysTodayTask(t));
          const anchors = values.filter(t => pending(t) && isHairWashSource(t) && !t.completedTime);
          if (followers.length && anchors.length > 1) throw new Error('存在多个洗头来源');
          const held = new Set(followers.filter(task => locationUnavailable() && (needsLocation(task) || anchors.some(needsLocation))
            || periodError && avoidsSwimmingPeriod(task)).map(t => t.id));
          draft.protect('hair-follow', held);
          const sourceRule = anchors[0] && draft.dateOwner(anchors[0].id);
          if (sourceRule) draft.requireRule(sourceRule, followers.map(t => t.id));
          const date = anchors[0] && routineTaskDate(anchors[0]);
          if (date) for (const task of followers) {
            if (held.has(task.id)) continue;
            useLocation('hair-follow', task);
            const target = nextRoutineSceneDate(task, calendarState, date);
            if (target) await branch.api.updateTask(task.id, routineTaskPayload(task, target));
          }
          branch.claimDates(followers.filter(task => !held.has(task.id)).map(t => t.id));
          return { deferred: held.size, ...(held.size ? { reason: '地点或经期未确认，保留受影响待办日期' } : {}) };
        }, { history: true });
        for (const [id, mode] of [['laundry-appointment', 'appointment'], ['laundry-travel', 'travel'], ['laundry', 'weather']] as const) plan(id, async branch => {
          const result = await syncLaundrySchedule(branch.api, { connectionId, tasks: draft.values(), history: state.history, calendarState,
            mode, deferState: save => draft.saveAfterCommit(id, save), configState, trips, availability, profile: availabilityProfile(settings?.availabilityProfile), today, now, excludedTaskIds: excluded });
          branch.claimDates(result.managedTaskIds);
        });
        for (const id of ['trips', 'wishes'] as const) plan(id, async branch => {
          if (!template) throw new Error('模板暂不可用');
          const localState = structuredClone(tripSync);
          const common = { api: branch.api, sourceTasks: draft.values(), template, state: localState, today, legacyProjectId: connection.projectId,
            saveState: async () => {} };
          if (id === 'trips') await reconcileTickTickTrips({ ...common, trips });
          else await reconcileTickTickWishPreparations({ ...common, configState });
          Object.assign(tripSync, localState);
          for (const taskId of getTickTickRoutineExcludedTaskIds(template, localState)) excluded.add(taskId);
          draft.saveAfterCommit(id, () => kv.set('ticktick:trip-sync:v1', draft.resolveIds(tripSync, true)));
        }, { history: true, calendar: id === 'trips' });
        plan('period-reminder', async branch => {
          if (periodError) throw new Error('经期来源暂不可用');
          const inbox = await api.getProjectData('inbox');
          const inboxIds = [...new Set(inbox.tasks.map(task => task.projectId))];
          const inboxProjectId = inboxIds.length === 1 ? inboxIds[0] : inboxIds.length === 0 && inbox.project?.id !== 'inbox' ? inbox.project?.id : undefined;
          if (!inboxProjectId) throw new Error('收集箱身份未确认，保留月经提醒');
          await syncPeriodPredictionTask(branch.api, { connection: { ...connection, inboxProjectId },
            tasks: draft.values(), completedTasks: state.history, today });
        }, { history: true });
        plan('vehicle-pickup', async () => {}, { history: true,
          location: [...tasks, ...state.history].some(t => (isElectricVehiclePickup(t) || t.title === '电动车充电') && needsLocation(t)) });
      }
      const fullSwimming = !sleeping && (options.scope === 'full' || options.specialty === 'swimming' || ['night', 'all'].includes(options.visibilityKind ?? ''));
      const taggedSwimming = (task: TickTickTask) => pending(task) && hasSwimmingTag(task) && !excluded.has(task.id)
        && !abandonedToday.has(task.id) && (fullSwimming || (options.scope === 'hourly' && !sleeping) || isAlwaysTodayTask(task));
      const year = Number(today.slice(0, 4));
      let swimmingCycle: ReturnType<typeof readSwimmingCycle> | undefined;
      const getSwimmingCycle = () => swimmingCycle ??= readSwimmingCycle([year, year + 1, year + 2]);
      if (fullSwimming) {
        if (!options.specialty) for (const id of (options.scope === 'full' ? ['exercise', 'exercise-rollover'] : ['exercise-rollover']) as SchedulingRuleId[]) plan(id, async branch => {
          if (periodError) throw new Error('经期来源暂不可用');
          const result = await syncExerciseSchedule(branch.api, { connectionId, tasks: draft.values(), calendarState,
            excludedTaskIds: excluded, rolling: id === 'exercise', rollingOnly: id === 'exercise', confirmedHistory: state,
            skipped: { date: today, ids: abandonedToday },
            now, deferState: save => draft.saveAfterCommit(id, save),
            acceptsDate: (taskId, date) => routineTaskDate(draft.committedValues().find(t => t.id === taskId)!) === date });
          branch.claimDates(result.managedTaskIds);
          if (id === 'exercise') trainingDates = result.fixedDates;
        }, { history: true, location: tasks.some(t => isExerciseTask(t) && needsLocation(t)) });
      }
      if (fullSwimming || (maintainsDates && tasks.some(taggedSwimming))) {
        plan('swimming', async branch => {
          if (periodError) throw new Error('经期来源暂不可用');
          const { cycle, periods } = await getSwimmingCycle();
          // Tagged tasks must also check the final proposals from other rules.
          if (fullSwimming) await postponeSwimmingTasks(branch.api, draft.values(), today, cycle, periods,
            { include: task => !hasSwimmingTag(task) });
        }, { history: true, location: tasks.some(t => pending(t) && avoidsSwimmingPeriod(t) && needsLocation(t)) });
      }
      // Outlook writers consume final, confirmed task dates. They are deferred
      // effects of their rule nodes, never interleaved with date proposals.
      const outlookPending: SchedulingRuleId[] = [];
      if (options.scope === 'full' && !sleeping) for (const id of ['outlook-laundry', 'outlook-charging', 'outlook-hair', 'outlook-pickup', 'outlook-swimming'] as const) {
        handlers[id] = async () => { if (calendarError) throw new RuleDeferredError(); if (historyError) throw new Error('来源未确认'); outlookPending.push(id); };
      }
      for (const id of config.removed ?? []) delete handlers[id];
      const run = await executeRuleGraph(config, options.scope, handlers, { save: false, afterRule: async (id, success) => {
        if (id === 'exercise' && success && handlers[id] && firstTrainingRun) {
          const completedToday = matchCompletedOccurrences(tasks, state.history.filter(t => t.status === 2
            && calendarDateInTimeZone(t.completedTime, 'Asia/Shanghai') === today));
          trainingRevealIds = draft.values().filter(task => trainingDates.get(task.id) === today
            && routineTaskDate(task) === today && pending(task) && !excluded.has(task.id)
            && !abandonedToday.has(task.id) && !completedToday(task)).map(task => task.id);
          draft.revealPlannedTraining(trainingRevealIds);
          for (const taskId of trainingRevealIds) {
            visibilityOwners[taskId] = 'exercise'; visibilityDecisions.set(taskId, false);
          }
        }
        if (success || !handlers[id]) return;
        // A failed higher rule still owns its applicable field. Lower proposals
        // cannot silently stand in for an unavailable result.
        const candidates = draft.values().filter(pending);
        const applies = (task: TickTickTask) => id === 'exercise' || id === 'exercise-rollover' ? isExerciseTask(task)
          : id === 'swimming' ? taggedSwimming(task) || (fullSwimming && avoidsSwimmingPeriod(task))
          : id === 'vehicle-pickup' ? isElectricVehiclePickup(task) || task.title === '电动车充电'
          : id === 'moving-date' || id === 'template-content' ? Boolean(task.parentId) || task.title.includes('搬家-')
          : id.startsWith('laundry') ? isLaundryTask(task) : id === 'hair-follow' ? followsHairWash(task)
          : id === 'always-today' ? (task.tags ?? []).includes('always-today')
          : id === 'scene-date' || id === 'repeat-date' || id === 'scene-eligibility' ? hasTaskLocation(task, calendarState)
          : id === 'sprays' ? /香香喷雾|除螨喷雾/.test(task.title)
          : id === 'minimum-interval' ? (task.tags ?? []).includes('at-least')
          : ['oldest', 'urgency'].includes(id) ? (task.priority ?? 0) <= 1 && !(task.tags ?? []).some(t => ['routine', '不关我事'].includes(t))
          : id === 'daily-plan' ? ((task.priority ?? 0) <= 1 || (task.priority ?? 0) === 3) && !(task.tags ?? []).some(t => ['routine', '不关我事'].includes(t))
          : id === 'important' ? (task.priority ?? 0) !== 5 && !(task.tags ?? []).some(t => ['routine', '不关我事'].includes(t))
          : false;
        if (visibilityRules.includes(id)) {
          draft.protect(id, candidates.filter(task => id === 'visibility-location' && locationUnavailable() ? needsLocation(task)
            : visibilityDecision(id, task, { now, timeZone: connection.timeZone || 'Asia/Shanghai', ...visibility }) !== null).map(t => t.id), 'hidden');
        } else draft.protect(id, candidates.filter(applies).map(t => t.id));
      } });
      run.calendar = { state: calendarError ? 'unavailable' : calendarEvidence ? 'fresh' : 'saved', checkedAt: calendarCheckedAt,
        ...(calendarEvidence?.provider ? { provider: calendarEvidence.provider } : {}) };
      if (options.scope !== 'visibility' && !sleeping && run.results.some(result => result.id.startsWith('calendar-') && handlers[result.id] && result.status !== 'success')) {
        for (const result of run.results) if (result.status === 'success' && (calendarDependent.has(result.id)
          || calendarEvidence && locationDependent.has(result.id) || result.id.startsWith('outlook-'))) {
          result.status = 'skipped'; result.reason = '日历场景结果未确认，保留原排期';
        }
      }
      // Field dependencies are resolved against final proposals, before any write.
      // This refresh does not change precedence or accept an unsuccessful node.
      if (run.results.find(r => r.id === 'hair-follow')?.status === 'success') {
        try { await withActiveRule('hair-follow', handlers['hair-follow']!); }
        catch { const result = run.results.find(r => r.id === 'hair-follow')!; result.status = 'failed'; result.reason = '洗头来源日期未确认'; }
      }
      const propagate = () => {
        for (const id of config.order) {
          const result = run.results.find(r => r.id === id)!;
          const blockers = (config.predecessors[id] ?? []).map(parent => run.results.find(r => r.id === parent)!)
            .filter(previous => previous.status !== 'success' || previous.deferred);
          if (blockers.length && (result.status === 'success' || result.reason === WAITING_FOR_DATE_DEPENDENCY)) {
            result.status = 'skipped';
            result.reason = blockers.every(waitsForDate) ? WAITING_FOR_DATE_DEPENDENCY : '前序执行或写入未完成';
          }
        }
      };
      const deferDates = (result: SchedulingRuleResult, ids: ReadonlySet<string>) => {
        if (!ids.size) return;
        for (const id of ids) heldDates.add(id);
        draft.preserveFields(ids, 'date');
        result.deferred = (result.deferred ?? 0) + ids.size;
        result.reason = WAITING_FOR_DATE;
      };
      const allowed = (id: SchedulingRuleId) => run.results.find(r => r.id === id)?.status === 'success';
      propagate();
      // Washing followers still need a day in their own city/scene. Resolve
      // the intersection after all date proposals, including in hourly runs.
      const locationResult = run.results.find(r => r.id === 'scene-date');
      if (locationResult && handlers['scene-date'] && !config.removed?.includes('scene-date') && !config.removed?.includes('hair-follow')) {
        const completedToday = matchCompletedOccurrences(tasks, state.history.filter(record =>
          calendarDateInTimeZone(record.completedTime, 'Asia/Shanghai') === today));
        const followers = draft.values().filter(t => pending(t) && followsHairWash(t) && hasTaskLocation(t, calendarState)
          && !excluded.has(t.id) && !abandonedToday.has(t.id) && !completedToday(t) && !isAlwaysTodayTask(t));
        draft.requireRule('scene-date', followers.map(t => t.id));
        if (followers.length && allowed('scene-date')) {
          const flexible = new Set<SchedulingRuleId>(['scene-date', 'hair-follow', 'swimming', 'exercise', 'exercise-rollover', 'repeat-date']
            .filter(id => allowed(id as SchedulingRuleId)) as SchedulingRuleId[]);
          const branch = draft.branch('scene-date', flexible);
          try {
            if (!visibility.locations) throw new RuleDeferredError('boncal 地点未确认，保留原安排');
            const schedule = readHairWashSchedule(draft.values());
            const swimEnabled = !config.removed?.includes('swimming');
            const needsSwimming = swimEnabled && followers.some(avoidsSwimmingPeriod);
            if (needsSwimming && periodError) throw new Error('经期来源暂不可用');
            const swimming = needsSwimming ? await getSwimmingCycle() : undefined;
            for (const task of followers) {
              for (const id of ['hair-follow', ...(avoidsSwimmingPeriod(task) && swimEnabled ? ['swimming'] : [])] as SchedulingRuleId[]) {
                const result = run.results.find(r => r.id === id);
                if (handlers[id] && result?.status !== 'success') throw new Error('洗头或游泳日期来源未确认');
              }
              const owner = draft.dateOwner(task.id);
              if (owner && !flexible.has(owner)) continue;
              if (routineRecurrence(task.repeatFlag) === 'unknown') continue;
              const original = tasks.find(t => t.id === task.id);
              const from = [today, routineTaskDate(task), original && routineTaskDate(original)].filter((d): d is string => Boolean(d)).sort().at(-1)!;
              const date = hairWashLocationDate(task, schedule, from, calendarState, avoidsSwimmingPeriod(task) ? swimming : undefined);
              if (!date) {
                if (!schedule?.scheduledDate) throw new Error('洗头来源日期未确认');
                heldLocationDates.add(task.id);
                continue;
              }
              await branch.api.updateTask(task.id, routineTaskPayload(task, date));
            }
            const changes = branch.accept();
            locationResult.matched += changes.matched;
            locationResult.conflicts = [...locationResult.conflicts ?? [], ...changes.conflicts ?? []];
          } catch (error) {
            branch.reject(); locationResult.status = 'failed'; locationResult.reason = schedulingRuleFailureReason(error); propagate();
          }
        }
      }
      if (locationResult?.status === 'success') deferDates(locationResult, heldLocationDates);
      const sprayResult = run.results.find(r => r.id === 'sprays');
      if (sprayResult && handlers.sprays && !config.removed?.includes('sprays')) {
        const values = draft.values(), sprays = values.filter(t => pending(t) && sprayKind(t) && !excluded.has(t.id));
        draft.requireRule('sprays', sprays.map(t => t.id));
        if (sprays.length && allowed('sprays')) {
          // These rules specify an eligible date/lower bound, not an exact-day
          // appointment. A later eligible spray day satisfies both constraints.
          const flexible = new Set<SchedulingRuleId>(['scene-date', 'repeat-date', 'daily-plan', 'always-today'].filter(id => allowed(id as SchedulingRuleId)) as SchedulingRuleId[]);
          const branch = draft.branch('sprays', flexible);
          try {
            if (!visibility.locations && sprays.some(needsLocation)) throw new RuleDeferredError('boncal 地点未确认，保留原安排');
            const completedToday = matchCompletedOccurrences(values, state.history.filter(record =>
              calendarDateInTimeZone(record.completedTime, 'Asia/Shanghai') === today));
            const movable = new Set(sprays.filter(t => !abandonedToday.has(t.id) && !completedToday(t)
              && routineRecurrence(t.repeatFlag) !== 'unknown'
              && (!draft.dateOwner(t.id) || flexible.has(draft.dateOwner(t.id)!))).map(t => t.id));
            const dates = new Map<string, string>();
            const resolved = separateTickTickSprays({ tasks: values, dates, history: state.history, calendarState, today, now,
              excludedTaskIds: excluded, movableTaskIds: movable,
              nextEligibleDate: (task, from) => isAlwaysTodayTask(task) || allowed('scene-date') || allowed('scene-eligibility')
                ? nextTaskLocationDate(task, calendarState, from, fixedRepeatWeekdays(task.repeatFlag)) : from });
            for (const [id, date] of dates) await branch.api.updateTask(id, routineTaskPayload(values.find(t => t.id === id)!, date));
            const changes = branch.accept();
            Object.assign(sprayResult, changes, { matched: resolved.size });
          } catch (error) {
            branch.reject();
            if (error instanceof SprayDatesUnavailable) deferDates(sprayResult, new Set(sprays.map(t => t.id)));
            else { sprayResult.status = 'failed'; sprayResult.reason = schedulingRuleFailureReason(error); }
            propagate();
          }
        }
      }
      // Vehicle duration and pickup consume the final charging date. Refinement
      // preserves that date and keeps its source rule as a write dependency.
      const vehicleResult = run.results.find(r => r.id === 'vehicle-pickup');
      if (vehicleResult && handlers['vehicle-pickup'] && allowed('vehicle-pickup')) {
        const vehicles = draft.values().filter(t => pending(t) && (isElectricVehiclePickup(t) || t.title === '电动车充电'));
        draft.requireRule('vehicle-pickup', vehicles.map(t => t.id));
        const branch = draft.branch('vehicle-pickup', new Set(config.order.filter(allowed)));
        try {
          if (!visibility.locations && vehicles.some(needsLocation)) throw new RuleDeferredError('boncal 地点未确认，保留原安排');
          if (vehicles.some(t => draft.dateOwner(t.id) && !allowed(draft.dateOwner(t.id)!))) throw new Error('充电日期未确认');
          await syncElectricVehiclePickup(branch.api, { tasks: draft.values(), history: state.history,
            excludedTaskIds: new Set([...excluded, ...abandonedToday]), ticktickConnectionId: connectionId, today, now, calendarState, mode: 'tasks',
            canCreate: async task => !(await readAbandonedTodayTaskIds(api,
              [{ ...task, status: 0, completedTime: undefined, repeatFlag: task.repeatFlag || 'RRULE:FREQ=DAILY' }], today, now)).has(task.id),
          });
          Object.assign(vehicleResult, branch.accept());
        } catch (error) {
          branch.reject(); vehicleResult.status = 'failed'; vehicleResult.reason = schedulingRuleFailureReason(error); propagate();
        }
      }
      // A location, recurrence or always-today proposal can land inside a
      // period even if the saved date was safe. Resolve before visibility and Outlook.
      const swimResult = run.results.find(r => r.id === 'swimming');
      if (swimResult && handlers.swimming) {
        const values = draft.values();
        const completedToday = matchCompletedOccurrences(tasks, state.history.filter(record =>
          calendarDateInTimeZone(record.completedTime, 'Asia/Shanghai') === today));
        const tagged = values.filter(taggedSwimming);
        const protectedIds = new Set(tagged.filter(completedToday).map(t => t.id));
        draft.preserveFields(protectedIds, 'date');
        const ids = new Set(tagged.filter(t => !protectedIds.has(t.id)).map(t => t.id));
        draft.requireRule('swimming', ids);
        if (ids.size && allowed('swimming')) {
          const branch = draft.branch('swimming', new Set(config.order.filter(allowed)));
          try {
            const { cycle, periods } = await getSwimmingCycle();
            const deferred = new Set<string>();
            await postponeSwimmingTasks(branch.api, values, today, cycle, periods, {
              calendarState, periodOnly: !fullSwimming, deferred, include: task => ids.has(task.id),
            });
            const changes = branch.accept();
            swimResult.matched += ids.size;
            swimResult.conflicts = [...swimResult.conflicts ?? [], ...changes.conflicts];
            if (deferred.size) {
              deferDates(swimResult, deferred);
              propagate();
            }
          } catch (error) {
            branch.reject(); swimResult.status = 'failed'; swimResult.reason = schedulingRuleFailureReason(error); propagate();
          }
        }
      }
      draft.preserveFields(heldDates, 'date');
      propagate();
      const refreshedVisibility = new Set(visibilityRules.filter(id => run.results.find(r => r.id === id)?.status === 'success'));
      // Apply after date alignment so earlier occurrences can still advance.
      // Location and sleep releases must also respect the single visible slot.
      if (refreshedVisibility.has('visibility-timed') && !config.removed?.includes('latest-eye-drops')
        && (options.scope === 'visibility' || allowed('latest-eye-drops'))) {
        const context = { now, timeZone: connection.timeZone || 'Asia/Shanghai', ...visibility };
        const eligible = draft.values().filter(t => isEyeDrops(t) && !protectedDates.has(t.id)
          && !excluded.has(t.id) && !budgetHidden[t.id] && !heldDates.has(t.id)
          && (!needsLocation(t) || (!locationUnavailable() && taskLocationAllowed(t, calendarState, today))));
        visibility.eyeDropHolds = timedEyeDropHolds(eligible, today, context, enabledVisibility);
      }
      draft.releaseVisibilityOwners(refreshedVisibility);
      for (const id of refreshedVisibility) {
        for (const taskId of Object.keys(visibilityOwners)) if (visibilityOwners[taskId] === id) {
          delete visibilityOwners[taskId]; visibilityDecisions.delete(taskId);
        }
      }
      for (const id of config.order.filter(id => visibilityRules.includes(id))) if (run.results.find(r => r.id === id)?.status === 'success') {
        const refreshed = await withActiveRule(id, handlers[id]!);
        Object.assign(run.results.find(r => r.id === id)!, refreshed);
      }
      // Removing a city tag releases only a tag previously owned by this system.
      if (visibility.locations && run.results.find(r => r.id === 'visibility-location')?.status === 'success') {
        const cleanup = draft.branch('visibility-location');
        for (const task of draft.values()) if (previousOwned[task.id] === 'visibility-location' && !budgetHidden[task.id] && !visibilityOwners[task.id] && pending(task)
          && !taskLocationUnavailable(task, calendarState, today)) {
          await cleanup.api.updateTask(task.id, { ...task, tags: withHiddenTag(task.tags, false) });
        }
        cleanup.accept();
      }
      // Persist ownership before mutation so an interrupted tag write is recoverable.
      if (!options.specialty) await kv.set(sleepTagStateKey(connection.projectId), journal);
      // Check both dates: the rotation can defer an existing today task, while a
      // subsequent scene rule can bring an unselected backlog task into today.
      let nextBudgetHidden: Record<string, string> | undefined;
      if (overBudget && allowed('daily-plan') && visibility.locations) {
        const branch = draft.branch('daily-plan');
        const dueToday = new Set(tasks.filter(t => routineTaskDate(t) === today).map(t => t.id));
        nextBudgetHidden = {};
        for (const task of draft.values().filter(pending)) {
          const keep = overBudget.has(task.id) && (dueToday.has(task.id)
            || routineTaskDate(task) === today || sceneTodayOverBudget.has(task.id) || budgetHidden[task.id] === today);
          if (keep) nextBudgetHidden[task.id] = today;
          if (!keep && !budgetHidden[task.id]) continue;
          const hidden = keep || Boolean(visibilityDecisions.get(task.id));
          if (hidden !== hasHiddenTag(task)) await branch.api.updateTask(task.id, { tags: withHiddenTag(task.tags, hidden) });
        }
        const changes = branch.accept();
        const report = run.results.find(r => r.id === 'daily-plan')!;
        report.matched += changes.matched;
        report.conflicts = [...report.conflicts ?? [], ...changes.conflicts];
        for (const conflict of changes.conflicts) if (conflict.field === 'hidden') delete nextBudgetHidden[conflict.taskId];
      }
      // Validate/publish the calendar before committing tasks. A later subscription
      // refresh must not erase the trace of task writes already confirmed below.
      if ((await readBonCalInputs()).revision !== bonCalInput.revision) throw new Error('日历已更新，请重新运行 Orchestrate');
      if (outlookSnapshot?.connected && ['calendar-travel', 'calendar-home', 'calendar-intern', 'calendar-manual'].every(id => allowed(id as SchedulingRuleId))) {
        try {
          await saveOutlookSnapshot(outlookSnapshot.connection, outlookSnapshot.snapshot, outlookSnapshot.policy, outlookSnapshot.requestedAt);
        } catch {
          run.calendar.state = 'unavailable';
          await kv.set(OUTLOOK_READ_STATUS_KEY, { connectionId: outlookSnapshot.connection.id,
            error: '日历保存未确认，保留原安排' });
          for (const [id, taskIds] of locationUses) {
            draft.preserveFields(taskIds, visibilityRules.includes(id) ? 'hidden' : 'date');
            const result = run.results.find(r => r.id === id)!;
            result.deferred = (result.deferred ?? 0) + taskIds.size;
            result.reason = '日历保存未确认，保留受影响安排';
            for (const taskId of taskIds) { delete visibilityOwners[taskId]; visibilityDecisions.delete(taskId); }
          }
          for (const result of run.results) if (handlers[result.id] && result.status === 'success'
            && (result.id.startsWith('calendar-') || result.id.startsWith('outlook-') || calendarDependent.has(result.id) || locationDependent.has(result.id))) {
            result.status = result.id.startsWith('calendar-') ? 'failed' : 'skipped';
            result.reason = '日历保存未确认，保留原安排';
          }
          console.warn('[scheduling-calendar-save-failure]', '日历保存未确认，保留原安排');
          propagate();
        }
      }
      let updated: number;
      let uncertainWrite = false;
      try {
        updated = await draft.commit({ order: config.order, allowed,
          beforeUpdate: async task => {
            if (!nextBudgetHidden?.[task.id] || budgetHidden[task.id] || !allowed('daily-plan') || !hasHiddenTag(task)) return;
            // Record ownership after the concurrency check and before the external
            // write so a partial run or an unknown response can be reconciled.
            budgetHidden[task.id] = today;
            await kv.set(budgetHiddenKey, budgetHidden);
          },
          failed: (ids, error) => {
            uncertainWrite = true;
            for (const id of ids) {
              const result = run.results.find(r => r.id === id)!;
              result.status = 'failed'; result.reason = ruleTaskFailureReason(error);
            }
            propagate();
          },
          afterRule: async id => {
            if (!outlookPending.includes(id) || !allowed(id)) return;
            const result = run.results.find(r => r.id === id)!;
            if (id === 'outlook-swimming' && !allowed('swimming')) {
              result.status = 'skipped'; result.reason = '游泳排期尚未确认'; propagate(); return;
            }
            const relevant = draft.values().filter(t => pending(t) && !excluded.has(t.id) && (id === 'outlook-laundry' ? isLaundryTask(t)
              : id === 'outlook-pickup' ? isElectricVehiclePickup(t)
              : id === 'outlook-swimming' ? !abandonedToday.has(t.id) && swimmingEventPlan(t, today, calendarState)
              : t.title.normalize('NFKC').trim() === (id === 'outlook-hair' ? '洗头' : '电动车充电')));
            if (id === 'outlook-swimming') result.matched = relevant.length;
            if (relevant.some(t => !draft.datesConfirmed(t.id))) {
              result.status = 'skipped'; result.reason = '待办最终日期尚未确认，请将相应日期规则设为前序'; propagate(); return;
            }
            const confirmedTasks = draft.committedValues();
            const effectOptions = { tasks: confirmedTasks, history: state.history, excludedTaskIds: new Set([...excluded].map(taskId => draft.resolveIds(taskId))), ticktickConnectionId: connectionId, today };
            try {
              let effects: { created?: number; updated?: number };
              const writeConnection = await kv.get<{ calendarId?: string }>(OUTLOOK_WRITE_KEY);
              if (!writeConnection?.calendarId && relevant.some(task => id === 'outlook-swimming'
                || !task.tags?.includes('不关我事') && (routineTaskDate(task) ?? '') >= today)) throw new Error('Outlook 写入日历未连接');
              if (id === 'outlook-charging') effects = await syncChargingOutlook(api, effectOptions);
              else if (id === 'outlook-hair') effects = await syncHairWashOutlook(api, effectOptions);
              else if (id === 'outlook-swimming') effects = await syncSwimmingOutlook(api, { ...effectOptions, calendarState, now,
                excludedTaskIds: new Set([...effectOptions.excludedTaskIds, ...abandonedToday]) });
              else if (id === 'outlook-pickup') {
                const pickup = await syncElectricVehiclePickup(api, { ...effectOptions, mode: 'outlook' });
                effects = pickup.outlook ?? {};
              }
              else {
                const laundryTasks = confirmedTasks.filter(t => isLaundryTask(t) && !excluded.has(t.id));
                effects = await syncLaundryOutlook(api, { ...effectOptions, managedTaskIds: new Set(laundryTasks.map(t => t.id)), configState, calendarState,
                  plannedDates: Object.fromEntries(laundryTasks.map(t => [t.id, routineTaskDate(t)])) });
              }
              if ('error' in effects && effects.error) throw new Error('Outlook 写入未确认');
              result.updated = (effects.created ?? 0) + (effects.updated ?? 0);
            } catch { uncertainWrite = true; result.status = 'failed'; result.reason = 'Outlook 写入未确认'; propagate(); }
          },
        });
      } catch (error) {
        for (const result of run.results) if (result.status === 'success' && result.matched) {
          result.status = 'failed'; result.reason = '写入未确认，请刷新后再次运行 Orchestrate';
        }
        await saveRun(run); throw error;
      }
      for (const result of run.results) result.updated += draft.writeCounts.get(result.id) ?? 0;
      if (trainingRevealIds && allowed('exercise')) {
        const confirmed = new Map(draft.committedValues().map(task => [task.id, task]));
        if (trainingRevealIds.every(id => {
          const task = confirmed.get(id);
          return task && pending(task) && routineTaskDate(task) === today && !hasHiddenTag(task) && draft.datesConfirmed(id);
        })) {
          for (const id of trainingRevealIds) {
            delete previousOwned[id]; delete journal[id];
            if (nextBudgetHidden) delete nextBudgetHidden[id];
          }
          await kv.set(trainingRevealKey, today);
        }
      }
      // A compact, content-free confirmation for formerly skipped reopened tasks.
      // Report only changed dates that the shared writer has read back successfully.
      if (allowed('always-today')) {
        const confirmed = new Map(draft.committedValues().map(task => [task.id, task]));
        for (const original of tasks.filter(task => task.completedTime && task.status === 0 && isAlwaysTodayTask(task))) {
          const savedTask = confirmed.get(original.id);
          if (!savedTask || routineTaskDate(original) === routineTaskDate(savedTask) || !draft.datesConfirmed(savedTask.id)) continue;
          console.info('[ticktick-reopened-date]', JSON.stringify({
            titleHash: createHash('sha256').update(original.title).digest('hex').slice(0, 16),
            date: routineTaskDate(savedTask), scope: options.scope, verified: true,
          }));
        }
      }
      if (nextBudgetHidden && allowed('daily-plan') && JSON.stringify(nextBudgetHidden) !== JSON.stringify(budgetHidden)) {
        await kv.set(budgetHiddenKey, nextBudgetHidden);
      }
      for (const [id, owner] of Object.entries(visibilityOwners)) {
        if (!allowed(owner)) continue;
        if (!visibilityDecisions.get(id)) delete previousOwned[id]; else previousOwned[id] = owner;
      }
      await kv.set(managedVisibilityKey, previousOwned);
      if (legacyOwned && allowed('visibility-location')) await kv.set('ticktick:location-hidden:v1', {});
      if (!sleepWindow(now).hidden && allowed('visibility-sleep')) {
        const held = Object.fromEntries(Object.entries(journal).filter(([id]) => draft.committedValues().some(t => t.id === id && hasHiddenTag(t))));
        await kv.set(sleepTagStateKey(connection.projectId), held);
      }
      if (allowed('daily-plan') && state.briefing && state.summary) {
        const actual = new Map(draft.committedValues().map(task => [task.id, task]));
        const selected = state.briefing.selected.filter(item => {
          const task = actual.get(item.id), date = task && routineTaskDate(task);
          return task && pending(task) && !hasHiddenTag(task) && date && date <= today;
        });
        state.briefing.selected = selected;
        state.summary = { ...state.summary, todayCount: selected.length, plannedMinutes: selected.reduce((sum, task) => sum + task.minutes, 0) };
      }
      if (!allowed('daily-plan')) {
        state.summary = saved?.connectionId === connectionId ? saved.summary : undefined;
        state.briefing = saved?.connectionId === connectionId ? saved.briefing : undefined;
      }
      const trainingResult = run.results.find(result => result.id === 'exercise');
      const confirmedTasks = draft.committedValues();
      if (maintainsDates && (state.eyeDropSkips || eyeTargets.size)) {
        const stamps = confirmedTasks.filter(task => isEyeDrops(task) && !draft.unverifiedTaskIds().has(task.id)
          && (skippedEyes.has(eyeDropStamp(task)) || (draft.datesConfirmed(task.id) && eyeTargets.get(task.id) === eyeDropStamp(task))))
          .map(eyeDropStamp);
        state.eyeDropSkips = stamps.length ? { day: today, stamps } : undefined;
      }
      if (options.scope === 'full' && allowed('exercise') && !historyError
        && confirmedTasks.some(task => isExerciseTask(task) || isHairWashSource(task))) {
        try {
          const { syncTrainingSource } = await import('./_lifeTraining.js');
          await syncTrainingSource(Number(today.slice(0, 4)), { lockHeld: true, api,
            confirmed: { tasks: confirmedTasks, history: state, skipped: { date: today, ids: abandonedToday } } });
        } catch (error) {
          if (trainingResult) {
            trainingResult.status = 'failed'; trainingResult.reason = schedulingRuleFailureReason(error);
            console.warn('[scheduling-training-publish]', trainingResult.reason);
          }
        }
      }
      if (state.briefing && !historyError && allowed('daily-plan')) state.briefing.rules = run;
      if (!historyError && maintainsDates) {
        if (state.briefing && allowed('daily-plan')) {
          state.briefing.saveSeq = await kv.incr(PLAN_SAVE_SEQ_KEY);
          await kv.set(DAILY_PLAN_KEY, state);
          if (state.briefing.date) await kv.set(dailyPlanHistoryKey(state.briefing.date), { connectionId, briefing: state.briefing }, { ex: 8 * 86400 });
        } else if (!state.briefing) {
          await kv.set(DAILY_PLAN_KEY, state);
        } else {
          // 已有旧简报但本轮跳过每日排期（如日历故障）：刷新后的 history/historyThrough 仍要落库——
          // BonFit 同步读 historyThrough 判定刷新窗口（_lifeTraining.ts）；旧简报与保存序号保持不变，
          // 旧简报的历史条目不重写。
          await kv.set(DAILY_PLAN_KEY, state);
        }
        // 跳过每日排期时保留原简报与序号，不把旧简报当成新排期保存。
      }
      await saveRun(run);
      const incomplete = run.results.filter(result => handlers[result.id] && (result.status !== 'success' || result.deferred));
      const complete = incomplete.length === 0;
      // The next hourly job already includes the morning weather check. A missing
      // forecast alone must not invalidate the rest of today's full sync.
      const retryable = incomplete.filter(result => !waitsForDate(result));
      const rainOnly = !uncertainWrite && !sleeping && retryable.length === 1 && retryable[0].id === 'rain-reminder'
        && retryable[0].status === 'failed' && retryable[0].reason === '当天降雨预报未确认';
      if (options.scope === 'full' && !sleeping) await kv.set('ticktick:daily-special-success:v1',
        retryable.length === 0 || rainOnly ? { date: today, connectionId } : null);
      const aggregate = (id: SchedulingRuleId) => {
        const result = run.results.find(r => r.id === id)!;
        return { matched: result.matched, updated: result.updated };
      };
      // C.1（补测缺口 2）：回执身份按执行后确认状态核对——可见性规则会在本轮内改写
      // 隐藏标签（含执行中给任务加 hidden）；draft.commit 后已逐任务从上游回读验证，
      // committedValues 即执行后确认状态。不再采用执行前读取的 tasks，避免回执带出
      // 执行前可见、执行中已被规则隐藏的旧身份。写入/回读验证失败的任务（如单条回读
      // 503，committed 保留执行前初值、与上游可能不一致）属未核实——从回执可见集合
      // 排除（只记录、不重放写入）；无法确认时保留数字、去掉身份。
      const unverified = draft.unverifiedTaskIds();
      const liveVisibleKeys = new Set(draft.committedValues()
        .filter(task => !hasHiddenTag(task) && !unverified.has(task.id))
        .map(task => `${task.projectId}:${task.id}`));
      return { busy: false, connected: true, updated, alwaysToday: aggregate('always-today'), timedTasks: aggregate('visibility-timed'), dailyPlan: state.summary, details: state.briefing ? projectRestrictedPlan(state.briefing, liveVisibleKeys) : state.briefing, rules: run,
        ...(sleeping ? { skipped: 'sleep-window' } : {}),
        rulesComplete: complete, partial: !complete && run.results.some(result => result.status === 'success'),
        reconcile: retryable.length > 0 && !rainOnly && !uncertainWrite && !sleeping,
        ...(rainOnly ? { rainRetry: run.generatedAt } : {}),
        ...(!complete ? { error: '部分规则未完成，请查看规则状态' } : {}) };
    });
  } catch (error) {
    if (activeConfig && !hasRunTrace) await saveRun({ version: activeConfig.version, scope: options.scope,
      generatedAt: new Date().toISOString(), order: activeConfig.order, groups: activeConfig.groups, names: activeConfig.names,
      results: activeConfig.order.map(id => ({ id, status: 'skipped', matched: 0, updated: 0, reason: '本轮数据读取未完成，未执行规则' })),
    }).catch(() => undefined);
    throw error;
  } finally { if (!options.lockHeld) await releaseTickTickLock(lock); }
}
