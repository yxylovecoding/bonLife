import { nativeKind, nativeDate, nativeQuery, planNativeEdit, writeNativeEdit, verifyNativeEdit, type NativeEdit } from './_bonLifeNative.js';
import { createHash, randomUUID } from 'node:crypto';
import { kv as accountKv } from './_accountKv.js';
import { authorizeAccountScope, runAccountRequest } from './_accountScope.js';
import { kv as rawKv } from './_storage.js';
import {
  accountBindKey, bindingAuthVersion, bindingModules, bindingSubject, bonlifePreviewKey,
  canonicalWxUin, CLEAR_PENDING_OP, CONSUME_SITE_BIND, isBonAccountId, readSiteBindCode, SITE_SCOPE, siteBindCodeKey,
  ACK_BONLIFE_PENDING, REGISTER_BONLIFE_PENDING,
  UPDATE_BONLIFE_PREVIEW, wxBindKey, type WxBinding,
} from './_bonfitBind.js';
import type { BonfitAgentAuth } from './_bonfitAgentAuth.js';
import { proofShapeIsValid, verifyPersonalConfirmation } from './_personalConfirmation.js';
import { isFitEdit, planFitEdit, readFitRows, verifyFitEdit, writeFitEdit } from './_bonLifeFit.js';
import { queryBonfit, readBonfitProjectNames } from './_bonfitTraining.js';
import {
  calendarDateInTimeZone, decryptTickTickToken, readAllTickTickTasks, routineTaskDate, routineTaskPayload,
  strictCalendarDateInTimeZone,
  TICKTICK_CONNECTION_KEY, TickTickOpenApiClient,
  type TickTickApi, type TickTickConnection, type TickTickTask,
} from './_ticktickTrips.js';
import { isPendingTickTickTask } from './_ticktickTaskState.js';
import {
  DAILY_PLAN_KEY, DAILY_PLAN_SETTINGS_KEY, PLAN_SAVE_SEQ_KEY, estimateTaskMinutes, planTickTickDay,
  type DailyPlanState, type DailyPlanSummary,
} from './_ticktickDailyPlan.js';
import { availabilityProfile } from './_dailyAvailability.js';
import { dailyPlanHistoryKey, projectRestrictedPlan, readTickTickPlanDetails, readTickTickPlanDetailsFor } from './_ticktickPlanDetails.js';
import { hasHiddenTag } from './_ticktickHiddenTag.js';
import { timedTaskHidden } from './_ticktickNightRoutine.js';
import { OUTLOOK_CONNECTION_KEY, OUTLOOK_READ_STATUS_KEY, readBonCalInputs } from './_bonCal/repository.js';
import { resolveCalendarState } from '../src/boncal/daily.js';
import { isCalendarDate, type OutlookAvailability } from '../src/boncal/events.js';
import { readBonLifeCalendarMonth, readBonLifeCalendarWeather } from './_bonLifeCalendar.js';
import { readWellDaySummary } from './_bonLifeWellDay.js';
import {
  FIVE_MODULES, isFiveModule, isRecordDate, resourceLabel, resourceSpec, validateDraft,
  readRecords, findRecord, writeRecord, newRevision, publicRecord,
  type FiveModule, type Operation, type StoredRecord,
} from './_bonLifeRecords.js';
import { readLedgerState, ledgerRecordsFromState, ledgerHasValidDetails, ledgerMonthlyHasTotals, ledgerScopeHasGaps } from './_bonLifeLedger.js';
import { SCHEDULING_RULES, activeRuleOrder, ruleTitle, type SchedulingRun } from '../src/utils/schedulingRules.js';
import { readSchedulingRules, RULE_RUN_KEY, PLAN_RUN_KEY } from './_schedulingRules.js';
import { readOrchestrateProgress } from './_orchestrateProgress.js';
import { buildTodayBriefing, buildTrainingBriefing } from './_dailyBriefing.js';
import { readTrainingSource } from './_lifeTraining.js';
import { readSwimmingCycle } from './_lifeSwimming.js';
// 心情（TEA-14557 fd932284）接入网页原数据：bonlife:entries:v1:${年} 哈希 mood:日期 字段，
// 写入经 SAVE_WELL（写一次回执＋逐版本核对），与网页 save-well 同一脚本、同一账号隔离 KV。
import { entriesKey, LIFE_SYMPTOM_ENTRIES_KEY } from './_bonLife.js';
import { SAVE_WELL } from './_lifeWell.js';
import { verifiedTodoReceipt } from './_bonLifeReceiptProof.js';
import type { WellDay } from '../src/utils/lifeWell.js';
import type { DailyBriefing } from '../src/utils/dailyBriefing.js';
import type { TickTickPlanDetails } from '../src/utils/tickTickPlanDetails.js';
import { doneWeekDates, doneWeekMonths, doneWeekNumber, groupDoneWeek } from '../src/utils/lifeDone.js';
import { readDoneMonth } from './_lifeDone.js';

export const BONLIFE_PREVIEW_TTL_SECONDS = 600;
// 重排预留的最早起点＝当前时间＋确认余量，保证预留时段开始前用户来得及查看并确认。
const ORCHE_RESERVE_CONFIRM_MARGIN_MS = 60_000;
const OPERATION_RETAIN_SECONDS = 7 * 86_400;
const PREVIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODULE_NAMES: Record<string, string> = {
  log: 'BonLog', fit: 'BonFit', cal: 'BonCal', well: 'BonWell', done: 'DoneList',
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

export interface OrcheSlot { start: string; end: string }
export interface OrcheChange {
  id: string; title: string; source: 'ticktick' | 'outlook';
  before: OrcheSlot | null; after: OrcheSlot | null;
}
export interface OrcheUnplaced { id: string; title: string; reason: 'no_capacity' | 'conflict' | 'rule' }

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
  retainUntil?: number;
  result?: Record<string, unknown>;
  reserve?: { minutes: number; date: string; start?: number | null; end?: number | null };
  trialChanges?: OrcheChange[];
  unfitted?: OrcheUnplaced[];
  canCommit?: boolean;
  webReadback?: 'verified' | 'pending' | 'mismatch';
  snapshot?: string;
}

// 导出供隔离测试 harness 定位绑定预览快照（D.1 第 2 步默认拒绝的测试注入）。
export const bindPreviewKey = (id: string) => `auth:bonlife-bind-preview:v1:${id}`;
const pendingOpKey = (bindingId: string) => `auth:bonlife-pending-op:v1:${bindingId}`;
const pendingOpsKey = (bindingId: string) => `auth:bonlife-pending-ops:v1:${bindingId}`;
const receiptKey = (bindingId: string, previewId: string) => `auth:bonlife-receipt:v1:${bindingId}:${previewId}`;
interface PendingReference { previewId: string; module: 'orche' | 'done' | FiveModule; action: string; retainUntil: number }
const iso = (now = Date.now()) => new Date(now).toISOString();
const codeOf = (value: unknown) => Array.isArray(value) ? Number(value[0]) : typeof value === 'number' ? value : Number.NaN;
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
  const permissions: Record<string, { read: boolean; write: boolean }> = {
    fit: permission('fit'), well: permission('well'), bills: permission('bills'),
    clothes: permission('clothes'), log: permission('log'),
    done: permission('done'), orche: permission('orche'),
  };
  // Only bindings that explicitly authorize BonCal expose calendar/weather permission.
  if (scope.modules.includes('cal')) permissions.cal = { read: true, write: false };
  return permissions;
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

// 一木只读（TEA-14558 首审修正）：旧收支流水卡（bills·transaction）的恢复、确认、
// 取消与结果回读统一拦截——status 不重挂、不回传卡片内容或内部快照、不写回核实结论；
// 其余模块（含 bills 其他资源与 log/well/fit/clothes）的合法操作不受影响。
function isYimuReadonlyCard(preview: ActionPreview): boolean {
  return preview.module === 'bills' && String(preview.changes?.resource ?? '') === 'transaction';
}

// TEA-14558 正式候选（军师终审阻点 3）：五模块通用记录接口尚未接回原网页真源——
// 独立记录表（bonlife:records:v1:*）的查询、预览、提交、取消、回读在服务端统一关闭，
// 旧预览同样拦截；一木流水（bills·transaction）查询保留只读接回，Orche/done/cal 等
// 既有能力不受影响。接回完成后按类别解除关闭。
// 心情（well·mood）按 TEA-14557 fd932284 已验收契约接入网页原数据（bonlife:entries:v1:*
// 哈希 mood:日期 字段、SAVE_WELL 写一次回执），不再走独立记录表关闭面。
// 眼睛（well·eyes）按队长 01a2a580 纠正、对齐前端 d888a3b0 的 well/eyes 新增请求，同接网页原数据
// （entries 哈希 eyes:日期 字段＋SAVE_WELL 症状索引＋共享妆容），不再走独立记录表关闭面。
function independentRecordClosed(module: string, resource: string): boolean {
  if (!isFiveModule(module)) return false;
  if (module === 'bills' && resource === 'transaction') return false;
  if (module === 'well' && (resource === 'mood' || resource === 'eyes')) return false;
  return true;
}

// Only a new preview generated from the native training day may write to BonFit.
// In particular, never replay a legacy independent-record preview into the web account.
function closedPreview(preview: ActionPreview) {
  if (preview.changes?.native && (preview.changes.native as NativeEdit).source === 'bonlife-native-v1') return false;
  if (preview.module === 'fit' && isFitEdit(preview.changes)) return false;
  return independentRecordClosed(preview.module, String(preview.changes?.resource ?? ''));
}

function inFitAccount<T>(binding: WxBinding, work: () => Promise<T>) {
  return runAccountRequest(() => {
    authorizeAccountScope(binding.bonAccountId);
    return work();
  });
}

const INDEPENDENT_RECORD_CLOSED_MESSAGE = '该类别尚未接回原网页数据源，服务端已关闭读写与旧预览提交；请在网页操作';

// 心情/眼睛（TEA-14557 fd932284；眼睛对齐前端 d888a3b0）原数据读写：bonlife:entries:v1:${年} 哈希、
// 字段 {kind}:日期＝{text, revision}（kind 为 mood 或 eyes）。每账号每天一条、不另建表；写入经 SAVE_WELL
// （写一次回执＋逐版本核对），与网页 save-well 同一脚本。眼睛另由 SAVE_WELL 同步症状索引、保留共享妆容。
type WellKind = 'mood' | 'eyes';
interface MoodEntry { text: string; revision: string }
function decodeMoodEntry(value: unknown): MoodEntry | null {
  const entry = typeof value === 'string'
    ? (() => { try { return JSON.parse(value) as unknown; } catch { return null; } })()
    : value;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const text = typeof (entry as { text?: unknown }).text === 'string' ? (entry as { text: string }).text : '';
  const revision = typeof (entry as { revision?: unknown }).revision === 'string' ? (entry as { revision: string }).revision : '';
  return { text, revision };
}
async function readMoodEntry(accountId: string, date: string, kind: WellKind = 'mood'): Promise<MoodEntry | null> {
  const stored = await runAccountRequest(() => {
    authorizeAccountScope(accountId);
    return accountKv.hget<unknown>(entriesKey(Number(date.slice(0, 4))), `${kind}:${date}`);
  });
  return decodeMoodEntry(stored);
}

// 心情/眼睛写入：经 SAVE_WELL 写网页原数据；回读核实 text 与 revision。原子 claim 保证确认只执行一次，
// SAVE_WELL 回执（bonlife:well-mutation:v1:${mutationId}）与逐版本核对再兜底「只写一次」。
// 眼睛由 SAVE_WELL 同步症状索引（LIFE_SYMPTOM_ENTRIES_KEY）、保留共享妆容（不传 makeup 即不触妆容）。
async function commitMood(preview: ActionPreview, scope: string, binding: WxBinding, resource: WellKind = 'mood'): Promise<BonlifeResponse> {
  const date = String(preview.changes.date ?? '');
  const operation = preview.action as Operation;
  const text = operation === 'delete' ? '' : String((preview.changes.fields as Record<string, string> | undefined)?.text ?? '');
  const baseRevision = String(preview.changes.baseRevision ?? '');
  if (!isRecordDate(date)) {
    await finishPreview(preview, 'failed', { code: 'INVALID' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'INVALID' } });
  }
  const year = Number(date.slice(0, 4));
  // R1·丢回包恢复：优先用预览快照里写前持久化的 mutationId（旧预览无则现生成），保证恢复可核对。
  const mutationId = typeof preview.changes.mutationId === 'string' && preview.changes.mutationId
    ? String(preview.changes.mutationId) : randomUUID();
  const payload = JSON.stringify({ date, mutationId, entries: { [resource]: { text, revision: baseRevision } } });
  const signature = createHash('sha256').update(payload).digest('hex');
  let outcome: unknown;
  try {
    outcome = await runAccountRequest(() => {
      authorizeAccountScope(binding.bonAccountId);
      return accountKv.eval(SAVE_WELL,
        [entriesKey(year), LIFE_SYMPTOM_ENTRIES_KEY, `bonlife:well-mutation:v1:${mutationId}`],
        [date, mutationId, payload, signature]);
    });
  } catch {
    // 写后丢回包（响应丢失但可能已落库）：保号待查，原号查询只读核对回执/版本/文本，不补写。
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY', mutationId });
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, id: preview.previewId, state: 'pending', module: 'well', action: operation,
      result: { code: 'PENDING_VERIFY', recordId: date, module: 'well', resource } });
  }
  const arr = Array.isArray(outcome) ? outcome : [];
  const code = Number(arr[0]);
  const current = (typeof arr[1] === 'string'
    ? (() => { try { return JSON.parse(arr[1]) as WellDay; } catch { return null; } })()
    : arr[1]) as WellDay | null | undefined;
  const storedEntry = current?.entries?.[resource];
  // R1·两路回执：清空（delete）对外核实成功返回 record/readback=null；增改返回记录本体。
  const record = operation === 'delete' ? null : { id: date, date, text };
  if (code === 1) {
    // 回读核实：写入后的字段 text 与 revision 须与本次提交一致（delete 清空即 text 为空）。
    if (storedEntry && storedEntry.text === text && storedEntry.revision === mutationId) {
      const result = { recordId: date, operation, module: 'well', resource,
        record, readback: record, readbackVerified: true, committedRevision: mutationId };
      await finishPreview(preview, 'done', result);
      await clearPendingOperation(binding, preview);
      await retainCompletedOperation(preview, binding);
      return previewOutcome(preview, scope);
    }
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY', mutationId });
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, id: preview.previewId, state: 'pending', module: 'well', action: operation,
      result: { code: 'PENDING_VERIFY', recordId: date, module: 'well', resource } });
  }
  if (code === 0) {
    await finishPreview(preview, 'failed', { code: 'REVISION_CONFLICT' });
    return bonlifeOk({ scope, id: preview.previewId, state: 'conflict', module: 'well', action: operation,
      result: { code: 'REVISION_CONFLICT', recordId: date, module: 'well', resource } });
  }
  await finishPreview(preview, 'failed', { code: 'RECEIPT_MISMATCH' });
  return bonlifeOk({ scope, id: preview.previewId, state: 'conflict', module: 'well', action: operation,
    result: { code: 'RECEIPT_MISMATCH', recordId: date, module: 'well', resource } });
}

const ackableReceipt = (preview: ActionPreview) => preview.kind === 'action'
  && (preview.module === 'done'
    || preview.module === 'well' && preview.action === 'add' && preview.changes.resource === 'eyes');

export async function bonlifeStatus(subject: string, wxUin: string): Promise<BonlifeResponse> {
  const binding = await activeBinding(subject);
  if (binding) {
    const scope = bindingModules(binding);
    const pendingOperations: Array<Record<string, unknown>> = [];
    let pendingOperationId: string | undefined; let pendingOperationModule: string | undefined;
    const setLegacyHint = (id: string, module: string) => {
      pendingOperationId = id; pendingOperationModule = module;
    };
    const expand = async (reference: PendingReference): Promise<Record<string, unknown> | null> => {
      if (reference.retainUntil <= Date.now()) return null;
      const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(reference.previewId));
      if (!preview || preview.subject !== subject || preview.bindingId !== binding.bindingId
        || preview.bonAccountId !== binding.bonAccountId || preview.authVersion !== bindingAuthVersion(binding)
        || preview.module !== reference.module || preview.action !== reference.action
        || !bindingModules(binding).modules.includes(preview.module)
        || (reference.retainUntil ?? 0) <= Date.now()
        || !['committing', 'uncertain', 'partial', 'done'].includes(preview.status)
        || isYimuReadonlyCard(preview)
        || closedPreview(preview)) return null;
      return {
        id: preview.previewId, scope: scopeOf(binding), module: preview.module, action: preview.action,
        ...(preview.module === 'well' ? { resource: preview.changes.resource } : {}),
        ...(preview.module === 'done' || preview.module === 'well' ? { target: preview.target } : {}),
        before: preview.before, after: preview.after, retainUntil: reference.retainUntil,
      };
    };
    try {
      const indexed = await rawKv.hgetall<Record<string, PendingReference>>(pendingOpsKey(binding.bindingId));
      for (const [id, reference] of Object.entries(indexed ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        if (!PREVIEW_ID.test(id) || id !== reference.previewId) continue;
        const expanded = await expand(reference);
        if (expanded) {
          pendingOperations.push(expanded);
          const stored = await rawKv.get<ActionPreview>(bonlifePreviewKey(id));
          if (stored && stored.status !== 'done') setLegacyHint(stored.previewId, stored.module);
        }
      }
      if (!pendingOperationId) {
        const unresolved = pendingOperations.find(item => String(item.id));
        if (unresolved) {
          const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(String(unresolved.id)));
          if (preview && preview.status !== 'done') setLegacyHint(preview.previewId, preview.module);
        }
      }
    } catch { return bonlifeError('PENDING_UNAVAILABLE', 503, '待核对记录暂不可用，请稍后重试'); }
    try {
      const pending = await rawKv.get<{ previewId?: string; module?: string; retainUntil?: number }>(pendingOpKey(binding.bindingId));
      if (pending && typeof pending.previewId === 'string'
        && !pendingOperations.some(item => item.id === pending.previewId)
        && (typeof pending.retainUntil !== 'number' || pending.retainUntil > Date.now())) {
        const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(pending.previewId));
        if (preview && preview.subject === subject && preview.bindingId === binding.bindingId
          && (['pending', 'committing', 'uncertain', 'partial'].includes(preview.status) || preview.changes.native && ['done','failed','cancelled','expired'].includes(preview.status))
          && !isYimuReadonlyCard(preview)
          && !closedPreview(preview)) {
          pendingOperationId = pending.previewId;
          pendingOperationModule = pending.module === 'done' || pending.module === 'orche' || isFiveModule(pending.module)
            ? pending.module : undefined;
        }
      }
    } catch { /* status remains usable without pending hint */ }
    return bonlifeOk({
      connected: true, scope: scopeOf(binding), account: accountLabel(binding),
      permissions: permissionsOf(binding), modules: moduleInfo(scope),
      nativeWorkspace: 'bonlife-native-v1',
      authVersion: bindingAuthVersion(binding), receiptsEnabled: true, pendingOperations,
      ...(pendingOperationId ? { pendingOperationId, pendingOperationModule } : {}),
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
  let expiresAt = now + BONLIFE_PREVIEW_TTL_SECONDS * 1000;
  if (codeOnly) {
    if (typeof params.code !== 'string' || !/^[a-f0-9]{32}$/.test(params.code)) return bonlifeError('INVALID', 400);
    const code = await readSiteBindCode(params.code, now);
    if (!code) return bonlifeError('INVALID', 400, '全站码无效或已过期，请在网页重新生成');
    expiresAt = Math.min(expiresAt, code.expiresAt);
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
      expiresAt,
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

export async function bonlifeBindConfirm(caller: BonfitAgentAuth, appuin: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  // 只接受微信小工具服务已验签的 bindConfirm 请求。普通 PA 身份不能代为绑定。
  if (caller.status !== 'ok' || !caller.miniTool) return bonlifeError('AUTH', 401);
  const { wxUin } = caller;
  const subject = toolSubject(appuin, wxUin);
  if (!subject) return bonlifeError('ACCESS', 403);
  const byTool = Object.keys(params).length === 1 && typeof params.id === 'string';
  if (!byTool && !proofShapeIsValid(params.confirmation)) return bonlifeError('PERSONAL_CONFIRMATION', 403);
  const previewId = typeof params.id === 'string' ? params.id
    : typeof params.previewId === 'string' ? params.previewId : '';
  const paramKeys = Object.keys(params).filter(key => key !== 'confirmation');
  if (paramKeys.length !== 1 || !PREVIEW_ID.test(previewId)) return bonlifeError('INVALID', 400);
  const current = await activeBinding(subject);
  if (current) {
    if ((current as WxBinding & { sourcePreviewId?: string }).sourcePreviewId === previewId && current.bonAccountId) {
      return bonlifeOk({ connected: true, idempotent: true });
    }
    return bonlifeError('CONFLICT', 409, '当前微信已绑定其他 BonLife 账号');
  }
  const preview = await rawKv.get<SitePreview>(bindPreviewKey(previewId));
  if (!preview || preview.previewId !== previewId || preview.subject !== subject || preview.appuin !== appuin || preview.wxUin !== wxUin) {
    return bonlifeError('EXPIRED', 400, '确认已失效，请重新生成绑定码');
  }
  if (preview.status !== 'pending') return bonlifeError('EXPIRED', 400, '确认已失效，请重新生成绑定码');
  const now = Date.now();
  if (!Number.isFinite(preview.expiresAt) || preview.expiresAt <= now) {
    await rawKv.del(bindPreviewKey(previewId));
    return bonlifeError('EXPIRED', 400, '确认已过期，请重新生成绑定码');
  }
  // 全站码仅在预览时输入，确认时事务再次检查码的归属和有效期，并一次性兑换。
  // 不允许仅凭旧 BonFit 授权扩权，也不把显式传入的无效证明降级为普通确认。
  if (byTool) {
    if (preview.mode !== 'code' || !preview.codeKey || !/^auth:mt-bind-code:v3:[a-f0-9]{64}$/.test(preview.codeKey)) {
      return bonlifeError('PERSONAL_CONFIRMATION', 403);
    }
  } else {
    const confirmation = verifyPersonalConfirmation(params.confirmation, {
      action: 'bindConfirm', subject, previewId, kind: 'bind', record: preview, now,
    });
    if (!confirmation.ok) return bonlifeError('PERSONAL_CONFIRMATION', 403);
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
  // 同时确认时，第二个事务可能先发现码已消费。仅同一预览已生效才返回幂等成功。
  if (outcome === 2 || outcome === 0) {
    const active = await activeBinding(subject);
    if (active && (active as WxBinding & { sourcePreviewId?: string }).sourcePreviewId === previewId) {
      return bonlifeOk({ connected: true, idempotent: true });
    }
    if (outcome === 2) return bonlifeError('CONFLICT', 409, '当前微信已绑定其他 BonLife 账号');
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

// 保存/回读核实专用日期口径（军师局部修订 R1）：严格检查每一个已提供的日期字段——「存在」＝非
// undefined/null（false、0、数字等异常类型也算存在，须走严格判定而非被真值判断跳过）；startDate
// 与 dueDate 只要存在就必须各自可严格解析且与预览日期一致。任一字段类型不符、格式不完整、日历
// 无效、时间越界或与预览不符即 false（无法核实/不符，转待核实保号），不得因核对了其中一个字段
// 就放行。仅当所有已提供字段都一致、或确实全部无日期且预览也未设日期时才 true。用
// strictCalendarDateInTimeZone（类型/格式/日历/时间/时区逐项严格、不退回前缀、不让自动进位掩盖）；
// 待办查询展示仍用 taskLocalDate，不受影响。
function saveVerifyDateConsistent(task: TickTickTask | null, expectedDate: string | null): boolean {
  if (!task) return false;
  const timeZone = task.timeZone || 'Asia/Shanghai';
  let checkedAny = false;
  if (task.dueDate !== undefined && task.dueDate !== null) {
    const parsed = strictCalendarDateInTimeZone(task.dueDate, timeZone);
    if (parsed === null || parsed !== expectedDate) return false;
    checkedAny = true;
  }
  if (task.startDate !== undefined && task.startDate !== null) {
    const parsed = strictCalendarDateInTimeZone(task.startDate, timeZone);
    if (parsed === null || parsed !== expectedDate) return false;
    checkedAny = true;
  }
  return checkedAny ? true : expectedDate === null;
}

type OrcheSourceFailure = 'orche' | 'outlook' | 'ticktick';

interface OrcheContext {
  today: string;
  now: Date;
  connection: TickTickConnection | null;
  connectionLoaded: boolean;
  connectionId: string;
  api: TickTickApi | null;
  tasks: TickTickTask[];
  state: DailyPlanState;
  settings: { budgetMinutes?: number | null; availabilityProfile?: string; orcheWindow?: { start?: string; end?: string } } | null;
  calendarState: unknown;
  availability?: OutlookAvailability;
  outlookConnected: boolean;
  outlookRequestedAt: number | null;
  // 确认时与日历快照同批读取的 Outlook 连接编号：回读基线钉住该连接，
  // 不在任务写入后重读（避免基线事件与连接编号来自不同时刻）。
  outlookConnectionId: string;
  sourceFailures: OrcheSourceFailure[];
}

async function loadOrcheContext(accountId: string, now = new Date(), date?: string): Promise<OrcheContext> {
  const today = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : localDay(now.getTime());
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const failures = new Set<OrcheSourceFailure>();
    let connectionLoaded = true;
    const readSource = async <T>(source: OrcheSourceFailure, read: () => Promise<T>, fallback: T): Promise<T> => {
      try { return await read(); } catch { failures.add(source); return fallback; }
    };
    const [connection, saved, settings, bonCalInput, outlookSaved, outlookConnection, outlookStatus] = await Promise.all([
      readSource('ticktick', async () => {
        try { return await accountKv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY); }
        catch (error) { connectionLoaded = false; throw error; }
      }, null),
      readSource('orche', () => accountKv.get<DailyPlanState>(DAILY_PLAN_KEY), null),
      readSource('orche', () => accountKv.get<{ budgetMinutes?: number | null; availabilityProfile?: string; orcheWindow?: { start?: string; end?: string } }>(DAILY_PLAN_SETTINGS_KEY), null),
      readSource('orche', () => readBonCalInputs(), null),
      readSource('outlook', () => accountKv.get<{ connectionId?: string; requestedAt?: number; snapshots?: Array<{ startDate: string; endDate: string; availability?: OutlookAvailability }> }>(OUTLOOK_SNAPSHOTS_KEY), null),
      readSource('outlook', () => accountKv.get<{ id?: string }>(OUTLOOK_CONNECTION_KEY), null),
      readSource('outlook', () => accountKv.get<{ connectionId?: string; syncedAt?: string; error?: string }>(OUTLOOK_READ_STATUS_KEY), null),
    ]);
    let connectionId = '';
    let api: TickTickApi | null = null;
    let tasks: TickTickTask[] = [];
    if (connection) {
      try {
        const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
        connectionId = createHash('sha256').update(token).digest('hex');
        api = new TickTickOpenApiClient(token, (process.env.TICKTICK_API_BASE_URL || '').trim() || undefined);
        tasks = await readAllTickTickTasks(api, [0, 2]);
      } catch {
        failures.add('ticktick');
        api = null;
        tasks = [];
      }
    }
    const state: DailyPlanState = saved && saved.connectionId === connectionId
      ? structuredClone(saved) : { connectionId, history: [], deadlines: {} };
    const outlookConnectionId = typeof outlookConnection?.id === 'string' ? outlookConnection.id : '';
    const snapshot = outlookConnectionId && outlookSaved && outlookSaved.connectionId === outlookConnectionId
      ? outlookSaved.snapshots?.find(item => item.startDate <= today && today < item.endDate)
      : undefined;
    // Sync metadata must match the current connection, report success, and cover today.
    const outlookSynced = Boolean(outlookConnectionId
      && outlookSaved && outlookSaved.connectionId === outlookConnectionId
      && outlookStatus && outlookStatus.connectionId === outlookConnectionId
      && !outlookStatus.error && outlookStatus.syncedAt);
    if (!outlookSynced || !snapshot?.availability) failures.add('outlook');
    return {
      today, now, connection, connectionLoaded, connectionId, api, tasks, state, settings,
      calendarState: bonCalInput
        ? resolveCalendarState(bonCalInput.rawConfig, bonCalInput.calendar)
        : resolveCalendarState({}, {}),
      availability: snapshot?.availability,
      outlookConnected: outlookSynced,
      outlookRequestedAt: typeof outlookSaved?.requestedAt === 'number' ? outlookSaved.requestedAt : null,
      outlookConnectionId,
      sourceFailures: [...failures],
    };
  });
}

const MIN = 60_000;
const toMin = (value: string) => { const [h, m] = value.split(':').map(Number); return h * 60 + m; };
const hhmm = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const shIso = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19) + '+08:00';
const tickIso = (ms: number) => shIso(ms).replace('+08:00', '+0800');
const slotDate = (slot: OrcheSlot) => calendarDateInTimeZone(slot.start, 'Asia/Shanghai');
const isDaySlot = (slot: OrcheSlot | null) => Boolean(slot && /T00:00:00\+08:00$/.test(slot.start) && /T00:00:00\+08:00$/.test(slot.end)
  && slotDate(slot) !== calendarDateInTimeZone(slot.end, 'Asia/Shanghai'));
const daySlot = (date: string): OrcheSlot => ({ start: `${date}T00:00:00+08:00`, end: `${addDays(date, 1)}T00:00:00+08:00` });
const dayStartMs = (date: string) => Date.parse(`${date}T00:00:00+08:00`);
const parseSlot = (value: unknown): OrcheSlot | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const slot = value as Record<string, unknown>;
  if (typeof slot.start !== 'string' || typeof slot.end !== 'string') return null;
  const start = Date.parse(slot.start); const end = Date.parse(slot.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start: shIso(start), end: shIso(end) };
};

interface OrcheInterval { start: number; end: number }
interface OrcheTimeline { id: string; title: string; source: 'outlook' | 'ticktick' | 'fit'; start: number; end: number; conflict: boolean }
interface OrcheBase {
  date: string; windows: Array<[number, number]>; timeline: OrcheTimeline[];
  availableWindows: Array<[number, number]>; unplanned: Array<{ id: string; title: string; date?: string }>;
  missingSources: Array<'orche' | 'outlook' | 'ticktick' | 'fit'>;
  snapshot: null | {
    generatedAt: string;
    allocation: { windowMinutes: number; occupiedMinutes: number; freeMinutes: number; newTaskCapacityMinutes: number };
    availableWindows: OrcheSlot[]; timeline: Array<OrcheTimeline & OrcheSlot>; unplanned: Array<{ id: string; title: string; date?: string }>;
  };
}

function windowsFor(ctx: OrcheContext, date: string, nowMs: number): Array<[number, number]> {
  const base = dayStartMs(date);
  const custom = ctx.settings?.orcheWindow;
  let pairs: Array<[number, number]>;
  if (custom && hhmm(custom.start) && hhmm(custom.end) && toMin(custom.end) > toMin(custom.start)) {
    pairs = [[toMin(custom.start) * MIN, toMin(custom.end) * MIN]];
  } else {
    const profile = availabilityProfile(ctx.settings?.availabilityProfile);
    const hours = profile === 'evening' ? [[20, 22]] : profile === 'calendar' ? [[0, 11], [14, 18], [20, 24]] : [[9, 11], [14, 18], [20, 22]];
    pairs = hours.map(([start, end]) => [start * 60 * MIN, end * 60 * MIN]);
  }
  let windows = pairs.map(([start, end]) => [base + start, base + end] as [number, number]);
  if (date === localDay(nowMs)) windows = windows.map(([start, end]) => [Math.max(start, nowMs), end] as [number, number]);
  return windows.filter(([start, end]) => end > start);
}

function mergeIntervals(intervals: OrcheInterval[]): OrcheInterval[] {
  const sorted = intervals.filter(item => item.end > item.start).sort((a, b) => a.start - b.start);
  const merged: OrcheInterval[] = [];
  for (const item of sorted) {
    const last = merged.at(-1);
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
    else merged.push({ ...item });
  }
  return merged;
}

function clipIntervals(intervals: OrcheInterval[], windows: OrcheInterval[]): OrcheInterval[] {
  const result: OrcheInterval[] = [];
  for (const item of intervals) for (const window of windows) {
    const start = Math.max(item.start, window.start); const end = Math.min(item.end, window.end);
    if (end > start) result.push({ start, end });
  }
  return result;
}

function subtractIntervals(windows: Array<[number, number]>, busy: OrcheInterval[]): Array<[number, number]> {
  let slots = windows.map(([start, end]) => [start, end] as [number, number]);
  for (const item of mergeIntervals(busy)) {
    slots = slots.flatMap(([start, end]): Array<[number, number]> => {
      if (item.end <= start || item.start >= end) return [[start, end]];
      return [...(start < item.start ? [[start, item.start] as [number, number]] : []),
        ...(item.end < end ? [[item.end, end] as [number, number]] : [])];
    });
  }
  return slots.filter(([start, end]) => end > start);
}

const intervalMinutes = (intervals: Array<[number, number]>) =>
  Math.round(intervals.reduce((sum, [start, end]) => sum + (end - start), 0) / MIN);

function buildOrcheBase(ctx: OrcheContext, date: string, nowMs: number, generatedAt?: string): OrcheBase {
  const base = dayStartMs(date); const dayEnd = base + 24 * 3600_000;
  const windows = windowsFor(ctx, date, nowMs);
  const outlookMissing = !ctx.availability;
  const outlookRaw = (ctx.availability?.events ?? []).map((event, index) => {
    const start = Date.parse(event.start); const end = Date.parse(event.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end <= base || start >= dayEnd) return null;
    const id = (event as unknown as { id?: string }).id || event.taskLink?.taskId || `outlook-${index + 1}`;
    return { id, title: event.title, source: 'outlook' as const, start, end };
  }).filter((item): item is NonNullable<typeof item> => Boolean(item));
  const timedRaw = ctx.tasks.filter(task => isPendingTickTickTask(task) && task.isAllDay === false
    && task.startDate && task.dueDate).map(task => {
    const start = Date.parse(task.startDate!); const end = Date.parse(task.dueDate!);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end <= base || start >= dayEnd) return null;
    // 军师方案 C：隐藏项仍占时（timeline 参与可用窗口扣减），但身份不进快照输出。
    return { id: task.id, title: task.title, source: 'ticktick' as const, start, end, hidden: hasHiddenTag(task) };
  }).filter((item): item is NonNullable<typeof item> => Boolean(item));
  const hiddenTimedIds = new Set(timedRaw.filter(item => item.hidden).map(item => item.id));
  const byId = new Map<string, Omit<OrcheTimeline, 'conflict'>>();
  for (const item of [...outlookRaw, ...timedRaw]) if (!byId.has(item.id)) byId.set(item.id, item);
  const raw = [...byId.values()];
  const timeline: OrcheTimeline[] = raw.map(item => ({
    ...item, conflict: raw.some(other => other.id !== item.id && item.start < other.end && item.end > other.start),
  })).sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const windowIntervals = windows.map(([start, end]) => ({ start, end }));
  const outlookIntervals = clipIntervals(timeline.filter(item => item.source === 'outlook'), windowIntervals);
  const windowMinutes = intervalMinutes(windows);
  const occupiedMinutes = intervalMinutes(mergeIntervals(outlookIntervals).map(item => [item.start, item.end] as [number, number]));
  const freeMinutes = Math.max(0, windowMinutes - occupiedMinutes);
  const availableWindows = subtractIntervals(windows, clipIntervals(timeline, windowIntervals));
  const newTaskCapacityMinutes = intervalMinutes(availableWindows);
  const placedIds = new Set(timeline.filter(item => item.source === 'ticktick').map(item => item.id));
  const pendingById = new Map<string, TickTickTask>();
  for (const task of ctx.tasks) if (isPendingTickTickTask(task) && !pendingById.has(task.id)) pendingById.set(task.id, task);
  const unplanned = [...pendingById.values()].filter(task => {
    if (placedIds.has(task.id)) return false;
    // 军师方案 C：隐藏项不进 unplanned 身份输出（占时仍经 timeline 窗口计入）。
    if (hasHiddenTag(task)) return false;
    const day = taskLocalDate(task);
    return day === null || day <= date;
  }).map(task => {
    const day = taskLocalDate(task);
    return { id: task.id, title: task.title, ...(day ? { date: day } : {}) };
  }).sort((a, b) => Number(!a.date) - Number(!b.date) || (b.date ?? '').localeCompare(a.date ?? '') || a.id.localeCompare(b.id));
  const missingSources: OrcheBase['missingSources'] = [...new Set<OrcheBase['missingSources'][number]>([
    ...(outlookMissing ? ['outlook'] : []),
    ...ctx.sourceFailures,
  ])];
  const snapshot = timeline.length === 0 && unplanned.length === 0 && availableWindows.length === 0 ? null : {
    generatedAt: generatedAt ?? shIso(nowMs),
    allocation: { windowMinutes, occupiedMinutes, freeMinutes, newTaskCapacityMinutes },
    availableWindows: availableWindows.map(([start, end]) => ({ start: shIso(start), end: shIso(end) })),
    timeline: timeline.filter(item => !hiddenTimedIds.has(item.id)).map(item => ({ id: item.id, title: item.title, source: item.source,
      start: shIso(item.start), end: shIso(item.end), conflict: item.conflict })),
    unplanned,
  };
  return { date, windows, timeline, availableWindows, unplanned, missingSources, snapshot };
}

function orcheSnapshot(ctx: OrcheContext, date: string) {
  const tasks = ctx.tasks.map(task => [
    task.id, task.projectId, task.title, task.status ?? 0, task.startDate ?? null, task.dueDate ?? null,
    task.isAllDay ?? null, task.timeZone ?? null, task.repeatFlag ?? null, task.priority ?? null, task.tags ?? [],
  ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const events = (ctx.availability?.events ?? []).map(event => [
    (event as unknown as { id?: string }).id ?? event.taskLink?.taskId ?? null, event.title, event.start, event.end,
  ]).sort();
  return createHash('sha256').update(JSON.stringify({
    date, connectionId: ctx.connectionId, tasks, events, settings: ctx.settings ?? null,
  })).digest('hex');
}

function trialReplan(base: OrcheBase, ctx: OrcheContext, date: string, reserveMinutes: number, nowMs: number) {
  const changes: OrcheChange[] = [];
  const unplaced: OrcheUnplaced[] = [];
  const day0 = dayStartMs(date); const dayEnd = day0 + 24 * 3600_000;
  const tonightStart = day0 + 18 * 3600_000;
  const reserveFloor = date === localDay(nowMs) ? nowMs + ORCHE_RESERVE_CONFIRM_MARGIN_MS : day0 + 20 * 3600_000;
  const desiredStart = Math.max(day0 + 20 * 3600_000, reserveFloor);
  let reservation: [number, number] | null = null;
  let blockingConflict = false;
  if (reserveMinutes > 0) {
    const desiredEnd = desiredStart + reserveMinutes * MIN;
    const outlookHits = base.timeline.filter(item => item.source === 'outlook'
      && item.start < desiredEnd && item.end > desiredStart);
    const inWindow = base.windows.some(([start, end]) => desiredStart >= start && desiredEnd <= end) && desiredEnd <= dayEnd;
    if (outlookHits.length) {
      for (const hit of outlookHits) unplaced.push({ id: hit.id, title: hit.title, reason: 'conflict' });
      const slot = base.availableWindows.find(([start, end]) => Math.max(start, tonightStart, reserveFloor) + reserveMinutes * MIN <= end);
      if (slot) {
        const start = Math.max(slot[0], tonightStart, reserveFloor);
        reservation = [start, start + reserveMinutes * MIN];
      } else {
        unplaced.push({ id: 'reserve', title: `预留${reserveMinutes}分钟`, reason: 'no_capacity' });
        blockingConflict = true;
      }
    } else if (inWindow) {
      reservation = [desiredStart, desiredEnd];
    } else {
      const slot = base.availableWindows.find(([start, end]) => Math.max(start, tonightStart, reserveFloor) + reserveMinutes * MIN <= end);
      if (slot) {
        const start = Math.max(slot[0], tonightStart, reserveFloor);
        reservation = [start, start + reserveMinutes * MIN];
      } else {
        unplaced.push({ id: 'reserve', title: `预留${reserveMinutes}分钟`, reason: 'no_capacity' });
        blockingConflict = true;
      }
    }
  }
  let free = base.availableWindows.map(([start, end]) => [start, end] as [number, number]);
  if (reservation) free = subtractIntervals(free, [{ start: reservation[0], end: reservation[1] }]);
  // 给每个新排的定时目标留确认余量：今天不早于当前时刻＋余量，避免首项排在预览时刻
  // 整点、几秒后便无法确认；未来日期以当天窗口起点为限。
  const slotFloor = date === localDay(nowMs) ? nowMs + ORCHE_RESERVE_CONFIRM_MARGIN_MS : day0;
  const takeSlot = (minutes: number): [number, number] | null => {
    const need = Math.max(5, Math.round(minutes)) * MIN;
    for (let index = 0; index < free.length; index += 1) {
      const start = Math.max(free[index][0], slotFloor);
      const end = free[index][1];
      if (start + need > end) continue;
      const finish = start + need;
      if (finish < end) free[index] = [finish, end]; else free.splice(index, 1);
      return [start, finish];
    }
    return null;
  };
  if (reservation) {
    for (const item of base.timeline.filter(entry => entry.source === 'ticktick'
      && entry.start < reservation![1] && entry.end > reservation![0])) {
      const minutes = Math.max(5, Math.round((item.end - item.start) / MIN));
      const slot = takeSlot(minutes);
      if (!slot) {
        unplaced.push({ id: item.id, title: item.title, reason: 'conflict' });
        blockingConflict = true;
        continue;
      }
      changes.push({ id: item.id, title: item.title, source: 'ticktick',
        before: { start: shIso(item.start), end: shIso(item.end) },
        after: { start: shIso(slot[0]), end: shIso(slot[1]) } });
    }
  }
  const unplacedTasks: Array<{ id: string; title: string }> = [];
  for (const item of base.unplanned) {
    const task = ctx.tasks.find(entry => entry.id === item.id);
    if (!task) continue;
    const slot = takeSlot(estimateTaskMinutes(task));
    if (!slot) {
      unplacedTasks.push({ id: item.id, title: item.title });
      continue;
    }
    changes.push({ id: item.id, title: item.title, source: 'ticktick', before: null,
      after: { start: shIso(slot[0]), end: shIso(slot[1]) } });
  }
  if (unplacedTasks.length) {
    try {
      const horizonEnd = addDays(date, 31);
      const baseAvailability: OutlookAvailability = ctx.availability ?? { startDate: date, endDate: horizonEnd, events: [] };
      const availability: OutlookAvailability = {
        ...baseAvailability,
        startDate: baseAvailability.startDate <= date ? baseAvailability.startDate : date,
        endDate: baseAvailability.endDate >= horizonEnd ? baseAvailability.endDate : horizonEnd,
        events: [...baseAvailability.events, ...(reservation ? [{ title: '预留运动时间', start: shIso(reservation[0]), end: shIso(reservation[1]) }] : [])],
      };
      const planned = planTickTickDay({
        tasks: ctx.tasks, calendarState: ctx.calendarState, today: date, state: structuredClone(ctx.state),
        budgetMinutes: ctx.settings?.budgetMinutes ?? null, availability,
        availabilityProfile: availabilityProfile(ctx.settings?.availabilityProfile),
        timezone: 'Asia/Shanghai', now: new Date(nowMs),
      });
      for (const item of unplacedTasks) {
        const task = ctx.tasks.find(entry => entry.id === item.id)!;
        const from = routineTaskDate(task);
        const to = planned.dates.get(task.id) ?? from;
        if (to && to !== from) {
          changes.push({ id: task.id, title: task.title, source: 'ticktick',
            before: from ? daySlot(from) : null, after: daySlot(to) });
        } else {
          unplaced.push({ id: item.id, title: item.title, reason: 'no_capacity' });
        }
      }
    } catch {
      for (const item of unplacedTasks) unplaced.push({ id: item.id, title: item.title, reason: 'no_capacity' });
    }
  }
  const canCommit = base.missingSources.length === 0 && changes.length > 0
    && (reserveMinutes === 0 || reservation !== null) && !blockingConflict;
  return { changes, unplaced, reservation, canCommit };
}

// 确认时复核预览原方案是否仍可行：
// - 预留时段已开始（起点不晚于当前时刻）即无法再留足全程，拒绝并提示重新预览；
// - 时段类改动的目标时段不得已过时，须落在当天内且不与其它当前日程项重叠；
// - 整天移动由写入时的 before 日期与目标日期逐项校验。
// 快照一致时日程与预览时相同；已过时占用（已结束的日程项）不会与未来时段重叠，
// 不视为冲突。分支的时段派生与序号保持不变；发现真实冲突即拒绝，绝不自动换时间。
function previewPlanStillFeasible(base: OrcheBase, changes: OrcheChange[], date: string,
  nowMs: number, reserve?: ActionPreview['reserve']): boolean {
  const day0 = dayStartMs(date); const dayEnd = day0 + 24 * 3600_000;
  if ((reserve?.minutes ?? 0) > 0) {
    if (typeof reserve?.start !== 'number' || typeof reserve?.end !== 'number') return false;
    if (reserve.start <= nowMs) return false;
  }
  for (const change of changes) {
    if (!change.after || isDaySlot(change.after)) continue;
    const start = Date.parse(change.after.start); const end = Date.parse(change.after.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < day0 || end > dayEnd) return false;
    if (start <= nowMs) return false;
    for (const item of base.timeline) {
      if (item.id === change.id) continue;
      if (item.start < end && item.end > start) return false;
    }
  }
  return true;
}

async function readOrcheRulesData(accountId: string) {
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const [config, lastRun, planRun, progress] = await Promise.all([
      readSchedulingRules(),
      accountKv.get<SchedulingRun>(RULE_RUN_KEY),
      accountKv.get<SchedulingRun>(PLAN_RUN_KEY),
      readOrchestrateProgress(),
    ]);
    return {
      version: config.version,
      groups: config.groups ?? [],
      order: config.order,
      activeOrder: activeRuleOrder(config),
      predecessors: config.predecessors ?? {},
      names: config.names ?? {},
      tags: config.tags ?? {},
      removed: config.removed ?? [],
      definitions: SCHEDULING_RULES.map(([id, _title, description, category]) => ({
        id, title: ruleTitle(id, config), description, category,
      })),
      lastRun: lastRun ?? null,
      planRun: planRun ?? null,
      progress: progress ?? null,
      readAt: iso(),
    };
  });
}

async function readOrcheBriefingData(accountId: string, date: string) {
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const connection = await accountKv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY);
    const saved = await accountKv.get<DailyPlanState>(DAILY_PLAN_KEY);
    let token = '';
    let connectionId = '';
    if (connection) {
      try {
        token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
        connectionId = createHash('sha256').update(token).digest('hex');
      } catch { token = ''; connectionId = ''; }
    }
    const validSaved = connectionId && saved?.connectionId === connectionId ? saved : null;
    let plan: TickTickPlanDetails | null = null;
    let summary: DailyPlanSummary | undefined;
    if (validSaved && validSaved.briefing?.date === date) {
      plan = validSaved.briefing;
      summary = validSaved.summary?.date === date ? validSaved.summary : undefined;
    } else if (connectionId) {
      const history = await accountKv.get<{ connectionId?: string; briefing?: TickTickPlanDetails }>(dailyPlanHistoryKey(date));
      if (history?.connectionId === connectionId && history.briefing?.date === date) plan = history.briefing;
    }
    const warnings: string[] = [];
    // C.1：当日简报的预留行身份按已读实时任务核对（同账号、连接、项目和任务 ID）；
    // 历史回查无实时读取→无法核实当前状态，默认去身份（占时、额度和窗口保留）。
    let liveVisibleKeys: Set<string> | null = null;
    let today: DailyBriefing['today'] | null = null;
    let todaySource: 'current' | 'saved' | 'unavailable' = 'unavailable';
    let todayReadFailed = false;
    if (!connection) {
      warnings.push('TickTick 未连接，无法生成每日简报');
    } else if (date === localDay()) {
      try {
        if (!token) throw new Error('TickTick 连接无法读取');
        const tasks = await readAllTickTickTasks(tickTickClient(connection), [0]);
        liveVisibleKeys = new Set(tasks.filter(task => !hasHiddenTag(task))
          .map(task => `${task.projectId}:${task.id}`));
        today = buildTodayBriefing(tasks, validSaved, date);
        todaySource = 'current';
      } catch {
        today = null;
        todaySource = 'unavailable';
        todayReadFailed = true;
        warnings.push('待办没查全，请稍后重试');
      }
    }
    // C.1（补测缺口 1/3）：受限响应只有在快照与当前状态均能确认可见时才返回任务身份——
    // 当日简报按查询时读取的实时任务核对；历史回查无实时读取→liveVisibleKeys 为 null→
    // 一律去身份（selected/important/预留行全部去除，历史 today 不再从旧快照生成身份）；
    // inputs 缺标记或与行标记矛盾按无法核实处理。占时、额度和窗口数字保留。
    // 本人网页不走本投影，保留原展示与占时计算。
    const projected = plan ? projectRestrictedPlan(plan, liveVisibleKeys) : null;
    if (connection && date !== localDay() && plan && Array.isArray(plan.selected)) {
      today = (projected?.selected ?? []).map(item => ({
        title: item.title, minutes: item.minutes,
        reasons: Array.isArray(item.reasons) ? item.reasons : [],
      }));
      todaySource = 'saved';
    }
    if (connection && !plan) warnings.push('今日事尚未完成今天的排期，请先刷新简报');
    let training: DailyBriefing['training'] = [];
    let trainingReady = false;
    try {
      const year = Number(date.slice(0, 4));
      const nextYear = Number(addDays(date, 6).slice(0, 4));
      const [source, { cycle, periods }] = await Promise.all([
        readTrainingSource(year),
        readSwimmingCycle([year, nextYear]),
      ]);
      training = buildTrainingBriefing(date, source, cycle, periods);
      const synced = source.syncedAt ? Date.parse(source.syncedAt) : NaN;
      trainingReady = Number.isFinite(synced) && localDay(synced) === date;
      if (!trainingReady) warnings.push('运动完成记录尚未更新到今天，请先刷新简报');
    } catch {
      warnings.push('运动记录暂时读不到');
    }
    const missingSources: string[] = [];
    if (!connection || todayReadFailed) missingSources.push('ticktick');
    if (!plan) missingSources.push('briefing');
    if (!trainingReady) missingSources.push('training');
    const completeness = !connection ? 'unconnected' : missingSources.length ? 'partial' : 'complete';
    return {
      date,
      completeness,
      missingSources,
      generatedAt: iso(),
      ...(plan?.generatedAt ? { planGeneratedAt: plan.generatedAt } : {}),
      ready: completeness === 'complete',
      warnings,
      ...(summary ? { summary } : {}),
      today,
      todaySource,
      training,
      briefing: projected,
    };
  });
}

async function readOrchePlanDetailsData(accountId: string, date: string) {
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const connection = await accountKv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY);
    const progress = await readOrchestrateProgress();
    if (!connection) {
      return { date, completeness: 'unconnected', missingSources: ['ticktick'], details: null, progress: progress ?? null };
    }
    let details: TickTickPlanDetails | null = null;
    try { details = await readTickTickPlanDetailsFor(date); } catch { details = null; }
    const missingSources = details ? [] : ['orche'];
    return {
      date,
      completeness: missingSources.length ? 'partial' : 'complete',
      missingSources,
      details: details ? projectRestrictedPlan(details, null) : null,
      progress: progress ?? null,
    };
  });
}

async function readDoneWeekData(accountId: string, date: string) {
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const today = localDay();
    const weekStart = doneWeekDates(date)[0];
    const weekEnd = doneWeekDates(weekStart)[6];
    const weekNumber = doneWeekNumber(weekStart);
    const months = doneWeekMonths(weekStart, today);
    const monthData = await Promise.all(months.map(async month => [month, await readDoneMonth(month)] as const));
    const byMonth = new Map(monthData);
    const grouped = groupDoneWeek(monthData.flatMap(([, value]) => value.items), weekStart, today);
    const days = grouped.map((day, index) => {
      const month = byMonth.get(day.date.slice(0, 7));
      return {
        date: day.date,
        weekday: index,
        future: day.date > today,
        pending: !month || !(month.syncedAt || month.outlookSyncedAt),
        items: day.items,
      };
    });
    const ticktickConnected = monthData.length > 0 && monthData.every(([, value]) => value.connected);
    const ticktickSynced = monthData.length > 0 && monthData.every(([, value]) => Boolean(value.syncedAt));
    const outlookConnected = monthData.length > 0 && monthData.every(([, value]) => Boolean(value.outlookConnected));
    const outlookSynced = monthData.length > 0 && monthData.every(([, value]) => Boolean(value.outlookSyncedAt));
    const anyConnected = monthData.some(([, value]) => value.connected || value.outlookConnected);
    const missingSources: string[] = [];
    if (!ticktickConnected || !ticktickSynced) missingSources.push('ticktick');
    if (!outlookConnected || !outlookSynced) missingSources.push('outlook');
    const completeness = !anyConnected ? 'unconnected' : missingSources.length ? 'partial' : 'complete';
    const ticktickTimes = monthData.map(([, value]) => value.syncedAt).filter((value): value is string => Boolean(value)).sort();
    const outlookTimes = monthData.map(([, value]) => value.outlookSyncedAt).filter((value): value is string => Boolean(value)).sort();
    const ticktickReady = ticktickConnected && ticktickSynced;
    const outlookReady = outlookConnected && outlookSynced;
    return {
      date,
      today,
      weekStart,
      weekEnd,
      weekNumber,
      months,
      completeness,
      missingSources,
      sources: {
        ticktick: { connected: ticktickConnected, syncedAt: ticktickReady && ticktickTimes.length ? ticktickTimes[0] : null, ready: ticktickReady },
        outlook: { connected: outlookConnected, syncedAt: outlookReady && outlookTimes.length ? outlookTimes[0] : null, ready: outlookReady },
      },
      days,
      updatedAt: iso(),
    };
  });
}

export async function bonlifeQuery(subject: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const module = typeof params.module === 'string' ? params.module : '';
  const resource = typeof params.resource === 'string' ? params.resource : '';
  const allowed = new Set(['module', 'resource', 'start', 'end', 'start_date', 'end_date', 'month', 'date', 'timezone', 'cursor', 'kind', 'city', 'purpose', 'target', 'replace', 'itemIds', 'scene', 'active', 'metric']);
  if (Object.keys(params).some(key => !allowed.has(key))) return bonlifeError('INVALID', 400);
  const denied = requireModule(binding, module, false);
  if (denied) return denied;
  const scope = scopeOf(binding);
  if (resource === 'workspace') {
    const kind = typeof params.kind === 'string' ? params.kind : '';
    if (!nativeKind(module, kind)) return bonlifeError('INVALID', 400);
    try {
      const date = nativeDate(params.date);
      const view = await inFitAccount(binding, () => nativeQuery(module, kind, date, params));
      return bonlifeOk({ scope, resource: 'workspace', view });
    } catch (e) { return bonlifeError('INVALID', 400, e instanceof Error ? e.message : '暂时无法读取'); }
  }
  if (module === 'cal' && (resource === 'calendar' || resource === 'weather')) {
    if (Object.keys(params).some(key => !['module', 'resource', 'start', 'end', 'timezone'].includes(key))) {
      return bonlifeError('INVALID', 400);
    }
    const timezone = typeof params.timezone === 'string' && params.timezone ? params.timezone : 'Asia/Shanghai';
    if (timezone !== 'Asia/Shanghai') return bonlifeError('INVALID', 400);
    const start = typeof params.start === 'string' ? params.start : '';
    const end = typeof params.end === 'string' ? params.end : '';
    if (!isCalendarDate(start) || !isCalendarDate(end) || start > end) return bonlifeError('INVALID', 400);
    if (resource === 'calendar') {
      if (start.slice(0, 7) !== end.slice(0, 7)
        || (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 > 30) {
        return bonlifeError('INVALID', 400);
      }
      const result = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return readBonLifeCalendarMonth(start, end);
      });
      return bonlifeOk({ scope, ...result });
    }
    if (start !== end) return bonlifeError('INVALID', 400);
    const result = await runAccountRequest(() => {
      authorizeAccountScope(binding.bonAccountId);
      return readBonLifeCalendarWeather(start);
    });
    return bonlifeOk({ scope, ...result });
  }
  if (module === 'well' && resource === 'day') {
    // TEA-14557 健康首页日汇总：只读，仅收五字段、合法同日与上海时区；沿用绑定与 well.read
    // （requireModule 已在上方核验），组装与网页同源；任一来源读取失败向上传播为错误，
    // 绝不以空记录冒充 complete（缺源不得显示空日）。day 不进可写资源表：预览/提交仍按原类别关闭。
    if (Object.keys(params).some(key => !['module', 'resource', 'start', 'end', 'timezone'].includes(key))) {
      return bonlifeError('INVALID', 400);
    }
    const timezone = typeof params.timezone === 'string' ? params.timezone : '';
    if (timezone !== 'Asia/Shanghai') return bonlifeError('INVALID', 400);
    const start = typeof params.start === 'string' ? params.start : '';
    const end = typeof params.end === 'string' ? params.end : '';
    if (!isRecordDate(start) || start !== end) return bonlifeError('INVALID', 400);
    const result = await runAccountRequest(() => {
      authorizeAccountScope(binding.bonAccountId);
      return readWellDaySummary(start, localDay());
    });
    return bonlifeOk({ scope, ...result });
  }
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
    const result = await queryBonfit(subject, { startDate: start, endDate: end }, true, false, true);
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
  if (module === 'done' && resource === 'week') {
    if (Object.keys(params).some(key => !['module', 'resource', 'date', 'timezone'].includes(key))) {
      return bonlifeError('INVALID', 400);
    }
    const timezone = typeof params.timezone === 'string' && params.timezone ? params.timezone : 'Asia/Shanghai';
    if (timezone !== 'Asia/Shanghai') return bonlifeError('INVALID', 400);
    const date = typeof params.date === 'string' ? params.date : localDay();
    if (!isCalendarDate(date)) return bonlifeError('INVALID', 400);
    const data = await readDoneWeekData(binding.bonAccountId, date);
    return bonlifeOk({ scope, ...data });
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
  if (module === 'orche' && resource === 'rules') {
    if (Object.keys(params).some(key => !['module', 'resource'].includes(key))) return bonlifeError('INVALID', 400);
    const data = await readOrcheRulesData(binding.bonAccountId);
    return bonlifeOk({ scope, ...data });
  }
  if (module === 'orche' && (resource === 'briefing' || resource === 'plan-details' || resource === 'execution')) {
    if (Object.keys(params).some(key => !['module', 'resource', 'date', 'timezone'].includes(key))) {
      return bonlifeError('INVALID', 400);
    }
    const timezone = typeof params.timezone === 'string' && params.timezone ? params.timezone : 'Asia/Shanghai';
    if (timezone !== 'Asia/Shanghai') return bonlifeError('INVALID', 400);
    const date = typeof params.date === 'string' ? params.date : localDay();
    if (!isCalendarDate(date)) return bonlifeError('INVALID', 400);
    if (resource === 'briefing') {
      const data = await readOrcheBriefingData(binding.bonAccountId, date);
      return bonlifeOk({ scope, ...data });
    }
    const data = await readOrchePlanDetailsData(binding.bonAccountId, date);
    return bonlifeOk({ scope, ...data });
  }
  if (module === 'orche' && resource === 'today') {
    const date = typeof params.date === 'string' ? params.date : localDay();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bonlifeError('INVALID', 400);
    const timezone = typeof params.timezone === 'string' && params.timezone ? params.timezone : 'Asia/Shanghai';
    if (timezone !== 'Asia/Shanghai') return bonlifeError('INVALID', 400);
    const nowMs = Date.now();
    let ctx: OrcheContext;
    try { ctx = await loadOrcheContext(binding.bonAccountId, new Date(nowMs), date); }
    catch { return bonlifeOk({ scope, date, completeness: 'partial', missingSources: ['orche'], snapshot: null }); }
    if (ctx.connectionLoaded && !ctx.connection) {
      return bonlifeOk({ scope, date, completeness: 'unconnected', missingSources: ['ticktick'], snapshot: null });
    }
    let details: Awaited<ReturnType<typeof readTickTickPlanDetails>> = null;
    try {
      details = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return readTickTickPlanDetails();
      });
    } catch { details = null; }
    const detailsReady = Boolean(details && details.date === date && details.generatedAt);
    const base = buildOrcheBase(ctx, date, nowMs, detailsReady ? details!.generatedAt : undefined);
    const missingSources = [...new Set<OrcheBase['missingSources'][number]>([
      ...base.missingSources,
      ...(detailsReady ? [] : ['orche']),
      ...(base.snapshot ? [] : ['orche']),
    ])];
    return bonlifeOk({ scope, date, completeness: missingSources.length ? 'partial' : 'complete',
      missingSources, snapshot: base.snapshot });
  }
  if (isFiveModule(module)) {
    const spec = resourceSpec(module, resource);
    if (!spec) return bonlifeError('INVALID', 400);
    if (Object.keys(params).some(key => !['module', 'resource', 'date', 'timezone'].includes(key))) {
      return bonlifeError('INVALID', 400);
    }
    const timezone = typeof params.timezone === 'string' && params.timezone ? params.timezone : 'Asia/Shanghai';
    if (timezone !== 'Asia/Shanghai') return bonlifeError('INVALID', 400);
    const date = typeof params.date === 'string' ? params.date : '';
    if (date && !isRecordDate(date)) return bonlifeError('INVALID', 400);
    if (module === 'fit' && (resource === 'record' || resource === 'plan')) {
      if (!date) return bonlifeError('INVALID', 400);
      const records = await inFitAccount(binding, () => readFitRows(date, resource));
      return bonlifeOk({ scope, completeness: 'complete', records, updatedAt: iso() });
    }
    if (module === 'fit' && resource === 'project') {
      // Date is the view context. The library is shared across training dates.
      const names = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return readBonfitProjectNames();
      });
      const viewDate = date || localDay();
      const records = [...new Set(names.map(name => name.trim()).filter(Boolean))].map(title => ({
        id: createHash('sha256').update(JSON.stringify([scope, 'fit.project', title])).digest('hex').slice(0, 32),
        date: viewDate, title,
      }));
      return bonlifeOk({ scope, completeness: 'complete', updatedAt: iso(), records });
    }
    // 心情/眼睛（TEA-14557 fd932284；眼睛对齐前端 d888a3b0）：读网页原数据 bonlife:entries:v1:${年}
    // 哈希的 {kind}:日期 字段，每账号每天一条、不另建表；指定日期返回该日零或一条，未指定返回当年全部。
    // 完整性与记录出自同一次读取；读的是网页同一份原数据，故报 complete。
    if (module === 'well' && (resource === 'mood' || resource === 'eyes')) {
      const kind: WellKind = resource;
      const year = date ? Number(date.slice(0, 4)) : Number(localDay().slice(0, 4));
      const stored = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return accountKv.hgetall<Record<string, unknown>>(entriesKey(year));
      });
      const records: Array<{ id: string; date: string; text: string }> = [];
      for (const [field, value] of Object.entries(stored ?? {})) {
        if (!field.startsWith(`${kind}:`)) continue;
        const fieldDate = field.slice(kind.length + 1);
        if (date && fieldDate !== date) continue;
        const entry = typeof value === 'string' ? (() => { try { return JSON.parse(value) as unknown; } catch { return null; } })() : value;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const text = typeof (entry as { text?: unknown }).text === 'string' ? (entry as { text: string }).text : '';
        records.push({ id: fieldDate, date: fieldDate, text });
      }
      records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      return bonlifeOk({ scope, completeness: 'complete', updatedAt: iso(), records });
    }
    // 阻点 3：未接回类别的独立记录表查询在服务端关闭（bills·transaction 保留只读接回）。
    if (independentRecordClosed(module, resource)) {
      return bonlifeError('FORBIDDEN', 403, INDEPENDENT_RECORD_CLOSED_MESSAGE);
    }
    if (module === 'bills' && resource === 'transaction') {
      // 一木只读：收支查询读网页原 bill-details 明细（一木经原导入流程落账的同一份数据），
      // 不再走独立业务表；其余未接回类别已在服务端关闭（见 independentRecordClosed）。
      // 完整性与记录出自同一次读取；完整性按查询涉及的月份与收支方向核对——
      // 网页导入按文件整份覆盖明细、按月汇总只覆盖文件内月份，部分月份再导入后
      // 可能出现「汇总额在、明细缺」；有金额却缺对应明细即报 partial 缺 bill-details，
      // 并保留可读记录；兼容存量有效旧数据（明细有效即完整，不论有无导入标记）。
      const ledgerState = await readLedgerState(binding.bonAccountId);
      const bill = ledgerState.bill;
      const imported = Boolean(bill && typeof bill === 'object' && !Array.isArray(bill) && bill.hasOverride === true);
      const hasDetails = ledgerHasValidDetails(ledgerState);
      const monthlyTotals = ledgerMonthlyHasTotals(ledgerState);
      if (!hasDetails && !imported && !monthlyTotals) {
        // 未导入（空账号或网页同步默认空壳）：两来源皆缺，不得报「完整/零条」。
        return bonlifeOk({ scope, completeness: 'partial',
          missingSources: ['bill-details', 'monthly-records'], records: [], updatedAt: iso() });
      }
      const queryMonths = date ? [date.slice(0, 7)] : null;
      if (ledgerScopeHasGaps(ledgerState, queryMonths)) {
        // 汇总有金额而对应明细缺失（来源不全）：partial 缺 bill-details，可读记录照常返回。
        const gapRecords = ledgerRecordsFromState(ledgerState, date || undefined);
        return bonlifeOk({
          scope, completeness: 'partial', missingSources: ['bill-details'], updatedAt: iso(),
          records: gapRecords.map((item) => ({ id: item.id, date: item.date,
            title: item.title, direction: item.direction, amount: item.amount, category: item.category })),
        });
      }
      if (!hasDetails && imported && !monthlyTotals) {
        // 已导入但明细为空且汇总无金额佐证：按空账本处理，仅此情形可报 complete。
        return bonlifeOk({ scope, completeness: 'complete', updatedAt: iso(), records: [] });
      }
      const ledgerRecords = ledgerRecordsFromState(ledgerState, date || undefined);
      return bonlifeOk({
        scope, completeness: 'complete', updatedAt: iso(),
        records: ledgerRecords.map((item) => ({ id: item.id, date: item.date,
          title: item.title, direction: item.direction, amount: item.amount, category: item.category })),
      });
    }
    const records = await readRecords(binding.bonAccountId, module, resource, date || undefined);
    return bonlifeOk({
      scope, completeness: 'complete', updatedAt: iso(),
      records: records.map(record => ({ id: record.id, date: record.date,
        ...Object.fromEntries(spec.fields.map(item => [item.key, record[item.key] ?? ''])) })),
    });
  }
  return bonlifeError('INVALID', 400);
}

function validTaskChange(value: unknown): { title: string; date: string | null } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const change = value as Record<string, unknown>;
  if (Object.keys(change).some(key => key !== 'title' && key !== 'date')) return null;
  if (typeof change.title !== 'string' || !change.title.trim() || change.title.length > 100) return null;
  const date = change.date === null || change.date === undefined ? null : change.date;
  // 军师局部修订 R1：预览日期须是真实年月日（闰年 2 月 29 可、2027-02-29/04-31/13-01 不可），
  // 且为裸 YYYY-MM-DD（commit 要据此拼 +0800 全日戳）。无效即拒绝预览、零上游写入。
  if (date !== null && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || strictCalendarDateInTimeZone(date) === null)) return null;
  return { title: change.title.trim(), date };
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
  const allowed = new Set(['module', 'action', 'target', 'change', 'date', 'timezone', 'resource', 'kind']);
  if (Object.keys(params).some(key => !allowed.has(key))) return bonlifeError('INVALID', 400);
  const scope = scopeOf(binding);
  const now = Date.now();
  if (params.resource === 'workspace') {
    const module = params.module, kind = params.kind;
    if (!nativeKind(module, kind)) return bonlifeError('INVALID', 400);
    const denied = requireModule(binding, module, true); if (denied) return denied;
    try {
      const change = params.change as Record<string, unknown>;
      if (!change || typeof change !== 'object' || Array.isArray(change)) return bonlifeError('INVALID', 400);
      const date = nativeDate(change.date);
      const fields = change.fields;
      if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(change).some(k => !['date','fields'].includes(k))) return bonlifeError('INVALID', 400);
      const edit = await inFitAccount(binding, () => planNativeEdit(module, String(kind), date, String(params.action), fields as Record<string, unknown>, typeof params.target === 'string' ? params.target : undefined));
      const previewId = randomUUID();
      const record: ActionPreview = { previewId, kind: 'action', subject, appuin, wxUin,
        bonAccountId: binding.bonAccountId, bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding),
        module, action: String(params.action), target: { projectId: edit.target, projectName: edit.after?.title ?? edit.before?.title ?? String(kind) },
        changes: { resource: 'workspace', date, native: edit }, before: edit.before, after: edit.after,
        external: { service: 'BonLife', affects: [module] }, connectionId: '', status: 'pending',
        createdAt: iso(now), updatedAt: iso(now), expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000, retainUntil: now + OPERATION_RETAIN_SECONDS * 1000 };
      await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: OPERATION_RETAIN_SECONDS });
      return bonlifeOk({ scope, id: previewId, resource: 'workspace', module, operation: record.action,
        account: accountLabel(binding), date, before: edit.before, after: edit.after, kind,
        impact: '确认后保存到 BonLife，与网页使用同一份记录。', expiresAt: record.expiresAt });
    } catch (e) { return bonlifeError('INVALID', 400, e instanceof Error ? e.message : '无法生成预览'); }
  }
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
        retainUntil: now + OPERATION_RETAIN_SECONDS * 1000,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: OPERATION_RETAIN_SECONDS });
      if (saved) {
        return bonlifeOk({
          scope, id: previewId, operation: 'add', account: accountLabel(binding),
          target: project.label, date: change.date, before: null, after: change.title,
          targetObject: record.target, afterObject: record.after,
          impact, expiresAt: record.expiresAt,
        });
      }
    }
    throw new Error('待办预览保存失败');
  }
  // 待办改删（TEA-14558 原分工）：修改/删除已有待办，与新增同一微信内确认链——预览展示前后差异，
  // 本人点击确认后只执行一次。目标待办按 id 在原连接下解析（读到真实清单与当前内容），解析失败
  // 或目标不存在即拒绝、零上游写入；未确认/取消/过期/越权由既有 claim 与门禁保证零写。
  if (params.module === 'done' && (params.action === 'update' || params.action === 'delete')) {
    const denied = requireModule(binding, 'done', true);
    if (denied) return denied;
    const connection = await readConnection(binding.bonAccountId);
    if (!connection) return bonlifeError('NOT_CONNECTED', 409, '请先连接 TickTick');
    const taskId = typeof params.target === 'string' ? params.target : '';
    if (!taskId) return bonlifeError('INVALID', 400, '请先选择要操作的待办');
    let resolved: { projects: Array<{ id: string; label: string }>; current: TickTickTask | undefined };
    try {
      resolved = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        const api = tickTickClient(connection);
        return Promise.all([listProjects(api), readAllTickTickTasks(api, [0, 2])]).then(([projects, tasks]) => ({
          projects, current: tasks.find(item => item.id === taskId),
        }));
      });
    } catch {
      return bonlifeError('SOURCE_INCOMPLETE', 503, '待办来源没查全，请稍后重试');
    }
    const current = resolved.current;
    if (!current || typeof current.projectId !== 'string' || !current.projectId) {
      return bonlifeError('INVALID', 400, '目标待办不存在');
    }
    const projectName = resolved.projects.find(item => item.id === current.projectId)?.label ?? current.projectId;
    const currentTitle = String(current.title ?? '');
    // 军师 R5 复审：类型检查前移到一切日期计算之前——修改预览的日期字段仅允许字符串或缺失
    // （null/未提供），非法类型（false、数字、对象等）在此即拒绝、零写入；taskLocalDate 不得
    // 先于类型检查接触这些值（否则数字/对象会漏进 calendarDateInTimeZone 误报 503 UPSTREAM）。
    // 真实上游故障（读取失败）仍由上方 runAccountRequest 的 catch 按原语义 503 处理，不受影响。
    if (params.action === 'update' && (invalidDateField(current.startDate) || invalidDateField(current.dueDate))) {
      return bonlifeError('INVALID', 400, '待办日期字段非法');
    }
    const currentDate = taskLocalDate(current);
    let change: { title: string; date: string | null } | null = null;
    if (params.action === 'update') {
      change = validTaskChange(params.change);
      if (!change) return bonlifeError('INVALID', 400);
    }
    // 军师复审退回：预览快照须含归属、内容、状态与完整时段（startDate/dueDate 原值、时区、全日标记），
    // 供 commit 写前重读逐项对照；只存日期前缀则同日改时／标完成核不出来。
    const before = {
      taskId, projectId: current.projectId, projectName, title: currentTitle, date: currentDate,
      startDate: typeof current.startDate === 'string' ? current.startDate : null,
      dueDate: typeof current.dueDate === 'string' ? current.dueDate : null,
      timeZone: typeof current.timeZone === 'string' ? current.timeZone : null,
      isAllDay: current.isAllDay === true,
      status: typeof current.status === 'number' ? current.status : 0,
    };
    // 军师复审退回：修改预览区分「保留日期」与「改日期」并如实提示——date 为 null 或与原日期相同＝保留
    // 原日期（含时段、不转全天）；不同＝改日期。
    const dateChanged = params.action === 'update' && change !== null && change.date !== null && change.date !== currentDate;
    // 军师复审退回 R4：预览与写入用同一目标计算——源值非法、时区非法、目标当地墙钟不存在或歧义
    // （无法唯一确定）即预览拒绝（零写入）；预览展示完整目标起止（任务当地时区墙钟）。
    let previewTarget: UpdateTarget | null = null;
    if (params.action === 'update' && change) {
      previewTarget = computeUpdateTarget(before, change.date);
      if (!previewTarget) return bonlifeError('INVALID', 400, '改期目标无法确定或源值非法');
    }
    const targetStartDisplay = previewTarget ? formatLocalDisplay(previewTarget.startMs, previewTarget.timeZone) : null;
    const targetEndDisplay = previewTarget ? formatLocalDisplay(previewTarget.dueMs, previewTarget.timeZone) : null;
    const after = params.action === 'update' && change
      ? {
          taskId, projectId: current.projectId, projectName, title: change.title,
          date: dateChanged ? change.date : currentDate, datePreserved: !dateChanged,
          targetStart: targetStartDisplay, targetEnd: targetEndDisplay,
        } : null;
    const external = {
      service: 'TickTick', operation: params.action === 'update' ? 'update-task' : 'delete-task',
      projectId: current.projectId, projectName, affects: ['TickTick', 'BonLog', 'DoneList'],
    };
    const impact = params.action === 'update' && change
      ? `修改待办「${currentTitle}」→「${change.title}」${dateChanged
          ? `，日期 ${currentDate ?? '无'} → ${change.date}，目标起止 ${targetStartDisplay ?? '无'} 至 ${targetEndDisplay ?? '无'}`
          : '，日期保留（时段不变）'}；会同步到 TickTick 和 BonLog。`
      : `删除待办「${currentTitle}」（清单「${projectName}」）；会同步到 TickTick 和 BonLog。`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const previewId = randomUUID();
      const record: ActionPreview = {
        previewId, kind: 'action', subject, appuin, wxUin, bonAccountId: binding.bonAccountId,
        bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding),
        module: 'done', action: params.action,
        target: params.action === 'delete'
          ? { projectId: current.projectId, projectName, taskId, title: currentTitle, date: currentDate }
          : { projectId: current.projectId, projectName },
        changes: params.action === 'update' && change ? { taskId, title: change.title, date: change.date,
          expectedUpdate: previewTarget ? { startMs: previewTarget.startMs, dueMs: previewTarget.dueMs,
            timeZone: previewTarget.timeZone, isAllDay: previewTarget.isAllDay, date: previewTarget.endBasisDate } : null } : { taskId },
        before, after, external, connectionId: connectionFingerprint(connection),
        status: 'pending', createdAt: iso(now), updatedAt: iso(now),
        expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000,
        retainUntil: now + OPERATION_RETAIN_SECONDS * 1000,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: OPERATION_RETAIN_SECONDS });
      if (saved) {
        return bonlifeOk({
          scope, id: previewId, operation: params.action, account: accountLabel(binding),
          ...(params.action === 'delete' ? { action: params.action, module: 'done' } : {}),
          target: projectName, date: params.action === 'update' && change ? change.date : currentDate,
          targetObject: record.target, afterObject: record.after,
          before, after, impact, expiresAt: record.expiresAt,
        });
      }
    }
    throw new Error('待办预览保存失败');
  }
  if (params.module === 'orche' && params.action === 'replan') {
    const denied = requireModule(binding, 'orche', true);
    if (denied) return denied;
    const date = typeof params.date === 'string' ? params.date : localDay(now);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bonlifeError('INVALID', 400);
    const timezone = typeof params.timezone === 'string' && params.timezone ? params.timezone : 'Asia/Shanghai';
    if (timezone !== 'Asia/Shanghai') return bonlifeError('INVALID', 400);
    const change = params.change;
    if (!change || typeof change !== 'object' || Array.isArray(change)) return bonlifeError('INVALID', 400);
    if (Object.keys(change).some(key => key !== 'reserveMinutes')) return bonlifeError('INVALID', 400);
    const reserveMinutes = (change as Record<string, unknown>).reserveMinutes;
    if (typeof reserveMinutes !== 'number' || !Number.isInteger(reserveMinutes) || reserveMinutes < 0 || reserveMinutes > 360) {
      return bonlifeError('INVALID', 400);
    }
    const ctx = await loadOrcheContext(binding.bonAccountId, new Date(now), date);
    if (!ctx.connection) {
      return ctx.connectionLoaded
        ? bonlifeError('NOT_CONNECTED', 409, '请先连接 TickTick')
        : bonlifeError('SOURCE_INCOMPLETE', 503, '待办来源没查全，请稍后重试');
    }
    const base = buildOrcheBase(ctx, date, now);
    try {
      const details = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return readTickTickPlanDetails();
      });
      if (!details || details.date !== date) base.missingSources.push('orche');
    } catch { base.missingSources.push('orche'); }
    const trial = trialReplan(base, ctx, date, reserveMinutes, now);
    const snapshot = orcheSnapshot(ctx, date);
    const impact = trial.changes.length
      ? `预留 ${reserveMinutes} 分钟；调整 ${trial.changes.length} 项记录${trial.unplaced.length ? `；${trial.unplaced.length} 项未排入` : ''}。`
      : `预留 ${reserveMinutes} 分钟；没有可执行的调整${trial.unplaced.length ? `，${trial.unplaced.length} 项未排入` : ''}。`;
    const external = { service: 'TickTick', operation: 'replan', affects: ['TickTick', 'Orche'], reserveMinutes, impact };
    for (let attempt = 0; attempt < 2; attempt++) {
      const previewId = randomUUID();
      const record: ActionPreview = {
        previewId, kind: 'orche', subject, appuin, wxUin, bonAccountId: binding.bonAccountId,
        bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding),
        module: 'orche', action: 'replan', target: { projectId: '', projectName: '今日安排' },
        changes: { reserveMinutes }, before: base.snapshot, after: { reserveMinutes, changes: trial.changes, unplaced: trial.unplaced },
        external, connectionId: connectionFingerprint(ctx.connection),
        status: 'pending', createdAt: iso(now), updatedAt: iso(now),
        expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000,
        retainUntil: now + OPERATION_RETAIN_SECONDS * 1000,
        reserve: { minutes: reserveMinutes, date, start: trial.reservation?.[0] ?? null, end: trial.reservation?.[1] ?? null },
        trialChanges: trial.changes, unfitted: trial.unplaced,
        snapshot, canCommit: trial.canCommit,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: OPERATION_RETAIN_SECONDS });
      if (saved) {
        return bonlifeOk({
          scope, id: previewId, action: 'replan', date, account: accountLabel(binding),
          reserveMinutes, canCommit: trial.canCommit, expiresAt: record.expiresAt,
          reservation: trial.reservation
            ? { start: shIso(trial.reservation[0]), end: shIso(trial.reservation[1]) }
            : null,
          changes: trial.changes, unplaced: trial.unplaced,
        });
      }
    }
    throw new Error('重排预览保存失败');
  }
  const previewModule = params.module;
  if (isFiveModule(previewModule)) {
    const denied = requireModule(binding, previewModule, true);
    if (denied) return denied;
    const resource = typeof params.resource === 'string' ? params.resource : '';
    const spec = resourceSpec(previewModule, resource);
    if (!spec) return bonlifeError('INVALID', 400);
    const operation = params.action;
    if (operation !== 'add' && operation !== 'update' && operation !== 'delete') return bonlifeError('INVALID', 400);
    // 一木只读：收支流水仅由一木经网页原导入流程落账，小工具与 PA 不提供增改删，
    // 也不生成写入草稿或预览；拒绝沿用现有 INVALID 格式，先于草稿校验与目标查找。
    if (previewModule === 'bills' && resource === 'transaction') {
      return bonlifeError('INVALID', 400, '收支流水仅由一木导入，小工具与 PA 不提供新增、修改或删除');
    }
    // 阻点 3：未接回类别的新预览入口在服务端关闭（transaction 保留上方一木只读拒绝）。
    if (previewModule === 'fit' && (resource === 'record' || resource === 'plan')) {
      const checked = validateDraft('fit', resource, operation, params.change, params.target);
      if (!checked.ok) return bonlifeError('INVALID', 400, checked.error);
      const date = checked.draft.date;
      const proposed = await inFitAccount(binding, () =>
        planFitEdit(resource, operation, checked.draft, params.target as string | undefined));
      if (!proposed) return bonlifeError('CONFLICT', 409, '请检查当天已有的运动和计划');
      const { before, after, edit } = proposed;
      const previewId = randomUUID();
      const label = spec.label;
      const record: ActionPreview = {
        previewId, kind: 'action', subject, appuin, wxUin, bonAccountId: binding.bonAccountId,
        bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding), module: 'fit', action: operation,
        target: { projectId: edit.recordId, projectName: label }, changes: { ...edit }, before, after,
        external: { service: 'BonFit', operation, affects: ['fit'] },
        connectionId: '', status: 'pending', createdAt: iso(now), updatedAt: iso(now),
        expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000, retainUntil: now + OPERATION_RETAIN_SECONDS * 1000,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: OPERATION_RETAIN_SECONDS });
      if (!saved) throw new Error('运动预览保存失败');
      return bonlifeOk({ scope, id: previewId, operation, account: accountLabel(binding), module: 'fit', resource,
        target: before ? label + '/' + before.id : label, date, before, after, expiresAt: record.expiresAt,
        impact: (operation === 'delete' ? '删除' : operation === 'update' ? '修改' : '新增') +
          ' BonFit ' + date + ' 的「' + (after ?? before)!.project + '」。' });
    }
    if (independentRecordClosed(previewModule, resource)) {
      return bonlifeError('FORBIDDEN', 403, INDEPENDENT_RECORD_CLOSED_MESSAGE);
    }
    // 心情/眼睛（TEA-14557 fd932284；眼睛对齐前端 d888a3b0）：记录编号＝日期（每账号每天一条）；
    // update/delete 目标编号须等于该日。预览只生成快照与版本基线，零写入；写入在 commit 经 SAVE_WELL
    // 完成（写一次回执＋逐版本核对）。眼睛预览目标回「眼睛」，与前端 data.target 核对一致。
    if (previewModule === 'well' && (resource === 'mood' || resource === 'eyes')) {
      const kind: WellKind = resource;
      const label = kind === 'eyes' ? '眼睛' : '心情';
      const validated = validateDraft('well', kind, operation, params.change,
        operation === 'add' ? undefined : params.target);
      if (!validated.ok) return bonlifeError('INVALID', 400, validated.error);
      const date = validated.draft.date;
      let baseRevision = '';
      let beforeText = '';
      if (operation !== 'add') {
        if (String(params.target ?? '') !== date) return bonlifeError('INVALID', 400, '目标记录不存在或已变化');
        const current = await readMoodEntry(binding.bonAccountId, date, kind);
        if (!current) return bonlifeError('INVALID', 400, '目标记录不存在或已变化');
        baseRevision = current.revision;
        beforeText = current.text;
      } else {
        // R1·清空再新增：新增也读取该日现值作版本基线——清空后字段保留空文本与版本，再新增须沿用
        // 该空值当前版本，否则 SAVE_WELL 版本核对必冲突；已有非空记录时拒绝新增，保护原内容。
        const current = await readMoodEntry(binding.bonAccountId, date, kind);
        if (current && current.text) return bonlifeError('INVALID', 400, `该日已有${label}记录，请修改或先清空`);
        baseRevision = current?.revision ?? '';
      }
      const text = operation === 'delete' ? '' : (validated.draft.fields.text ?? '');
      const recordId = date;
      // R1·丢回包恢复：写前持久关联操作号与 mutationId（存于预览快照），恢复时按原号只读核对。
      const mutationId = randomUUID();
      const before = operation === 'add' ? null : { id: recordId, date, text: beforeText };
      const after = operation === 'delete' ? null : { id: recordId, date, text };
      const impact = operation === 'add' ? `新增「${label}」，日期 ${date}。`
        : operation === 'update' ? `修改「${label}」，日期 ${date}。`
        : `清空「${label}」记录，日期 ${date}。`;
      const previewId = randomUUID();
      const record: ActionPreview = {
        previewId, kind: 'action', subject, appuin, wxUin, bonAccountId: binding.bonAccountId,
        bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding),
        module: 'well', action: operation,
        target: { projectId: recordId, projectName: label, resource, date, title: label },
        changes: { resource: kind, recordId, baseRevision, date, fields: { text }, mutationId },
        before, after,
        external: { service: 'BonLife', operation, affects: ['well'] },
        connectionId: '', status: 'pending', createdAt: iso(now), updatedAt: iso(now),
        expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000,
        retainUntil: now + OPERATION_RETAIN_SECONDS * 1000,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: OPERATION_RETAIN_SECONDS });
      if (saved) {
        return bonlifeOk({
          scope, id: previewId, operation, action: operation, account: accountLabel(binding), module: 'well', resource: kind,
          target: label, date, before, after, impact, expiresAt: record.expiresAt,
        });
      }
      throw new Error(`${label}预览保存失败`);
    }
    const validated = validateDraft(previewModule, resource, operation, params.change,
      operation === 'add' ? undefined : params.target);
    if (!validated.ok) return bonlifeError('INVALID', 400, validated.error);
    let before: StoredRecord | null = null;
    let baseRevision = '';
    let createdAt = iso(now);
    if (operation !== 'add') {
      const current = await findRecord(binding.bonAccountId, previewModule, resource, String(params.target));
      if (!current) return bonlifeError('INVALID', 400, '目标记录不存在或已变化');
      before = current;
      baseRevision = current.revision ?? '';
      createdAt = current.createdAt ?? iso(now);
    }
    const recordId = operation === 'add' ? randomUUID() : String(params.target);
    const afterRecord: StoredRecord | null = operation === 'delete' ? null : {
      id: recordId, date: validated.draft.date, ...validated.draft.fields,
      revision: newRevision(), createdAt, updatedAt: iso(now),
    };
    const label = resourceLabel(previewModule, resource);
    const impact = operation === 'add' ? `新增到「${label}」，日期 ${validated.draft.date}。`
      : operation === 'update' ? `修改「${label}」，日期 ${validated.draft.date}。`
      : `删除「${label}」记录。`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const previewId = randomUUID();
      const record: ActionPreview = {
        previewId, kind: 'action', subject, appuin, wxUin, bonAccountId: binding.bonAccountId,
        bindingId: binding.bindingId, authVersion: bindingAuthVersion(binding),
        module: previewModule, action: operation, target: { projectId: recordId, projectName: label },
        changes: { resource, recordId, baseRevision, createdAt, date: validated.draft.date, fields: validated.draft.fields },
        before: publicRecord(before, spec), after: publicRecord(afterRecord, spec),
        external: { service: 'BonLife', operation, affects: [previewModule] },
        connectionId: '', status: 'pending', createdAt: iso(now), updatedAt: iso(now),
        expiresAt: now + BONLIFE_PREVIEW_TTL_SECONDS * 1000,
        retainUntil: now + OPERATION_RETAIN_SECONDS * 1000,
      };
      const saved = await rawKv.set(bonlifePreviewKey(previewId), record, { nx: true, ex: OPERATION_RETAIN_SECONDS });
      if (saved) {
        return bonlifeOk({
          scope, id: previewId, operation, account: accountLabel(binding),
          target: record.target, date: validated.draft.date,
          before: publicRecord(before, spec), after: publicRecord(afterRecord, spec),
          impact, expiresAt: record.expiresAt,
        });
      }
    }
    throw new Error('记录预览保存失败');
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
  const finished = await rawKv.eval(UPDATE_BONLIFE_PREVIEW, [bonlifePreviewKey(preview.previewId), wxBindKey(preview.subject),
    ...(ackableReceipt(preview) ? [pendingOpsKey(preview.bindingId)] : [])], [
    'finish', String(Date.now()), iso(), preview.bindingId, String(preview.authVersion), status, JSON.stringify(result),
  ]);
  if (codeOf(finished) !== 1) throw new Error('预览终态保存失败');
  preview.status = status;
  preview.result = result;
}

// TEA-14557 操作归属契约：commit/result 回包回显鉴权后查得的原操作号与模块，
// 并透传记录里存储的原预览起止（与预览回包 reservation 同为 +08:00 ISO 口径，时区不丢）。
// 记录缺 reserve（旧回包）时省略 reservation 字段——前端保持待核对、不推算；
// start/end 均为 null 表示该操作明确没有预留时段，返回显式 null；形状不全不补造。
function orcheIdentityFields(preview: ActionPreview): Record<string, unknown> {
  const fields: Record<string, unknown> = { id: preview.previewId, module: preview.module };
  const reserve = preview.reserve;
  if (reserve) {
    if (typeof reserve.start === 'number' && typeof reserve.end === 'number') {
      fields.reservation = { start: shIso(reserve.start), end: shIso(reserve.end) };
    } else if (reserve.start === null && reserve.end === null) {
      fields.reservation = null;
    }
  }
  return fields;
}

function previewOutcome(preview: ActionPreview, scope: string): BonlifeResponse {
  // D.1 首审修正：从未领取（status pending——领取会原子转为 committing）且已到期的
  // 预览，原号查询按期限语义返回 expired（expiresAt <= now，与绑定确认同口径；
  // 纯计算、零写入，不改存储状态）。已发出待核实（uncertain/committing）、部分完成
  // （partial）、已完成（done）等状态一律不误判过期。
  // D.1 首审修正：从未领取（status pending——领取会原子转为 committing）且已到期的
  // 预览，原号查询按期限语义返回 expired（expiresAt <= now，与绑定确认同口径；
  // 纯计算、零写入，不改存储状态）。已发出待核实（uncertain/committing）、部分完成
  // （partial）、已完成（done）等状态一律不误判过期。
  const neverClaimedExpired = preview.status === 'pending' && preview.expiresAt <= Date.now();
  const state = neverClaimedExpired ? 'expired' : stateOf(preview.status);
  if (preview.kind === 'orche') {
    const result = (preview.result ?? {}) as Record<string, unknown>;
    return bonlifeOk({
      scope, state,
      ...orcheIdentityFields(preview),
      ...(state === 'pending' ? { progress: 'verifying' } : {}),
      changes: Array.isArray(result.changes) ? result.changes : (preview.trialChanges ?? []),
      failures: Array.isArray(result.failures) ? result.failures : [],
      ...(typeof result.webReadback === 'string' ? { webReadback: result.webReadback } : {}),
      ...(typeof result.webReadbackSource === 'string' ? { webReadbackSource: result.webReadbackSource } : {}),
    });
  }
  // 服务端回读专用的版本与账本快照内部字段不随响应外露（含旧账本时期的快照键）。
  const hiddenResultKeys = new Set(['committedRevision', 'committedBillNormalized', 'committedMonthlyNormalized', 'committedLedgerRev', 'startMs', 'dueMs']);
  const exposed = preview.result
    ? Object.fromEntries(Object.entries(preview.result).filter(([key]) => !hiddenResultKeys.has(key)))
    : null;
  // R1/E1 结果与确认回包都回显同一组原预览核对字段，不从 result 自造目标。
  const before = preview.before as Record<string, unknown> | null;
  const target = preview.module === 'done' && preview.action === 'delete'
    ? { ...preview.target, title: before?.title, date: before?.date } : preview.target;
  const enriched = preview.module === 'done' && preview.action === 'delete' && exposed
    ? { ...exposed, title: before?.title, date: before?.date } : exposed;
  return bonlifeOk({
    scope, state, id: preview.previewId, module: preview.module, action: preview.action,
    target, before: preview.before, after: preview.after,
    ...(preview.module === 'well' || preview.module === 'fit' || preview.changes.native ? { resource: preview.changes.resource, date: preview.changes.date } : {}),
    ...(enriched ? { result: enriched } : {}),
  });
}



async function retainCompletedOperation(preview: ActionPreview, binding: WxBinding): Promise<void> {
  const supported = ackableReceipt(preview);
  if (!supported) return;
  const retainUntil = preview.retainUntil ?? 0;
  if (retainUntil <= Date.now()) return;
  const latest = await rawKv.get<ActionPreview>(bonlifePreviewKey(preview.previewId));
  if (!latest || latest.status !== 'done') return;
  const verified = latest.module === 'well' ? latest.result?.readbackVerified === true
    : latest.action !== 'delete' || latest.result?.deleted === true;
  if (!verified) return;
  const registered = await rawKv.eval(REGISTER_BONLIFE_PENDING, [
    pendingOpsKey(binding.bindingId), wxBindKey(preview.subject), bonlifePreviewKey(preview.previewId),
  ], [binding.bindingId, binding.bonAccountId, String(bindingAuthVersion(binding)),
    preview.previewId, preview.module, preview.action, String(retainUntil), String(Date.now())]);
  if (codeOf(registered) !== 1) throw new Error('完成结果逐笔登记失败');
}

async function markPendingOperation(binding: WxBinding, preview: ActionPreview): Promise<void> {
  if (ackableReceipt(preview)) {
    const latest = await rawKv.get<ActionPreview>(bonlifePreviewKey(preview.previewId));
    if (!latest || latest.status !== 'uncertain') return;
    const registered = await rawKv.eval(REGISTER_BONLIFE_PENDING, [
      pendingOpsKey(binding.bindingId), wxBindKey(preview.subject), bonlifePreviewKey(preview.previewId),
    ], [binding.bindingId, binding.bonAccountId, String(bindingAuthVersion(binding)),
      preview.previewId, preview.module, preview.action, String(preview.retainUntil ?? 0), String(Date.now())]);
    if (codeOf(registered) !== 1) throw new Error('待核结果逐笔登记失败');
    return;
  }
  // 已批准的 R1＋E1 范围之外保持既有单槽恢复语义，不强制 Orche／心情改为收讫。
  const bindingId = binding.bindingId, previewId = preview.previewId;
  const module = preview.module as 'orche' | 'done' | FiveModule;
  const retainUntil = preview.retainUntil ?? (Date.now() + OPERATION_RETAIN_SECONDS * 1000);
  const current = await rawKv.get<{ previewId?: string; module?: string }>(pendingOpKey(bindingId));
  if (current?.previewId === previewId && current.module === module) return;
  const remaining = retainUntil - Date.now();
  if (remaining <= 0) return;
  await rawKv.set(pendingOpKey(bindingId), { previewId, module, updatedAt: iso(), retainUntil }, { px: remaining });
}

async function clearPendingOperation(binding: WxBinding, preview: ActionPreview): Promise<void> {
  if (ackableReceipt(preview)) return;
  await rawKv.eval(CLEAR_PENDING_OP, [pendingOpKey(binding.bindingId)], [preview.previewId]);
}

export async function bonlifeAckResult(subject: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  if (Object.keys(params).length !== 1 || typeof params.id !== 'string' || !PREVIEW_ID.test(params.id)) {
    return bonlifeError('INVALID', 400);
  }
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(params.id));
  const scope = scopeOf(binding);
  if (preview?.changes.native && preview.subject === subject && preview.bindingId === binding.bindingId
      && preview.bonAccountId === binding.bonAccountId && preview.authVersion === bindingAuthVersion(binding)) {
    const denied = requireModule(binding, preview.module, false); if (denied) return denied;
    if ((preview.retainUntil ?? 0) <= Date.now() || !['done','failed','cancelled','expired'].includes(preview.status)) return bonlifeOk({scope,id:params.id,state:'rejected'});
    if (preview.status === 'done' && !await inFitAccount(binding, () => verifyNativeEdit(preview.changes.native as NativeEdit))) return bonlifeOk({scope,id:params.id,state:'rejected'});
    await clearPendingOperation(binding, preview);
    return bonlifeOk({scope,id:params.id,state:'acked'});
  }

  if (!preview || preview.subject !== subject || preview.bindingId !== binding.bindingId
    || preview.bonAccountId !== binding.bonAccountId || preview.authVersion !== bindingAuthVersion(binding)
    || preview.status !== 'done' || !bindingModules(binding).modules.includes(preview.module)) {
    return bonlifeOk({ scope, id: params.id, state: 'rejected' });
  }
  const verified = preview.module === 'done' ? verifiedTodoReceipt(preview)
    : preview.module === 'well' && preview.action === 'add' && preview.changes.resource === 'eyes'
      && preview.result?.readbackVerified === true;
  if (!verified) return bonlifeOk({ scope, id: params.id, state: 'rejected' });
  const retainSeconds = Math.ceil(((preview.retainUntil ?? 0) - Date.now()) / 1000);
  const already = await rawKv.get<string>(receiptKey(binding.bindingId, params.id));
  if (already === scope) return bonlifeOk({ scope, id: params.id, state: 'acked' });
  if (retainSeconds <= 0) return bonlifeOk({ scope, id: params.id, state: 'expired' });
  const acked = await rawKv.eval(ACK_BONLIFE_PENDING, [
    pendingOpsKey(binding.bindingId), wxBindKey(subject), bonlifePreviewKey(params.id), receiptKey(binding.bindingId, params.id),
  ], [binding.bindingId, binding.bonAccountId, String(bindingAuthVersion(binding)), params.id, String(Date.now()), scope, String(retainSeconds)]);
  if (codeOf(acked) === 0 && (preview.retainUntil ?? 0) <= Date.now()) return bonlifeOk({ scope, id: params.id, state: 'expired' });
  return bonlifeOk({ scope, id: params.id, state: codeOf(acked) === 1 || codeOf(acked) === 2 ? 'acked' : 'rejected' });
}


export async function bonlifeCommit(subject: string, params: Record<string, unknown>): Promise<BonlifeResponse> {
  // D.1 第 2 步：params 仅接受 {id} 或 {id, confirmation}——只带 id 的旧客户端请求
  // 不在这里拒绝，而是走完整既有门禁后由默认拒绝闸门统一处理（PERSONAL_CONFIRMATION）。
  const paramKeys = Object.keys(params).filter(key => key !== 'confirmation');
  if (paramKeys.length !== 1 || paramKeys[0] !== 'id' || typeof params.id !== 'string' || !PREVIEW_ID.test(params.id)) {
    return bonlifeError('INVALID', 400);
  }
  const binding = await activeBinding(subject);
  if (!binding) return bonlifeError('UNBOUND', 403, '请先绑定 BonLife 账号');
  const scope = scopeOf(binding);
  const preview = await rawKv.get<ActionPreview>(bonlifePreviewKey(params.id));
  if (!preview || preview.subject !== subject) return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
  if (preview.module === 'fit' && isFitEdit(preview.changes) &&
      (preview.bindingId !== binding.bindingId || preview.bonAccountId !== binding.bonAccountId ||
       preview.authVersion !== bindingAuthVersion(binding))) return bonlifeError('ACCESS', 403);
  // 阻点 3：未接回类别的旧预览（含已提交过的）在 claim 之前一律拒绝——不改预览
  // 状态、不发生任何写入；一木流水卡由下方专门检查处理。
  if (closedPreview(preview)) {
    return bonlifeError('FORBIDDEN', 403, '该类别尚未接回原网页数据源，旧预览提交已关闭，未发生任何写入');
  }
  if (preview.status !== 'pending') {
    // 重绑后旧确认像 result 一样先核绑定、账号和授权版本，再返历史内容。
    if (preview.bindingId !== binding.bindingId || preview.authVersion !== bindingAuthVersion(binding)
      || preview.bonAccountId !== binding.bonAccountId) {
      return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
    }
    // 一木只读：旧的非待确认流水卡同样不返历史内容（不回传卡片或快照）。
    if (isYimuReadonlyCard(preview)) {
      return bonlifeError('INVALID', 400, '收支流水仅由一木导入，旧流水卡不再确认，未发生任何写入');
    }
    return previewOutcome(preview, scope);
  }
  // 一木只读：旧待确认同样拒绝——在 claim 之前拦截，不改预览状态、不发生任何写入。
  if (isYimuReadonlyCard(preview)) {
    return bonlifeError('INVALID', 400, '收支流水仅由一木导入，旧流水卡不再确认，未发生任何写入');
  }
  // 整版复审返修（军师 01a2a506 反例、队长批准的局部修正）：预览后仅撤写权（授权版本不变）时，
  // 下方 claim 只核绑定状态/编号/授权版本而漏判，提交仍会写入。现于原子确认前复核当前模块写权——
  // 拒则 403 ACCESS、零写、预览不消费。仅在 bonlife 确认处增此复核，不改共享授权模型、发放或版本
  // 策略；复核置于 TS 层、先于任何存储写入，Lua（SAVE_WELL）与 libSQL（writeRecord）两条写路行为一致。
  // 既有绑定状态与授权版本校验全部保留（撤权同时递增版本时仍由 claim 拦截，双保险）。
  if (isFiveModule(preview.module)) {
    const writeDenied = requireModule(binding, preview.module, true);
    if (writeDenied) return writeDenied;
  }
  // 微信内确认（bon 决定·队长 10:58·和 BonFit/TEA-14564 同一机制）：到达这里的提交均已通过
  // 绑定、预览归属/状态、五模块关闭（FORBIDDEN）与一木只读门禁；确认链＝微信已验签小工具主体
  // （路由层 AUTH 门禁）＋本预览快照＋下方原子 claim（只消费一次）。服务身份（PA/agent，非
  // miniTool）在路由层即被拒；裸 id 无有效 pending 预览返 404。D.1 独立证明门禁不再适用于
  // 这些类别——本人点击由小工具控制，微信签名证明调用来源（与 BonFit commit-bonfit-day 同构）。
  let planSeqAtCommit: number | undefined;
  if (preview.kind === 'orche') {
    try {
      const seq = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return accountKv.get<number>(PLAN_SAVE_SEQ_KEY);
      });
      const value = Number(seq);
      if (!Number.isFinite(value)) throw new Error('missing seq');
      planSeqAtCommit = value;
    } catch {
      return bonlifeError('NOT_EXECUTED', 503, '排期序号暂不可用，本次未执行任何写入，请稍后重试');
    }
  }
  const now = Date.now();
  const claim = await rawKv.eval(UPDATE_BONLIFE_PREVIEW, [bonlifePreviewKey(preview.previewId), wxBindKey(subject),
    ...(ackableReceipt(preview) ? [pendingOpsKey(binding.bindingId)] : [])], [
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
  if (preview.changes.native) {
    const edit = preview.changes.native as NativeEdit;
    await markPendingOperation(binding, preview);
    let state: ActionPreview['status'] = 'uncertain';
    try {
      const result = await inFitAccount(binding, () => writeNativeEdit(edit));
      state = result === 'conflict' ? 'failed' : await inFitAccount(binding, () => verifyNativeEdit(edit)) ? 'done' : 'uncertain';
    } catch { /* A lost response is resolved through the existing result endpoint. */ }
    const receipt = state === 'done' ? { resource: 'workspace', module: edit.module, kind: edit.kind, operation: edit.operation, date: edit.date, record: edit.after, readbackVerified: true } : { resource: 'workspace', code: state === 'failed' ? 'CONFLICT' : 'PENDING_VERIFY' };
    await finishPreview(preview, state, receipt);
    return previewOutcome(preview, scope);
  }
  if (preview.module === 'fit' && isFitEdit(preview.changes)) {
    const edit = preview.changes;
    let state: 'done' | 'failed' | 'uncertain' = 'uncertain';
    try {
      const saved = await inFitAccount(binding, () => writeFitEdit(edit));
      if (!saved) state = 'failed';
      else if (await inFitAccount(binding, () => verifyFitEdit(edit))) state = 'done';
    } catch {
      // The response may have been lost after SAVE_LIFE_ENTRY. Only re-read, never resubmit.
    }
    await finishPreview(preview, state, state === 'done' ? fitReceipt(preview) : {});
    if (state === 'uncertain') await markPendingOperation(binding, preview);
    return previewOutcome(preview, scope);
  }
  if (preview.kind === 'orche') return commitOrche(preview, scope, binding, planSeqAtCommit);
  if (preview.module === 'well' && (String(preview.changes.resource ?? '') === 'mood' || String(preview.changes.resource ?? '') === 'eyes')) {
    return commitMood(preview, scope, binding, String(preview.changes.resource) as WellKind);
  }
  if (isFiveModule(preview.module)) return commitFiveRecord(preview, scope, binding);
  if (preview.module === 'done' && preview.action === 'update') return commitTodoUpdate(preview, scope, binding);
  if (preview.module === 'done' && preview.action === 'delete') return commitTodoDelete(preview, scope, binding);
  return commitTodoAdd(preview, scope, binding);
}

function fitReceipt(p: ActionPreview) {
  return { module: 'fit', resource: p.changes.resource, date: p.changes.date, operation: p.action,
    recordId: p.changes.recordId, record: p.after, readback: p.after, readbackVerified: true };
}

async function commitFiveRecord(preview: ActionPreview, scope: string, binding: WxBinding): Promise<BonlifeResponse> {
  const module = preview.module as FiveModule;
  const resource = String(preview.changes.resource ?? '');
  const operation = preview.action as Operation;
  const spec = resourceSpec(module, resource);
  const recordId = String(preview.changes.recordId ?? '');
  const baseRevision = String(preview.changes.baseRevision ?? '');
  if (!spec || !recordId) {
    await finishPreview(preview, 'failed', { code: 'INVALID' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'INVALID' } });
  }
  const nowIso = iso();
  const nextRecord: StoredRecord | null = operation === 'delete' ? null : {
    id: recordId, date: String(preview.changes.date ?? ''),
    ...(preview.changes.fields as Record<string, string>),
    revision: newRevision(),
    createdAt: operation === 'update' ? String(preview.changes.createdAt ?? nowIso) : nowIso,
    updatedAt: nowIso,
  };
  let written;
  try {
    written = await writeRecord(binding.bonAccountId, module, resource, operation, recordId, baseRevision, nextRecord);
  } catch {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY' });
    // 异常归属到实际模块（不再固定记 done），重开时能找到正确模块和核实结果。
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY' } });
  }
  if (written.conflict) {
    await finishPreview(preview, 'failed', { code: 'REVISION_CONFLICT' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'REVISION_CONFLICT' } });
  }
  if (!written.ok) {
    const code = written.missing ? 'RECORD_MISSING' : 'RECORD_WRITE_FAILED';
    await finishPreview(preview, 'failed', { code });
    return bonlifeOk({ scope, state: 'conflict', result: { code } });
  }
  // committedRevision 仅供回读做版本核对，不进入对外的确认响应。
  const result = { recordId, operation, module, resource, record: publicRecord(written.record, spec) };
  const stored = { ...result, committedRevision: String(written.record?.revision ?? '') };
  await finishPreview(preview, 'done', stored);
  await clearPendingOperation(binding, preview);
  await retainCompletedOperation(preview, binding);
  return previewOutcome(preview, scope);
}

async function commitTodoAdd(preview: ActionPreview, scope: string, binding: WxBinding): Promise<BonlifeResponse> {
  // 军师局部修订 R1：旧预览（修复前创建）也可能带非法日期（如 2027-02-29、2027-04-31、2027-13-01）。
  // 首次写前校验真实年月日——无效即拒绝、零上游写入（连连接/清单读取都不发生）；新预览已在
  // validTaskChange 拦下，这里兜住旧预览。已发出（待核实）的操作不受影响——本检查只拦首次写前的
  // pending 预览，uncertain 预览走原号只读核实路径。
  const previewDate = typeof preview.changes.date === 'string' ? preview.changes.date : null;
  if (previewDate !== null && strictCalendarDateInTimeZone(previewDate) === null) {
    await finishPreview(preview, 'failed', { code: 'INVALID_DATE' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'INVALID_DATE' } });
  }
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
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY' } });
  }
  if (!created || typeof created.id !== 'string' || !created.id) {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY' });
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY' } });
  }
  let readback: TickTickTask | null = null;
  try {
    readback = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return api.getTask(project!.id, created.id);
    });
  } catch { readback = null; }
  // 微信内确认（新增待办）回读核实：任务号/清单/标题＋实际日期逐项一致才可报完成。
  // 日期用 saveVerifyDateConsistent 按原待办查询时区口径核对，区分「确实无日期」（两侧均无）
  // 与「日期无法核实」（字段存在但不可解析或与预览不符）——后者不得报完成；不符或读取失败
  // 转待核实并保留待查标记（原操作号、任务号、清单号供后续只读核实），不再创建。
  if (!readback || readback.id !== created.id || readback.projectId !== project.id || readback.title !== title
      || !saveVerifyDateConsistent(readback, date)) {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY', taskId: created.id, projectId: project.id });
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY', taskId: created.id, projectId: project.id } });
  }
  const result = {
    taskId: readback.id, projectId: readback.projectId, projectName: project.name,
    title: readback.title, date, status: typeof readback.status === 'number' ? readback.status : 0,
    startDate: readback.startDate, dueDate: readback.dueDate,
    timeZone: readback.timeZone, isAllDay: readback.isAllDay === true,
  };
  await finishPreview(preview, 'done', result);
  await clearPendingOperation(binding, preview);
  await retainCompletedOperation(preview, binding);
  return previewOutcome(preview, scope);
}

// 军师复审退回：从 TickTick 客户端错误消息前缀解析实际 HTTP 状态码——「TickTick 」后紧跟的三位数
// 即 HTTP 状态（如「TickTick 404: …」「TickTick 503: …」），网络错误为「TickTick 读取/写入请求失败」
// 无状态码。只认状态码本身，绝不从错误正文匹配 404（503 正文含「TickTick 404」不得误判为不存在）。
function tickTickHttpStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const m = /^TickTick (\d{3})\b/.exec(error.message);
  return m ? Number(m[1]) : undefined;
}
// 删除回读（军师复审退回）：只有原任务 GET 返回实际 HTTP 404 才确证删除（gone）；回读到原任务＝present；
// 204／200 返 null／空对象／其他任务／读取失败（非 404）一律 error——均不确证删除，保号待查、不再删。
async function readTaskGone(connection: TickTickConnection, projectId: string, taskId: string,
  accountId: string): Promise<'gone' | 'present' | 'error'> {
  try {
    const task = await runAccountRequest(() => {
      authorizeAccountScope(accountId);
      return tickTickClient(connection).getTask(projectId, taskId);
    });
    return task && task.id === taskId ? 'present' : 'error';
  } catch (error) {
    return tickTickHttpStatus(error) === 404 ? 'gone' : 'error';
  }
}

// ---- 军师复审退回 R4：严格时区计算（改期预览／写入／回读统一口径） ----

// 严格校验时区名：无效名（Bad/Zone 等）Intl 会抛 RangeError → 非法。
function validTimeZoneName(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

// 严格解析 YYYY-MM-DD：不存在的日期（2027-02-29 等）经 Date.UTC 往返核对直接拒绝，
// 不依赖 Date.parse 的溢出进位（V8 会把 2027-02-29 静默解析成 03-01）。
function strictDateParts(value: string): { y: number; mo: number; d: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const y = Number(value.slice(0, 4));
  const mo = Number(value.slice(5, 7));
  const d = Number(value.slice(8, 10));
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return { y, mo, d };
}

// 两个严格有效日期的整天差（to 减 from）；任一非法返回 null。
function strictDayDiff(from: string, to: string): number | null {
  const a = strictDateParts(from);
  const b = strictDateParts(to);
  if (!a || !b) return null;
  return Math.round((Date.UTC(b.y, b.mo - 1, b.d) - Date.UTC(a.y, a.mo - 1, a.d)) / 86_400_000);
}

// instant 在指定时区的当地年月日时分秒（hourCycle h23，午夜为 0 不是 24）。
function zonedParts(ms: number, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const get = (type: string): number => Number(parts.find((item) => item.type === type)?.value);
    const y = get('year'); const mo = get('month'); const d = get('day');
    const h = get('hour'); const mi = get('minute'); const s = get('second');
    if (![y, mo, d, h, mi, s].every((value) => Number.isFinite(value))) return null;
    return { y, mo, d, h, mi, s };
  } catch {
    return null;
  }
}

// 某 instant 所在时区的偏移（毫秒，东正）；毫秒截断（偏移为分钟级整）。
function zoneOffsetAt(ms: number, timeZone: string): number | null {
  const parts = zonedParts(ms, timeZone);
  if (!parts) return null;
  return Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s) - Math.floor(ms / 1000) * 1000;
}

// 按指定时区把当地墙钟构造为 instant（军师 R4）：墙钟出现两次（DST 秋季回拨）或不存在
// （DST 春季拨快）都属「无法唯一确定」返回 null；唯一对应才返回。结果只取决于任务时区与
// 墙钟本身，与进程时区无关。
function wallClockToInstant(y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number,
  timeZone: string): number | null {
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const matches = new Set<number>();
  for (const probe of [wallAsUtc - 86_400_000, wallAsUtc, wallAsUtc + 86_400_000]) {
    const offset = zoneOffsetAt(probe, timeZone);
    if (offset === null) continue;
    const candidate = wallAsUtc - offset;
    const parts = zonedParts(candidate, timeZone);
    if (parts && parts.y === y && parts.mo === mo && parts.d === d
        && parts.h === h && parts.mi === mi && parts.s === s) {
      matches.add(candidate);
    }
  }
  return matches.size === 1 ? Array.from(matches)[0] : null;
}

// 源日期值三种样式：anchored（带时区后缀，instant 精确）、floating（无时区后缀，墙钟按任务
// 时区解释）、dateOnly（仅日期，当地午夜墙钟）。
interface AnchoredSource { style: 'anchored'; ms: number }
interface FloatingSource { style: 'floating'; y: number; mo: number; d: number; h: number; mi: number; s: number; ms: number; noSeconds: boolean }
interface DateOnlySource { style: 'dateOnly'; y: number; mo: number; d: number }
type SourceDate = AnchoredSource | FloatingSource | DateOnlySource;

// 军师 R5：秒可省略（T HH:mm），省秒按零秒核对——兼容旧版可改的 `09:00+0800` 和 `17:00Z`；
// 偏移范围与旧版 strictCalendarDateInTimeZone 一致（时≤23、分≤59），`+25:00` 等越界偏移拒绝。
// 分组序号不变（anchored 1–8、floating 1–7）。
const ANCHORED_SOURCE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2}|[+-]\d{4})$/;
const FLOATING_SOURCE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
const PAD4 = (value: number): string => String(value).padStart(4, '0');
const PAD2 = (value: number): string => String(value).padStart(2, '0');
const FRACTION_MS = (fraction: string | undefined): number => (fraction ? Number(fraction.slice(0, 3).padEnd(3, '0')) : 0);

// 严格解析源日期值（军师 R4：非法源值零写）：anchored 校验日历＋时分秒范围＋时区后缀；
// floating／dateOnly 校验日历＋时分秒范围。格式不完整、日历不存在、时间越界一律 null。
function parseSourceDate(value: string): SourceDate | null {
  let m = ANCHORED_SOURCE_RE.exec(value);
  if (m) {
    const cal = strictDateParts(`${m[1]}-${m[2]}-${m[3]}`);
    const h = Number(m[4]); const mi = Number(m[5]);
    const s = m[6] !== undefined ? Number(m[6]) : 0; // 军师 R5：省秒按零秒核对。
    if (!cal || h > 23 || mi > 59 || s > 59) return null;
    let offsetMs: number;
    if (m[8] === 'Z') {
      offsetMs = 0;
    } else {
      const sign = m[8][0] === '-' ? -1 : 1;
      const body = m[8].slice(1).replace(':', '');
      const oh = Number(body.slice(0, 2)); const om = Number(body.slice(2, 4));
      // 军师 R5：偏移范围与旧版 strictCalendarDateInTimeZone 一致——时≤23、分≤59。
      if (oh > 23 || om > 59) return null;
      offsetMs = sign * (oh * 3_600_000 + om * 60_000);
    }
    return { style: 'anchored', ms: Date.UTC(cal.y, cal.mo - 1, cal.d, h, mi, s, FRACTION_MS(m[7])) - offsetMs };
  }
  m = FLOATING_SOURCE_RE.exec(value);
  if (m) {
    const cal = strictDateParts(`${m[1]}-${m[2]}-${m[3]}`);
    const h = Number(m[4]); const mi = Number(m[5]);
    const s = m[6] !== undefined ? Number(m[6]) : 0;
    if (!cal || h > 23 || mi > 59 || s > 59) return null;
    return { style: 'floating', y: cal.y, mo: cal.mo, d: cal.d, h, mi, s, ms: FRACTION_MS(m[7]), noSeconds: m[6] === undefined };
  }
  const dateOnly = strictDateParts(value);
  if (dateOnly) return { style: 'dateOnly', y: dateOnly.y, mo: dateOnly.mo, d: dateOnly.d };
  return null;
}

// 源值解析为任务时区 instant：anchored 直接用其偏移；floating／dateOnly 按任务时区解释墙钟
// （不依赖进程时区）。墙钟在任务时区不存在或歧义（无法唯一确定）返回 null。
function resolveSourceInstant(source: SourceDate, timeZone: string): number | null {
  if (source.style === 'anchored') return source.ms;
  if (source.style === 'floating') {
    return wallClockToInstant(source.y, source.mo, source.d, source.h, source.mi, source.s, source.ms, timeZone);
  }
  return wallClockToInstant(source.y, source.mo, source.d, 0, 0, 0, 0, timeZone);
}

// 当地日期平移整天（UTC 算术，跨 DST／时区精确）。
function addCalendarDays(y: number, mo: number, d: number, delta: number): { y: number; mo: number; d: number } | null {
  const base = Date.UTC(y, mo - 1, d);
  if (!Number.isFinite(base)) return null;
  const next = new Date(base + delta * 86_400_000);
  if (!Number.isFinite(next.getTime())) return null;
  return { y: next.getUTCFullYear(), mo: next.getUTCMonth() + 1, d: next.getUTCDate() };
}

// 目标写入文本保留源样式：anchored→ISO Z instant；floating→墙钟；dateOnly→日期。等价 UTC／
// +0800 表示在核实端按同一 instant 通过，保留样式避免改变任务语义（floating 任务不变成固定 instant）。
// 军师 R5：省秒的 floating 源值输出保留省秒样式（墙钟语义不变）。
function formatTargetText(style: SourceDate['style'], shifted: { y: number; mo: number; d: number },
  h: number, mi: number, s: number, ms: number, instant: number, noSeconds = false): string {
  if (style === 'dateOnly') return `${PAD4(shifted.y)}-${PAD2(shifted.mo)}-${PAD2(shifted.d)}`;
  if (style === 'floating') {
    const head = `${PAD4(shifted.y)}-${PAD2(shifted.mo)}-${PAD2(shifted.d)}T${PAD2(h)}:${PAD2(mi)}`;
    return noSeconds ? head : `${head}:${PAD2(s)}.${String(ms).padStart(3, '0')}`;
  }
  return new Date(instant).toISOString();
}

// 预览展示：目标起止在任务当地时区的墙钟。
function formatLocalDisplay(ms: number | null, timeZone: string): string | null {
  if (ms === null) return null;
  const parts = zonedParts(ms, timeZone);
  if (!parts) return null;
  return `${PAD4(parts.y)}-${PAD2(parts.mo)}-${PAD2(parts.d)} ${PAD2(parts.h)}:${PAD2(parts.mi)}:${PAD2(parts.s)}（${timeZone}）`;
}

interface UpdateTarget {
  startText: string | null;
  dueText: string | null;
  startMs: number | null;
  dueMs: number | null;
  isAllDay: boolean;
  timeZone: string;
  endBasisDate: string | null;
}

// 军师 R5：缺失仅指 null 或未提供——false、数字、对象等其他类型一律非法。预览、写前重读和
// 结果核实共用该判定（旧预览在首次写前同样被拦截）。
function invalidDateField(value: unknown): boolean {
  return value !== undefined && value !== null && typeof value !== 'string';
}

// 军师 R4 改期目标（预览与写入共用）：按任务时区解释原值，以「目标截止日 − 原截止日」整天平移
// 两端当地墙钟（保留当地时刻与时长／跨日关系），再按任务时区重建 instant。截止日基准沿用原列表
// 口径（dueDate 优先，其次 startDate）；目标截止日严格校验（不存在的日期拒绝）。源值非法、时区
// 非法、墙钟不存在或歧义（无法唯一确定）一律返回 null——调用方写前拒绝（零上游写入）。逐端：
// 缺起点（仅截止）保持缺失，不发该端字段。
// 军师 R5 增补：缺失仅认 null 或未提供，其他非法类型拒绝；两端都有值时按实际时间先后核对——
// 原时段倒置（止早于起）或目标时段倒置（墙钟平移跨 DST 后止早于起）均写前拒绝。
function computeUpdateTarget(before: Record<string, unknown>, changeDate: string | null): UpdateTarget | null {
  const timeZone = typeof before.timeZone === 'string' && before.timeZone ? before.timeZone : 'Asia/Shanghai';
  if (!validTimeZoneName(timeZone)) return null;
  if (invalidDateField(before.startDate) || invalidDateField(before.dueDate)) return null;
  const rawStart = typeof before.startDate === 'string' ? before.startDate : null;
  const rawDue = typeof before.dueDate === 'string' ? before.dueDate : null;
  const sourceStart = rawStart ? parseSourceDate(rawStart) : null;
  const sourceDue = rawDue ? parseSourceDate(rawDue) : null;
  if (rawStart !== null && sourceStart === null) return null;
  if (rawDue !== null && sourceDue === null) return null;
  const isAllDay = before.isAllDay === true;
  const originalDate = typeof before.date === 'string' ? before.date : null;
  const localDateOf = (instant: number | null): string | null => {
    if (instant === null) return null;
    const parts = zonedParts(instant, timeZone);
    return parts ? `${PAD4(parts.y)}-${PAD2(parts.mo)}-${PAD2(parts.d)}` : null;
  };
  // 军师 R5：两端都有值时按实际时间先后核对——源值按任务时区解析，墙钟无法唯一解析（缺口／
  // 歧义）或原时段倒置（止早于起）均拒绝；与旧版「起止不可解析或倒置写前拒绝」同口径。
  const startInstant = sourceStart ? resolveSourceInstant(sourceStart, timeZone) : null;
  const dueInstant = sourceDue ? resolveSourceInstant(sourceDue, timeZone) : null;
  if (sourceStart !== null && startInstant === null) return null;
  if (sourceDue !== null && dueInstant === null) return null;
  if (startInstant !== null && dueInstant !== null && dueInstant < startInstant) return null;
  const anchor = localDateOf(dueInstant) ?? localDateOf(startInstant);
  if ((sourceStart !== null || sourceDue !== null) && anchor === null) return null;
  if (changeDate === null || changeDate === originalDate) {
    // 保留日期：目标＝原值（源值已严格解析；此处确认墙钟在任务时区可唯一解析）。
    return { startText: null, dueText: null, startMs: startInstant, dueMs: dueInstant, isAllDay, timeZone, endBasisDate: anchor };
  }
  if (anchor === null) return null;
  const delta = strictDayDiff(anchor, changeDate);
  if (delta === null) return null;
  const shift = (source: SourceDate): { text: string; ms: number } | null => {
    const instant = resolveSourceInstant(source, timeZone);
    if (instant === null) return null;
    const parts = zonedParts(instant, timeZone);
    if (!parts) return null;
    const shifted = addCalendarDays(parts.y, parts.mo, parts.d, delta);
    if (!shifted) return null;
    const wallMs = source.style === 'floating' ? source.ms
      : source.style === 'anchored' ? ((instant % 1000) + 1000) % 1000 : 0;
    const targetInstant = wallClockToInstant(shifted.y, shifted.mo, shifted.d, parts.h, parts.mi, parts.s, wallMs, timeZone);
    if (targetInstant === null) return null;
    const noSeconds = source.style === 'floating' && source.noSeconds;
    return { text: formatTargetText(source.style, shifted, parts.h, parts.mi, parts.s, wallMs, targetInstant, noSeconds), ms: targetInstant };
  };
  const startShifted = sourceStart ? shift(sourceStart) : null;
  if (sourceStart && !startShifted) return null;
  const dueShifted = sourceDue ? shift(sourceDue) : null;
  if (sourceDue && !dueShifted) return null;
  const startMs = startShifted ? startShifted.ms : null;
  const dueMs = dueShifted ? dueShifted.ms : null;
  // 军师 R5：目标时段倒置（止早于起）——洛杉矶 11-07 回拨日改期等场景墙钟平移后实际时间
  // 先后颠倒，写前拒绝、零上游写入。
  if (startMs !== null && dueMs !== null && dueMs < startMs) return null;
  return {
    startText: startShifted ? startShifted.text : null,
    dueText: dueShifted ? dueShifted.text : null,
    startMs, dueMs, isAllDay, timeZone,
    endBasisDate: localDateOf(dueMs ?? startMs),
  };
}

// 修改回读／原号核实（军师复审退回 R4）：按任务时区逐端严格核实——预期缺失的端任务必须同样
// 缺失（缺哪端就核哪端仍缺）；预期存在的端任务值必须可严格解析且与目标同一 instant（等价 UTC／
// +0800／floating 表示通过），非法回读（'invalid'、不存在的 2027-02-29 等）按不符处理——保号待查。
// 全日标记、时区、标题、清单、任务号亦逐项核对。
function verifyUpdateApplied(task: TickTickTask | null, taskId: string, projectId: string, title: string,
  target: UpdateTarget): boolean {
  if (!task || task.id !== taskId || task.projectId !== projectId) return false;
  if (String(task.title ?? '') !== title) return false;
  if ((task.isAllDay === true) !== target.isAllDay) return false;
  const taskTz = typeof task.timeZone === 'string' && task.timeZone ? task.timeZone : 'Asia/Shanghai';
  if (taskTz !== target.timeZone) return false;
  const verifyEnd = (raw: unknown, expectedMs: number | null): boolean => {
    if (expectedMs === null) return raw === undefined || raw === null;
    if (typeof raw !== 'string') return false;
    const source = parseSourceDate(raw);
    if (!source) return false;
    const instant = resolveSourceInstant(source, taskTz);
    return instant !== null && instant === expectedMs;
  };
  return verifyEnd(task.startDate, target.startMs) && verifyEnd(task.dueDate, target.dueMs);
}

// 待办修改（TEA-14558 原分工）：写前重读复核目标（归属/内容/状态/完整时段/时区/全日），改期按任务
// 时区解释原值、保留当地墙钟与跨日重建目标起止（军师 R4）；updateTask 后回读逐端严格核实（等价
// UTC/+0800 通过）。任一步不符或读取失败转待核实保号、不再创建；确认只执行一次由原子 claim 保证，
// 完成并清待查标记。回执日期沿用列表截止日口径，与重开一致。
async function commitTodoUpdate(preview: ActionPreview, scope: string, binding: WxBinding): Promise<BonlifeResponse> {
  const connection = await readConnection(preview.bonAccountId);
  if (!connection || connectionFingerprint(connection) !== preview.connectionId) {
    await finishPreview(preview, 'failed', { code: 'CONNECTION_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'CONNECTION_CHANGED' } });
  }
  const taskId = String(preview.changes.taskId ?? '');
  const projectId = preview.target.projectId;
  const title = String(preview.changes.title ?? '').trim();
  const changeDate = typeof preview.changes.date === 'string' ? preview.changes.date : null;
  if (!taskId || !projectId || !title) {
    await finishPreview(preview, 'failed', { code: 'INVALID' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'INVALID' } });
  }
  const before = (preview.before ?? {}) as Record<string, unknown>;
  const beforeTitle = String(before.title ?? '');
  const beforeStart = typeof before.startDate === 'string' ? before.startDate : null;
  const beforeDue = typeof before.dueDate === 'string' ? before.dueDate : null;
  const beforeStatus = typeof before.status === 'number' ? before.status : 0;
  const beforeTz = typeof before.timeZone === 'string' && before.timeZone ? before.timeZone : 'Asia/Shanghai';
  const beforeIsAllDay = before.isAllDay === true;
  const originalDate = typeof before.date === 'string' ? before.date : null;
  const preserveDate = changeDate === null || changeDate === originalDate;
  // 军师复审退回 R4：写前算出与预览共用的目标——按任务时区解释原值、保留当地时刻与跨日；源值
  // 非法、时区非法、目标墙钟不存在或歧义（无法唯一确定）一律拒绝（零上游写入）。
  const target = computeUpdateTarget(before, changeDate);
  if (!target) {
    await finishPreview(preview, 'failed', { code: 'INVALID_DATE_RANGE' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'INVALID_DATE_RANGE' } });
  }
  const pending = async (): Promise<BonlifeResponse> => {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY', taskId, projectId });
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY', taskId, projectId } });
  };
  // 军师复审退回 1＋2：写前重读原清单与任务，对照预览快照的归属、内容、状态、完整时段、时区与全日
  // 标记逐项核对。任务被改名/改日期/同日改时/改全日/改时区/标完成/移除，或读取失败（503 等）无法
  // 核实——一律 conflict（零上游写入）、提示刷新。
  let snapshot: TickTickTask;
  try {
    snapshot = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return tickTickClient(connection).getTask(projectId, taskId);
    });
  } catch {
    await finishPreview(preview, 'failed', { code: 'TASK_UNVERIFIABLE' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'TASK_UNVERIFIABLE' } });
  }
  if (!snapshot || snapshot.id !== taskId || snapshot.projectId !== projectId
      || String(snapshot.title ?? '') !== beforeTitle
      || (typeof snapshot.status === 'number' ? snapshot.status : 0) !== beforeStatus
      || (typeof snapshot.startDate === 'string' ? snapshot.startDate : null) !== beforeStart
      || (typeof snapshot.dueDate === 'string' ? snapshot.dueDate : null) !== beforeDue
      || (typeof snapshot.timeZone === 'string' && snapshot.timeZone ? snapshot.timeZone : 'Asia/Shanghai') !== beforeTz
      || (snapshot.isAllDay === true) !== beforeIsAllDay) {
    await finishPreview(preview, 'failed', { code: 'TASK_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'TASK_CHANGED' } });
  }
  // 军师 R5：写前重读同样校验类型——既非字符串又非缺失的日期字段（false、数字等）按目标已
  // 变化处理：冲突、零写入；旧预览（快照当时只存了「缺失」）也在这里首次写前被拦截。
  if (invalidDateField(snapshot.startDate) || invalidDateField(snapshot.dueDate)) {
    await finishPreview(preview, 'failed', { code: 'TASK_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'TASK_CHANGED' } });
  }
  // 军师复审退回 R4：保留日期不发日期字段（原时段不变、不转全天）；改日期逐端写目标（保留源样式
  // 与当地时刻，缺起点保持缺失、定时任务不因改日期被改成全天）。
  const payload: Record<string, unknown> = { title };
  if (!preserveDate) {
    if (target.startText !== null) payload.startDate = target.startText;
    if (target.dueText !== null) payload.dueDate = target.dueText;
    payload.timeZone = target.timeZone;
    payload.isAllDay = target.isAllDay;
  }
  let updated: TickTickTask | null = null;
  try {
    updated = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return tickTickClient(connection).updateTask(taskId, payload);
    });
  } catch { return pending(); }
  if (!updated || updated.id !== taskId) return pending();
  let readback: TickTickTask | null = null;
  try {
    readback = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return tickTickClient(connection).getTask(projectId, taskId);
    });
  } catch { readback = null; }
  // 回读核实（军师复审退回 R4）：逐端严格核实完整目标时段（起／止 instant）及全日／时区／标题／
  // 清单；等价 UTC 与 +0800 表示通过；任一不符保号待查。回执日期＝列表截止日口径，与重开一致。
  if (!verifyUpdateApplied(readback, taskId, projectId, title, target)) {
    return pending();
  }
  const result = {
    taskId, projectId, projectName: preview.target.projectName,
    title: readback.title, date: target.endBasisDate, status: typeof readback.status === 'number' ? readback.status : 0,
    startDate: readback.startDate, dueDate: readback.dueDate,
    startMs: target.startMs, dueMs: target.dueMs,
    timeZone: readback.timeZone ?? 'Asia/Shanghai', isAllDay: readback.isAllDay === true,
  };
  await finishPreview(preview, 'done', result);
  await clearPendingOperation(binding, preview);
  await retainCompletedOperation(preview, binding);
  return previewOutcome(preview, scope);
}

// 待办删除（TEA-14558 原分工）：deleteTask 后回读确认原任务确已不存在才报完成；仍存在、读取失败
// 或不确定一律转待核实保号、不再重建。删除只以「任务确不存在」为凭，读不到不得报完成。
async function commitTodoDelete(preview: ActionPreview, scope: string, binding: WxBinding): Promise<BonlifeResponse> {
  const connection = await readConnection(preview.bonAccountId);
  if (!connection || connectionFingerprint(connection) !== preview.connectionId) {
    await finishPreview(preview, 'failed', { code: 'CONNECTION_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'CONNECTION_CHANGED' } });
  }
  const taskId = String(preview.changes.taskId ?? '');
  const projectId = preview.target.projectId;
  if (!taskId || !projectId) {
    await finishPreview(preview, 'failed', { code: 'INVALID' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'INVALID' } });
  }
  const pending = async (): Promise<BonlifeResponse> => {
    await finishPreview(preview, 'uncertain', { code: 'PENDING_VERIFY', taskId, projectId });
    await markPendingOperation(binding, preview);
    return bonlifeOk({ scope, state: 'pending', result: { code: 'PENDING_VERIFY', taskId, projectId } });
  };
  // 军师复审退回 1：写前重读原清单与任务，对照预览快照的归属、内容、状态与完整时段逐项核对。
  // 任务被改名/改日期/同日改时/标完成/移除，或读取失败（503 等）无法核实——一律 conflict（零上游写入）、提示刷新。
  const before = (preview.before ?? {}) as Record<string, unknown>;
  let snapshot: TickTickTask;
  try {
    snapshot = await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return tickTickClient(connection).getTask(projectId, taskId);
    });
  } catch {
    await finishPreview(preview, 'failed', { code: 'TASK_UNVERIFIABLE' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'TASK_UNVERIFIABLE' } });
  }
  if (!snapshot || snapshot.id !== taskId || snapshot.projectId !== projectId
      || String(snapshot.title ?? '') !== String(before.title ?? '')
      || (typeof snapshot.status === 'number' ? snapshot.status : 0) !== (typeof before.status === 'number' ? before.status : 0)
      || (typeof snapshot.startDate === 'string' ? snapshot.startDate : null) !== (typeof before.startDate === 'string' ? before.startDate : null)
      || (typeof snapshot.dueDate === 'string' ? snapshot.dueDate : null) !== (typeof before.dueDate === 'string' ? before.dueDate : null)
      || (typeof snapshot.timeZone === 'string' && snapshot.timeZone ? snapshot.timeZone : 'Asia/Shanghai') !== (typeof before.timeZone === 'string' && before.timeZone ? before.timeZone : 'Asia/Shanghai')
      || (snapshot.isAllDay === true) !== (before.isAllDay === true)) {
    await finishPreview(preview, 'failed', { code: 'TASK_CHANGED' });
    return bonlifeOk({ scope, state: 'conflict', result: { code: 'TASK_CHANGED' } });
  }
  try {
    await runAccountRequest(() => {
      authorizeAccountScope(preview.bonAccountId);
      return tickTickClient(connection).deleteTask(projectId, taskId);
    });
  } catch { return pending(); }
  const gone = await readTaskGone(connection, projectId, taskId, preview.bonAccountId);
  if (gone !== 'gone') return pending();
  const result = { taskId, projectId, projectName: preview.target.projectName, deleted: true };
  await finishPreview(preview, 'done', result);
  await clearPendingOperation(binding, preview);
  await retainCompletedOperation(preview, binding);
  return previewOutcome(preview, scope);
}

interface AffectedCalendarEvent { title: string; start: string; end: string; taskId?: string }

// 受影响日历快照（Orche 回读第三目标，确认时捕获、随回执保存、不随响应外露）：
// connectionId＝确认时的 Outlook 连接（回读按同一连接核对，换连接即结果不全）；
// conflictSlots＝预留时段与定时移动的目标时段（回读核对这些时段无新冲突）；
// dates＝全部受影响日期（目标日＋跨日移动目标日）各自与当日重叠的事件基线。
interface AffectedCalendarSnapshot {
  connectionId: string;
  conflictSlots: OrcheSlot[];
  dates: Array<{ date: string; events: AffectedCalendarEvent[] }>;
}

function availabilityEventsForDate(availability: OutlookAvailability, date: string): AffectedCalendarEvent[] {
  const dayStart = Date.parse(`${date}T00:00:00+08:00`);
  const dayEnd = dayStart + 86_400_000;
  return (availability.events ?? [])
    .filter(event => {
      const start = Date.parse(event.start); const end = Date.parse(event.end);
      return Number.isFinite(start) && Number.isFinite(end) && start < dayEnd && end > dayStart;
    })
    .map(event => {
      const id = (event as { id?: string }).id ?? event.taskLink?.taskId;
      return { title: event.title, start: event.start, end: event.end, ...(id ? { taskId: id } : {}) };
    });
}

function captureAffectedCalendarSnapshot(
  availability: OutlookAvailability | undefined,
  dates: string[],
  conflictSlots: OrcheSlot[],
  connectionId: string,
): AffectedCalendarSnapshot | undefined {
  if (!availability) return undefined;
  return { connectionId, conflictSlots, dates: dates.map(date => ({ date, events: availabilityEventsForDate(availability, date) })) };
}

// 匹配键＝标识＋标题＋起止（全字段）：同标识事件不再相互覆盖，同标识的无关新增
// 也不会被误配；内容完全相同的条目按数量逐条扣减核对。
function affectedCalendarKey(event: AffectedCalendarEvent): string {
  return `${event.taskId ?? ''}|${event.title}|${event.start}|${event.end}`;
}

function overlapsAffectedDate(event: AffectedCalendarEvent, date: string): boolean {
  const dayStart = Date.parse(`${date}T00:00:00+08:00`);
  const dayEnd = dayStart + 86_400_000;
  const start = Date.parse(event.start); const end = Date.parse(event.end);
  return Number.isFinite(start) && Number.isFinite(end) && start < dayEnd && end > dayStart;
}

function overlapsSlot(event: AffectedCalendarEvent, slot: OrcheSlot): boolean {
  const start = Date.parse(event.start); const end = Date.parse(event.end);
  const slotStart = Date.parse(slot.start); const slotEnd = Date.parse(slot.end);
  return Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(slotStart) && Number.isFinite(slotEnd)
    && start < slotEnd && end > slotStart;
}

// 与 loadOrcheContext 同源口径重读目标日 Outlook 日历：连接一致（且与确认时连接相同）、
// 读取状态无错且已同步、外层快照与内层可用数据都覆盖目标日。读不到、过期、换连接
// 或内层数据不覆盖目标日返回 null；可读返回事件列表（可为空）。
async function readOutlookCalendarFor(
  binding: WxBinding,
  date: string,
  expectedConnectionId?: string,
): Promise<AffectedCalendarEvent[] | null> {
  try {
    return await runAccountRequest(async () => {
      authorizeAccountScope(binding.bonAccountId);
      const [connection, saved, status] = await Promise.all([
        accountKv.get<{ id?: string }>(OUTLOOK_CONNECTION_KEY),
        accountKv.get<{ connectionId?: string; snapshots?: Array<{ startDate: string; endDate: string; availability?: OutlookAvailability }> }>(OUTLOOK_SNAPSHOTS_KEY),
        accountKv.get<{ connectionId?: string; syncedAt?: string; error?: string }>(OUTLOOK_READ_STATUS_KEY),
      ]);
      const connectionId = typeof connection?.id === 'string' ? connection.id : '';
      if (!connectionId || !saved || saved.connectionId !== connectionId) return null;
      if (typeof expectedConnectionId === 'string' && connectionId !== expectedConnectionId) return null;
      if (!status || status.connectionId !== connectionId || status.error || !status.syncedAt) return null;
      const snapshot = saved.snapshots?.find(item => item.startDate <= date && date < item.endDate);
      const availability = snapshot?.availability;
      if (!availability) return null;
      // 内层可用数据必须实际覆盖目标日：外层快照覆盖而内层数据不覆盖＝读不到。
      if (!(availability.startDate <= date && date < availability.endDate)) return null;
      return (availability.events ?? []).map(event => {
        const id = (event as { id?: string }).id ?? event.taskLink?.taskId;
        return { title: event.title, start: event.start, end: event.end, ...(id ? { taskId: id } : {}) };
      });
    });
  } catch { return null; }
}

async function evaluateWebReadback(
  binding: WxBinding,
  applied: OrcheChange[],
  date: string,
  planSeqAtCommit?: number,
  affectedCalendar?: AffectedCalendarSnapshot,
): Promise<{ webReadback: 'verified' | 'pending' | 'mismatch'; webReadbackSource?: 'plan-details' }> {
  const hasCommitSeq = Number.isFinite(planSeqAtCommit);
  const plans = new Map<string, Awaited<ReturnType<typeof readTickTickPlanDetailsFor>>>();
  const planFor = async (day: string) => {
    if (!plans.has(day)) {
      let value: Awaited<ReturnType<typeof readTickTickPlanDetailsFor>> = null;
      try {
        value = await runAccountRequest(() => {
          authorizeAccountScope(binding.bonAccountId);
          return readTickTickPlanDetailsFor(day, { includeInputs: true });
        });
      } catch { value = null; }
      plans.set(day, value);
    }
    return plans.get(day) ?? null;
  };
  const original = await planFor(date);
  if (!original || original.date !== date) return { webReadback: 'pending' };
  if (hasCommitSeq && Number(original.saveSeq ?? 0) <= Number(planSeqAtCommit)) return { webReadback: 'pending' };
  let fresh: TickTickTask[] | null = null;
  try {
    const connection = await readConnection(binding.bonAccountId);
    if (connection) {
      fresh = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return readAllTickTickTasks(tickTickClient(connection), [0, 2]);
      });
    }
  } catch { fresh = null; }
  let mismatch = false; let unverifiable = fresh ? false : true;
  const selectedFor = (plan: Awaited<ReturnType<typeof readTickTickPlanDetailsFor>>, change: OrcheChange, task: TickTickTask | null) =>
    (plan?.selected ?? []).find(entry => entry.id === change.id
      && (!task || (entry.projectId === task.projectId && entry.title === task.title)));
  const slotOf = (item: Record<string, unknown> | undefined) => {
    if (!item) return null;
    return item.start && item.end ? parseSlot({ start: item.start, end: item.end }) : parseSlot(item.slot);
  };
  const planNow = Number.isFinite(Date.parse(original.generatedAt)) ? new Date(original.generatedAt) : new Date();
  const inputFor = (plan: Awaited<ReturnType<typeof readTickTickPlanDetailsFor>>, change: OrcheChange, task: TickTickTask | null) =>
    (plan?.inputs ?? []).find(entry => entry.id === change.id
      && (!task || (entry.projectId === task.projectId && entry.title === task.title)));
  const inputSlotOf = (input: { isAllDay?: boolean; startDate?: string; dueDate?: string; timeZone?: string } | undefined): OrcheSlot | null => {
    if (!input || input.isAllDay !== false) return null;
    const start = input.startDate ? Date.parse(input.startDate) : NaN;
    const end = input.dueDate ? Date.parse(input.dueDate) : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    return { start: shIso(start), end: shIso(end) };
  };
  const inputDateOf = (input: { isAllDay?: boolean; startDate?: string; dueDate?: string; timeZone?: string } | undefined) =>
    input ? calendarDateInTimeZone(input.startDate || input.dueDate || '', input.timeZone || 'Asia/Shanghai') : null;
  const taskSlotOf = (task: TickTickTask): OrcheSlot | null => {
    if (task.isAllDay !== false) return null;
    const start = task.startDate ? Date.parse(task.startDate) : NaN;
    const end = task.dueDate ? Date.parse(task.dueDate) : NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    return { start: shIso(start), end: shIso(end) };
  };
  for (const change of applied) {
    if (!change.after) { unverifiable = true; continue; }
    const task = fresh?.find(item => item.id === change.id) ?? null;
    if (fresh && !task) { mismatch = true; continue; }
    if (fresh && task && task.title !== change.title) { mismatch = true; continue; }
    const afterDate = slotDate(change.after);
    const item = selectedFor(original, change, task);
    if (afterDate === date) {
      // 本次网页排期实际读入并处理的逐项时段依据。
      const input = inputFor(original, change, task);
      if (!input) { unverifiable = true; continue; }
      const inputSlot = inputSlotOf(input);
      if (!inputSlot) { unverifiable = true; continue; }
      if (Math.abs(Date.parse(inputSlot.start) - Date.parse(change.after.start)) > 1000
        || Math.abs(Date.parse(inputSlot.end) - Date.parse(change.after.end)) > 1000) { mismatch = true; continue; }
      if (fresh && task) {
        const slot = taskSlotOf(task);
        if (!slot) { mismatch = true; continue; }
        if (Math.abs(Date.parse(slot.start) - Date.parse(change.after.start)) > 1000
          || Math.abs(Date.parse(slot.end) - Date.parse(change.after.end)) > 1000) { mismatch = true; continue; }
      }
      if (item) {
        const itemSlot = slotOf(item as unknown as Record<string, unknown>);
        if (!itemSlot) { unverifiable = true; continue; }
        if (Math.abs(Date.parse(itemSlot.start) - Date.parse(change.after.start)) > 1000
          || Math.abs(Date.parse(itemSlot.end) - Date.parse(change.after.end)) > 1000) mismatch = true;
      } else if (!fresh || !task) {
        unverifiable = true;
      } else {
        // 隐藏项也必须用本次排期实际读到的时段和规则结果核实，不能只看当前待办或隐藏标签。
        const ruleHidden = timedTaskHidden({
          id: input.id, projectId: input.projectId, title: input.title, status: input.status ?? 0,
          isAllDay: input.isAllDay, startDate: input.startDate, dueDate: input.dueDate,
          timeZone: input.timeZone, tags: input.tags,
        }, planNow, input.timeZone || 'Asia/Shanghai') === true;
        const timedRule = original.rules?.results.find(result => result.id === 'visibility-timed');
        if (!ruleHidden || timedRule?.status !== 'success') mismatch = true;
      }
    } else {
      if (item) { mismatch = true; continue; }
      const input = inputFor(original, change, task);
      if (!input) { unverifiable = true; continue; }
      if (inputDateOf(input) !== afterDate) { mismatch = true; continue; }
      const next = await planFor(afterDate);
      if (!next || next.date !== afterDate) { unverifiable = true; continue; }
      if (hasCommitSeq && Number(next.saveSeq ?? 0) <= Number(planSeqAtCommit)) { unverifiable = true; continue; }
      const nextItem = selectedFor(next, change, task);
      if (!nextItem) { mismatch = true; continue; }
      const nextSlot = slotOf(nextItem as unknown as Record<string, unknown>);
      if (!nextSlot) { unverifiable = true; continue; }
      if (slotDate(nextSlot) !== afterDate) { mismatch = true; continue; }
      const nextInput = inputFor(next, change, task);
      if (!nextInput) { unverifiable = true; continue; }
      if (inputDateOf(nextInput) !== afterDate) { mismatch = true; continue; }
      if (nextInput.isAllDay === false) {
        const nextInputSlot = inputSlotOf(nextInput);
        if (!nextInputSlot) { unverifiable = true; continue; }
        if (Math.abs(Date.parse(nextInputSlot.start) - Date.parse(nextSlot.start)) > 1000
          || Math.abs(Date.parse(nextInputSlot.end) - Date.parse(nextSlot.end)) > 1000) { mismatch = true; continue; }
      }
      if (fresh && task) {
        if (routineTaskDate(task) !== afterDate) { mismatch = true; continue; }
        const slot = taskSlotOf(task);
        if (task.isAllDay === false && (!slot
          || Math.abs(Date.parse(slot.start) - Date.parse(nextSlot.start)) > 1000
          || Math.abs(Date.parse(slot.end) - Date.parse(nextSlot.end)) > 1000)) { mismatch = true; continue; }
      } else if (!fresh) {
        unverifiable = true;
      }
    }
  }
  if (mismatch) return { webReadback: 'mismatch' };
  // 受影响日历回读：按全部受影响日期（含跨日目标）、以确认时的连接逐日核对——
  // 连接被换、快照或内层可用数据读不到/不覆盖目标日、捕获事件的标识/标题/起止被改动、
  // 或预留与移入时段出现新冲突日程 → 结果不全，保持待核实；无关时段新增日程不受影响。
  if (affectedCalendar) {
    for (const { date: affectedDate, events } of affectedCalendar.dates) {
      const current = await readOutlookCalendarFor(binding, affectedDate, affectedCalendar.connectionId);
      if (!current) return { webReadback: 'pending' };
      // 先按当日重叠范围筛选，再按标识、标题和起止逐条匹配并扣减数量：
      // 不重叠目标日的日程（如同一关联任务的次日事件）不参与匹配；同键事件
      // 不相互覆盖，一条当前记录只被一条基线记录消费一次——删除类改动无法藏身。
      const remaining = new Map<string, number>();
      for (const event of current) {
        if (!overlapsAffectedDate(event, affectedDate)) continue;
        const key = affectedCalendarKey(event);
        remaining.set(key, (remaining.get(key) ?? 0) + 1);
      }
      for (const event of events) {
        const key = affectedCalendarKey(event);
        const count = remaining.get(key) ?? 0;
        if (count <= 0) return { webReadback: 'pending' };
        remaining.set(key, count - 1);
      }
      // 保留新增冲突检查：预留与定时移入时段出现新日程 → 待核实。
      if (current.some(event => affectedCalendar.conflictSlots.some(slot => overlapsSlot(event, slot)))) {
        return { webReadback: 'pending' };
      }
    }
  }
  if (unverifiable) return { webReadback: 'pending' };
  return { webReadback: 'verified', webReadbackSource: 'plan-details' };
}


async function commitOrche(preview: ActionPreview, scope: string, binding: WxBinding, planSeqAtCommit?: number): Promise<BonlifeResponse> {
  if (!preview.reserve || !preview.snapshot) {
    await finishPreview(preview, 'failed', { changes: [], failures: [], webReadback: 'pending' });
    return bonlifeOk({ scope, state: 'conflict', ...orcheIdentityFields(preview), changes: [], failures: [], webReadback: 'pending' });
  }
  if (preview.canCommit === false) {
    await finishPreview(preview, 'failed', { changes: [], failures: [], webReadback: 'pending' });
    return bonlifeOk({ scope, state: 'conflict', ...orcheIdentityFields(preview), changes: [], failures: [], webReadback: 'pending' });
  }
  const date = preview.reserve.date;
  const now = Date.now();
  let ctx: OrcheContext;
  try { ctx = await loadOrcheContext(binding.bonAccountId, new Date(now), date); }
  catch {
    await finishPreview(preview, 'failed', { changes: [], failures: [], webReadback: 'pending' });
    return bonlifeOk({ scope, state: 'conflict', ...orcheIdentityFields(preview), changes: [], failures: [], webReadback: 'pending' });
  }
  if (ctx.sourceFailures.length || !ctx.connection || !ctx.api) {
    await finishPreview(preview, 'failed', { changes: [], failures: [], webReadback: 'pending' });
    return bonlifeOk({ scope, state: 'conflict', ...orcheIdentityFields(preview), changes: [], failures: [], webReadback: 'pending' });
  }
  if (orcheSnapshot(ctx, date) !== preview.snapshot) {
    await finishPreview(preview, 'failed', { changes: [], failures: [], webReadback: 'pending' });
    return bonlifeOk({ scope, state: 'conflict', ...orcheIdentityFields(preview), changes: [], failures: [], webReadback: 'pending' });
  }
  const base = buildOrcheBase(ctx, date, now);
  try {
    const details = await runAccountRequest(() => {
      authorizeAccountScope(binding.bonAccountId);
      return readTickTickPlanDetails();
    });
    if (!details || details.date !== date) base.missingSources.push('orche');
  } catch { base.missingSources.push('orche'); }
  // 不按新的“当前时刻”重算方案再逐项比对：时钟只走了几秒会让时段派生起点漂移、误判冲突。
  // 上面的快照已挡掉任务/日程/设置的真实变更；这里复核预览原方案：预留起止与目标时段
  // 都不得已过时，有真实冲突即拒绝并提示重新预览，绝不自动换时间。
  const expected = preview.trialChanges ?? [];
  if (base.missingSources.length || !previewPlanStillFeasible(base, expected, date, now, preview.reserve)) {
    await finishPreview(preview, 'failed', { changes: [], failures: [], webReadback: 'pending' });
    return bonlifeOk({ scope, state: 'conflict', ...orcheIdentityFields(preview), changes: [], failures: [], webReadback: 'pending' });
  }
  // 读取外部数据与网页详情耗时：依赖返回后、首笔写前用新时刻重新核时。
  // 读取耗时跨过预留或目标起点即冲突、零写；不自动重发、不换时段。
  const writeNow = Date.now();
  if (!previewPlanStillFeasible(base, expected, date, writeNow, preview.reserve)) {
    await finishPreview(preview, 'failed', { changes: [], failures: [], webReadback: 'pending' });
    return bonlifeOk({ scope, state: 'conflict', ...orcheIdentityFields(preview), changes: [], failures: [], webReadback: 'pending' });
  }
  const applied: OrcheChange[] = [];
  const failures: OrcheUnplaced[] = [];
  for (const change of expected) {
    const task = ctx.tasks.find(item => item.id === change.id);
    if (!task || !isPendingTickTickTask(task)) {
      failures.push({ id: change.id, title: change.title, reason: 'not_found' });
      continue;
    }
    if (change.before) {
      if (isDaySlot(change.before)) {
        if (routineTaskDate(task) !== slotDate(change.before)) {
          failures.push({ id: change.id, title: change.title, reason: 'not_found' });
          continue;
        }
      } else {
        const beforeStart = Date.parse(change.before.start); const beforeEnd = Date.parse(change.before.end);
        const currentStart = task.startDate ? Date.parse(task.startDate) : NaN;
        const currentEnd = task.dueDate ? Date.parse(task.dueDate) : NaN;
        if (!Number.isFinite(currentStart) || !Number.isFinite(currentEnd)
          || Math.abs(currentStart - beforeStart) > 1000 || Math.abs(currentEnd - beforeEnd) > 1000) {
          failures.push({ id: change.id, title: change.title, reason: 'not_found' });
          continue;
        }
      }
    }
    const afterStart = change.after ? Date.parse(change.after.start) : NaN;
    const afterEnd = change.after ? Date.parse(change.after.end) : NaN;
    if (!Number.isFinite(afterStart) || !Number.isFinite(afterEnd) || afterEnd <= afterStart) {
      failures.push({ id: change.id, title: change.title, reason: 'rule' });
      continue;
    }
    const dayMove = isDaySlot(change.after);
    try {
      await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return dayMove
          ? ctx.api!.updateTask(task.id, routineTaskPayload(task, slotDate(change.after!)))
          : ctx.api!.updateTask(task.id, {
            ...task, startDate: tickIso(afterStart), dueDate: tickIso(afterEnd),
            isAllDay: false, timeZone: 'Asia/Shanghai',
          });
      });
    } catch {
      failures.push({ id: change.id, title: change.title, reason: 'write_failed' });
      continue;
    }
    let readback: TickTickTask | null = null;
    try {
      readback = await runAccountRequest(() => {
        authorizeAccountScope(binding.bonAccountId);
        return ctx.api!.getTask(task.projectId, task.id);
      });
    } catch { readback = null; }
    if (dayMove) {
      if (!readback || readback.id !== task.id || routineTaskDate(readback) !== slotDate(change.after!)) {
        failures.push({ id: change.id, title: change.title, reason: 'verify_failed' });
        continue;
      }
    } else {
      const start = readback?.startDate ? Date.parse(readback.startDate) : NaN;
      const end = readback?.dueDate ? Date.parse(readback.dueDate) : NaN;
      if (!readback || readback.id !== task.id || !Number.isFinite(start) || !Number.isFinite(end)
        || Math.abs(start - afterStart) > 1000 || Math.abs(end - afterEnd) > 1000) {
        failures.push({ id: change.id, title: change.title, reason: 'verify_failed' });
        continue;
      }
    }
    applied.push(change);
  }
  let webReadback: 'verified' | 'pending' | 'mismatch' = 'pending';
  let webReadbackSource: 'plan-details' | undefined;
  // 受影响日历：确认时捕获 Outlook 连接、预留与移入时段、全部受影响日期（目标日＋跨日移动
  // 目标日）的事件基线，随回执保存供结果回读逐日核对；不随响应外露。
  const affectedDates = [date];
  for (const change of applied) {
    if (!change.after) continue;
    const target = slotDate(change.after);
    if (!affectedDates.includes(target)) affectedDates.push(target);
  }
  const conflictSlots: OrcheSlot[] = [];
  // 预留起止存的是毫秒时刻，转成 ISO 时段（与预览回包 reservation 同口径）。
  if (typeof preview.reserve?.start === 'number' && typeof preview.reserve?.end === 'number') {
    conflictSlots.push({ start: shIso(preview.reserve.start), end: shIso(preview.reserve.end) });
  }
  for (const change of applied) {
    // 整天移动无具体时段，由目标日日历覆盖与事件基线核对。
    if (change.after && !isDaySlot(change.after)) conflictSlots.push({ start: change.after.start, end: change.after.end });
  }
  // 连接编号沿用确认时与日历快照同批读取的值（ctx），不在任务写入后重读——
  // 避免确认中途换连接时，基线事件（旧连接）配上写入后读到的新连接编号。
  const outlookConnectionId = ctx.outlookConnectionId;
  const affectedCalendar = captureAffectedCalendarSnapshot(ctx.availability, affectedDates, conflictSlots, outlookConnectionId);
  try {
    const evaluated = await evaluateWebReadback(binding, applied, date, planSeqAtCommit, affectedCalendar);
    webReadback = evaluated.webReadback;
    webReadbackSource = evaluated.webReadbackSource;
  } catch { webReadback = 'pending'; }
  if (failures.length) { webReadback = 'mismatch'; webReadbackSource = undefined; }
  const state = failures.length ? (applied.length ? 'partial' : 'failed') : (webReadback === 'verified' ? 'completed' : 'pending');
  const result = { changes: applied, failures, webReadback, ...(Number.isFinite(planSeqAtCommit) ? { planSeqAtCommit } : {}), ...(webReadbackSource ? { webReadbackSource } : {}), ...(affectedCalendar ? { affectedCalendar } : {}) };
  const previewStatus: ActionPreview['status'] = state === 'completed' ? 'done'
    : state === 'partial' ? 'partial' : state === 'pending' ? 'uncertain' : 'failed';
  await finishPreview(preview, previewStatus, result);
  if (state === 'pending' || state === 'partial') await markPendingOperation(binding, preview);
  else await clearPendingOperation(binding, preview);
  // commit 回包与 result 同走归属校验：带原操作号、模块和原预留起止。
  return bonlifeOk({
    scope, state, ...orcheIdentityFields(preview), ...(state === 'pending' ? { progress: 'verifying' } : {}),
    changes: applied, failures, webReadback, ...(webReadbackSource ? { webReadbackSource } : {}),
  });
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
  // 重绑后旧取消同样先核绑定、账号和授权版本，不得动用旧绑定的预览。
  if (preview.bindingId !== binding.bindingId || preview.authVersion !== bindingAuthVersion(binding)
    || preview.bonAccountId !== binding.bonAccountId) {
    return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
  }
  // 阻点 3：未接回类别的旧预览取消关闭（不回传卡片内容；卡片保留至 TTL 自然过期）。
  if (closedPreview(preview)) {
    return bonlifeError('FORBIDDEN', 403, '该类别尚未接回原网页数据源，旧预览取消已关闭');
  }
  // 一木只读：旧流水卡不再取消（不回传卡片内容；卡片保留至 TTL 自然过期，status 已不重挂）。
  if (isYimuReadonlyCard(preview)) {
    return bonlifeError('INVALID', 400, '收支流水仅由一木导入，旧流水卡不再取消');
  }
  if (preview.status === 'pending') {
    await rawKv.eval(UPDATE_BONLIFE_PREVIEW, [bonlifePreviewKey(preview.previewId), wxBindKey(subject)], [
      'cancel', String(Date.now()), iso(), preview.bindingId, String(preview.authVersion), '', '',
    ]);
  }
  const latest = await rawKv.get<ActionPreview>(bonlifePreviewKey(preview.previewId));
  if (latest && latest.status === 'cancelled') await clearPendingOperation(binding, latest);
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
  if (!preview || preview.subject !== subject || preview.bindingId !== binding.bindingId
    || preview.authVersion !== bindingAuthVersion(binding) || preview.bonAccountId !== binding.bonAccountId) {
    return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
  }
  if (preview.changes.native) {
    if ((preview.retainUntil ?? 0) <= Date.now()) return bonlifeError('EXPIRED', 404, '结果已超过保留期');
    const denied = requireModule(binding, preview.module, false); if (denied) return denied;
    const edit = preview.changes.native as NativeEdit;
    if (['committing','uncertain'].includes(preview.status)) {
      if (await inFitAccount(binding, () => verifyNativeEdit(edit))) {
        await finishPreview(preview, 'done', { resource: 'workspace', module: edit.module, kind: edit.kind, operation: edit.operation, date: edit.date, record: edit.after, readbackVerified: true });
        preview.status = 'done'; preview.result = { resource: 'workspace', module: edit.module, kind: edit.kind, operation: edit.operation, date: edit.date, record: edit.after, readbackVerified: true };

      }
    }
    return previewOutcome(preview, scope);
  }
  // 阻点 3：未接回类别的旧预览回读关闭（不返卡片内容、不做独立表回算）。
  if (closedPreview(preview)) {
    return bonlifeError('FORBIDDEN', 403, '该类别尚未接回原网页数据源，旧预览回读已关闭');
  }
  // 一木只读：旧流水卡任何状态都不回读——不返卡片内容或内部快照，
  // 不做独立表/账本回算，不写回 readbackVerified 等核实结论。
  if (isYimuReadonlyCard(preview)) {
    return bonlifeError('INVALID', 400, '收支流水仅由一木导入，旧流水卡不再回读');
  }
  if ((preview.retainUntil ?? 0) <= Date.now() && (preview.status === 'done' || preview.status === 'uncertain' || preview.status === 'partial')) {
    return bonlifeError('EXPIRED', 404, '结果已超过保留期');
  }
  if (preview.kind === 'orche' && ['done', 'partial', 'uncertain'].includes(preview.status) && preview.result) {
    const result = { ...preview.result } as Record<string, unknown>;
    const applied = Array.isArray(result.changes) ? result.changes as OrcheChange[] : [];
    const failures = Array.isArray(result.failures) ? result.failures as OrcheUnplaced[] : [];
    if (applied.length || failures.length) {
      let evaluated: { webReadback: 'verified' | 'pending' | 'mismatch'; webReadbackSource?: 'plan-details' };
      // 受影响日历快照随回执保存：结果重查按同一操作号、同一连接逐日核对；
      // 旧回执（无数组快照或形状不符）则跳过该项核对。
      const rawAffected = result.affectedCalendar;
      const affectedCalendar = rawAffected && typeof rawAffected === 'object' && !Array.isArray(rawAffected)
        && typeof (rawAffected as AffectedCalendarSnapshot).connectionId === 'string'
        && Array.isArray((rawAffected as AffectedCalendarSnapshot).dates)
        && Array.isArray((rawAffected as AffectedCalendarSnapshot).conflictSlots)
        ? rawAffected as AffectedCalendarSnapshot : undefined;
      try {
        evaluated = await evaluateWebReadback(binding, applied, preview.reserve?.date ?? localDay(),
          typeof result.planSeqAtCommit === 'number' ? result.planSeqAtCommit : undefined, affectedCalendar);
      }
      catch { evaluated = { webReadback: 'pending' }; }
      const webReadback = failures.length ? 'mismatch' : evaluated.webReadback;
      const source = webReadback === 'verified' ? evaluated.webReadbackSource : undefined;
      const nextResult: Record<string, unknown> = { ...result, webReadback };
      if (source) nextResult.webReadbackSource = source; else delete nextResult.webReadbackSource;
      const nextStatus: ActionPreview['status'] = failures.length ? 'partial' : webReadback === 'verified' ? 'done' : 'uncertain';
      const changed = nextStatus !== preview.status || JSON.stringify(nextResult) !== JSON.stringify(preview.result);
      if (changed) {
        const now = Date.now();
        const retainUntil = preview.retainUntil ?? (preview.expiresAt + 86_400_000);
        const remaining = retainUntil - now;
        if (remaining <= 0) {
          await rawKv.del(bonlifePreviewKey(preview.previewId));
          await clearPendingOperation(binding, preview);
          return bonlifeError('EXPIRED', 404, '预览不存在或已失效');
        }
        preview.result = nextResult;
        preview.status = nextStatus;
        await rawKv.set(bonlifePreviewKey(preview.previewId), preview, { px: remaining });
        if (preview.status === 'done' || preview.status === 'failed') await clearPendingOperation(binding, preview);
        else if (preview.status === 'partial' || preview.status === 'uncertain') await markPendingOperation(binding, preview);
      }
    }
  }
  const resultModule = preview.module;
  if (resultModule === 'fit' && isFitEdit(preview.changes)) {
    const denied = requireModule(binding, 'fit', false);
    if (denied) return denied;
    const edit = preview.changes;
    if ((preview.status === 'uncertain' || preview.status === 'committing') &&
        await inFitAccount(binding, () => verifyFitEdit(edit))) {
      preview.status = 'done';
      preview.result = fitReceipt(preview);
      const remaining = (preview.retainUntil ?? 0) - Date.now();
      if (remaining > 0) await rawKv.set(bonlifePreviewKey(preview.previewId), preview, { px: remaining });
      await clearPendingOperation(binding, preview);
    }
    return previewOutcome(preview, scope);
  }
  const wellKind = resultModule === 'well' && (String(preview.changes.resource ?? '') === 'mood' || String(preview.changes.resource ?? '') === 'eyes')
    ? (String(preview.changes.resource) as WellKind) : null;
  // 心情/眼睛（TEA-14557 fd932284；眼睛对齐前端 d888a3b0）原号回读：重读网页原数据 {kind}:日期 字段，核实 text 与版本。
  // R1·两路回执：清空（delete）对外核实成功返回 record/readback=null；增改返回记录本体。
  if (wellKind && preview.status === 'done') {
    const date = String(preview.changes.date ?? '');
    const operation = preview.action;
    const baseResult = (preview.result ?? {}) as Record<string, unknown>;
    const committedRevision = typeof baseResult.committedRevision === 'string' ? baseResult.committedRevision
      : (typeof preview.changes.mutationId === 'string' ? String(preview.changes.mutationId) : '');
    const submittedRecord = (baseResult.record ?? null) as { id: string; date: string; text: string } | null;
    const expectedText = operation === 'delete' ? '' : (submittedRecord?.text ?? '');
    const current = isRecordDate(date) ? await readMoodEntry(binding.bonAccountId, date, wellKind) : null;
    const verified = Boolean(current && committedRevision && current.revision === committedRevision && current.text === expectedText);
    const record = operation === 'delete' ? null : { id: date, date, text: current?.text ?? expectedText };
    const readback = operation === 'delete' ? null : record;
    const nextResult = { ...baseResult, recordId: date, record, readback, readbackVerified: verified };
    if (JSON.stringify(nextResult) !== JSON.stringify(preview.result)) {
      preview.result = nextResult;
      const retainUntil = preview.retainUntil ?? (preview.expiresAt + 86_400_000);
      const remaining = retainUntil - Date.now();
      if (remaining > 0) await rawKv.set(bonlifePreviewKey(preview.previewId), preview, { px: remaining });
    }
  }
  // R1·丢回包恢复（uncertain）：写后响应丢失但可能已落库——原号只读核对原日 {kind} 字段的版本与文本，
  // 一致才转完成并清本号待查标记；不一致保持待查。全程只读，绝不补写。
  if (wellKind && preview.status === 'uncertain') {
    const date = String(preview.changes.date ?? '');
    const operation = preview.action;
    const mutationId = typeof preview.changes.mutationId === 'string' && preview.changes.mutationId
      ? String(preview.changes.mutationId)
      : (typeof (preview.result as Record<string, unknown> | undefined)?.mutationId === 'string'
        ? String((preview.result as Record<string, unknown>).mutationId) : '');
    const expectedText = operation === 'delete' ? ''
      : String((preview.changes.fields as Record<string, string> | undefined)?.text ?? '');
    const current = isRecordDate(date) && mutationId ? await readMoodEntry(binding.bonAccountId, date, wellKind) : null;
    if (current && current.revision === mutationId && current.text === expectedText) {
      const record = operation === 'delete' ? null : { id: date, date, text: current.text };
      preview.result = { recordId: date, operation, module: 'well', resource: wellKind,
        record, readback: record, readbackVerified: true, committedRevision: mutationId };
      preview.status = 'done';
      const retainUntil = preview.retainUntil ?? (preview.expiresAt + 86_400_000);
      const remaining = retainUntil - Date.now();
      if (remaining > 0) await rawKv.set(bonlifePreviewKey(preview.previewId), preview, { px: remaining });
      await clearPendingOperation(binding, preview);
      await retainCompletedOperation(preview, binding);
    }
  }
  if (isFiveModule(resultModule) && preview.status === 'done' && !wellKind) {
    const resource = String(preview.changes.resource ?? '');
    const recordId = String(preview.changes.recordId ?? '');
    const spec = resourceSpec(resultModule, resource);
    if (spec && recordId) {
      const current = await findRecord(binding.bonAccountId, resultModule, resource, recordId);
      const baseResult = (preview.result ?? {}) as Record<string, unknown>;
      let readback: Record<string, unknown> | null = null;
      let readbackVerified = false;
      if (preview.action === 'delete') {
        // 删除回读证明：记录确已不存在才报 verified；仍存在不得报。
        readbackVerified = current === null;
      } else if (current) {
        readback = publicRecord(current, spec);
        // 内容核对：提交字段与日期须与当前记录逐项一致；版本核对：须与确认时写入的 revision 一致。
        const submitted = (preview.changes.fields ?? {}) as Record<string, string>;
        const committedRevision = typeof baseResult.committedRevision === 'string' ? baseResult.committedRevision : '';
        // 缺版本不能当作版本一致：旧回执（引入版本前的确认）没有 committedRevision 时标未核实；
        // readback 仍原样显示当前内容，前端提示未核实而非声称内容已改。
        readbackVerified = committedRevision !== ''
          && current.date === String(preview.changes.date ?? '')
          && Object.entries(submitted).every(([key, value]) => current[key] === value)
          && current.revision === committedRevision;
      }
      const nextResult = { ...baseResult, readback, readbackVerified };
      if (JSON.stringify(nextResult) !== JSON.stringify(preview.result)) {
        preview.result = nextResult;
        const retainUntil = preview.retainUntil ?? (preview.expiresAt + 86_400_000);
        const remaining = retainUntil - Date.now();
        if (remaining > 0) await rawKv.set(bonlifePreviewKey(preview.previewId), preview, { px: remaining });
      }
    }
  }
  // 微信内确认（新增/修改/删除待办）：写入已返回任务号但首次回读失败/不一致时预览为 uncertain。
  // 原号查询在原授权和连接下按原清单、任务号只读核实：新增/修改恢复且内容（任务号/清单/标题/日期，
  // 日期用 saveVerifyDateConsistent 按原待办查询时区口径、区分无日期与无法核实）一致才报完成；
  // 删除以「原任务确已不存在」为凭（readTaskGone 确证 gone，读取失败或仍在不得报完成）。
  // 无可靠依据（读取失败或不一致）继续待核实。待查标记在 commit 时已挂（单槽、按绑定）——本查询
  // 既不重挂也不清除其他操作的标记，故查/清旧单不会挤掉新单待查号；重复查询/提交均不再创建。
  // 保存结果与清标记是两次独立写入，不按同一事务认定。
  if (preview.kind === 'action' && preview.module === 'done'
      && (preview.action === 'add' || preview.action === 'update' || preview.action === 'delete')
      && preview.status === 'uncertain' && preview.result) {
    const baseResult = preview.result as Record<string, unknown>;
    const taskId = typeof baseResult.taskId === 'string' ? baseResult.taskId : '';
    const projectId = typeof baseResult.projectId === 'string' ? baseResult.projectId : '';
    if (taskId && projectId) {
      const connection = await readConnection(preview.bonAccountId);
      const retainUntil = preview.retainUntil ?? (preview.expiresAt + 86_400_000);
      const remaining = retainUntil - Date.now();
      let verifiedResult: Record<string, unknown> | null = null;
      if (connection && connectionFingerprint(connection) === preview.connectionId) {
        if (preview.action === 'delete') {
          const gone = await readTaskGone(connection, projectId, taskId, preview.bonAccountId);
          if (gone === 'gone') {
            verifiedResult = { taskId, projectId, projectName: preview.target.projectName, deleted: true };
          }
        } else if (preview.action === 'add') {
          // 新增：按日期核实（原号查询与 commit 回读同口径，区分无日期与无法核实）。
          const title = String(preview.changes.title ?? '').trim();
          const date = typeof preview.changes.date === 'string' ? preview.changes.date : null;
          let verified: TickTickTask | null = null;
          try {
            verified = await runAccountRequest(() => {
              authorizeAccountScope(preview.bonAccountId);
              return tickTickClient(connection).getTask(projectId, taskId);
            });
          } catch { verified = null; }
          if (verified && verified.id === taskId && verified.projectId === projectId
              && verified.title === title && saveVerifyDateConsistent(verified, date)) {
            verifiedResult = {
              taskId: verified.id, projectId: verified.projectId, projectName: preview.target.projectName,
              title: verified.title, date, status: typeof verified.status === 'number' ? verified.status : 0,
              startDate: verified.startDate, dueDate: verified.dueDate,
              timeZone: verified.timeZone, isAllDay: verified.isAllDay === true,
            };
          }
        } else {
          // 修改（军师复审退回 R4）：原号核实与 commit 回读共用同一目标计算与逐端严格核实（等价
          // UTC/+0800 通过）；回执日期＝列表截止日口径，与重开一致。
          const title = String(preview.changes.title ?? '').trim();
          const changeDate = typeof preview.changes.date === 'string' ? preview.changes.date : null;
          const beforeRec = (preview.before ?? {}) as Record<string, unknown>;
          const target = computeUpdateTarget(beforeRec, changeDate);
          let verified: TickTickTask | null = null;
          try {
            verified = await runAccountRequest(() => {
              authorizeAccountScope(preview.bonAccountId);
              return tickTickClient(connection).getTask(projectId, taskId);
            });
          } catch { verified = null; }
          if (target && verifyUpdateApplied(verified, taskId, projectId, title, target)) {
            verifiedResult = {
              taskId: verified.id, projectId: verified.projectId, projectName: preview.target.projectName,
              title: verified.title, date: target.endBasisDate, status: typeof verified.status === 'number' ? verified.status : 0,
              startDate: verified.startDate, dueDate: verified.dueDate,
              startMs: target.startMs, dueMs: target.dueMs,
              timeZone: verified.timeZone ?? 'Asia/Shanghai', isAllDay: verified.isAllDay === true,
            };
          }
        }
      }
      if (verifiedResult) {
        preview.result = verifiedResult;
        preview.changes.receiptProof = verifiedResult;
        preview.status = 'done';
        if (remaining > 0) await rawKv.set(bonlifePreviewKey(preview.previewId), preview, { px: remaining });
        await clearPendingOperation(binding, preview);
        await retainCompletedOperation(preview, binding);
      }
    }
  }
  return previewOutcome(preview, scope);
}
