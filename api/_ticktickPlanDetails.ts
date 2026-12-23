import { createHash } from 'node:crypto';
import { currentTickTickPlan, type TickTickPlanDetails } from '../src/utils/tickTickPlanDetails.js';
import { kv } from './_accountKv.js';
import { DAILY_PLAN_KEY, type DailyPlanState } from './_ticktickDailyPlan.js';
import { decryptTickTickToken, TICKTICK_CONNECTION_KEY, type TickTickConnection } from './_ticktickTrips.js';
import { hasHiddenTag } from './_ticktickHiddenTag.js';

export const dailyPlanHistoryKey = (date: string) => `ticktick:daily-plan-briefing:v1:${date}`;

export function publicPlanDetails(plan: TickTickPlanDetails): TickTickPlanDetails {
  const { inputs: _inputs, ...rest } = plan;
  return rest;
}

// 军师方案 C.1（TEA-14558 候选·旧快照隐私修复＋补测缺口）：受限响应面的受控明细投影——
// 受限响应只有在快照与当前状态均能确认可见时才返回任务身份：
// liveVisibleKeys 为确认可见（未隐藏、未删除、且回读已核实）的「projectId:taskId」集合——
// sync/replan 回执用执行后确认状态（draft.commit 回读验证；回读失败的任务已排除），
// 当日简报用查询时读取的实时任务；null 表示当前状态无法核实（历史回查、
// plan-details/execution 无实时读取）——一律去身份。
// 快照证据（军师 bde064c 补测）：预留行自身带 hidden 标记，标记须显式 false，
// inputs 条目标隐藏＝证据矛盾→去身份（条目缺失不矛盾，行标记即可确认）；
// 清单行（selected/important）自身没有可见标记，必须取得快照正面证据——inputs
// 条目存在且未标隐藏，缺条目＝缺证据、不得当作「未隐藏」，并核对同任务预留行
// 冲突（同键预留行显式标隐藏时清单身份同样不回）。
// 占时、额外预留、额度、窗口和汇总数字全部保留。本人网页的 plan-details
// （readTickTickPlanDetails）不走本函数，保留原展示与占时计算。
export function projectRestrictedPlan(plan: TickTickPlanDetails, liveVisibleKeys: Set<string> | null): TickTickPlanDetails {
  const { inputs, selected, breakdown, ...rest } = plan;
  const inputHidden = new Map<string, boolean>();
  for (const input of inputs ?? []) inputHidden.set(`${input.projectId}:${input.id}`, hasHiddenTag(input));
  const liveConfirmed = (projectId: string, id: string) => liveVisibleKeys !== null
    && liveVisibleKeys.has(`${projectId}:${id}`);
  // 预留行：行标记显式 false（快照证据）＋实时确认可见＋inputs 未标隐藏（矛盾检查）。
  const reservedConfirmed = (projectId: string, id: string) => liveConfirmed(projectId, id)
    && inputHidden.get(`${projectId}:${id}`) !== true;
  // 清单行：无行标记，须 inputs 正面证据（条目存在且未标隐藏）＋实时确认＋同任务
  // 预留行未显式标隐藏（冲突检查）。缺 inputs 条目＝缺证据→去身份。
  const reservedHidden = new Set<string>();
  for (const row of breakdown?.taskReservations ?? []) {
    if (row.hidden === true) reservedHidden.add(`${row.projectId}:${row.id}`);
  }
  const manifestConfirmed = (projectId: string, id: string) => liveConfirmed(projectId, id)
    && inputHidden.get(`${projectId}:${id}`) === false
    && !reservedHidden.has(`${projectId}:${id}`);
  const gatedSelected = (selected ?? []).filter(item => manifestConfirmed(item.projectId, item.id));
  let gatedBreakdown = breakdown;
  if (breakdown) {
    gatedBreakdown = { ...breakdown };
    if (Array.isArray(breakdown.important)) {
      gatedBreakdown.important = breakdown.important.filter(item => manifestConfirmed(item.projectId, item.id));
    }
    if (Array.isArray(breakdown.taskReservations)) {
      gatedBreakdown.taskReservations = breakdown.taskReservations.filter(row =>
        row.hidden === false && reservedConfirmed(row.projectId, row.id));
    }
  }
  return { ...rest, selected: gatedSelected, breakdown: gatedBreakdown };
}

// A read-only snapshot: opening details never reruns the scheduler or edits tasks.
export async function readTickTickPlanDetails() {
  const [connection, saved] = await Promise.all([
    kv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY), kv.get<DailyPlanState>(DAILY_PLAN_KEY),
  ]);
  if (!connection || !saved?.briefing) return null;
  const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
  const plan = saved.connectionId === createHash('sha256').update(token).digest('hex') ? currentTickTickPlan(saved.briefing) : null;
  return plan ? publicPlanDetails(plan) : null;
}

export async function readTickTickPlanDetailsFor(date: string, options: { includeInputs?: boolean } = {}) {
  const connection = await kv.get<TickTickConnection>(TICKTICK_CONNECTION_KEY);
  if (!connection) return null;
  const token = decryptTickTickToken(connection.encryptedToken, (process.env.SYNC_SECRET || '').trim());
  const connectionId = createHash('sha256').update(token).digest('hex');
  const saved = await kv.get<DailyPlanState>(DAILY_PLAN_KEY);
  let plan: TickTickPlanDetails | null = saved?.briefing && saved.briefing.date === date && saved.connectionId === connectionId ? saved.briefing : null;
  if (!plan) {
    const history = await kv.get<{ connectionId?: string; briefing?: TickTickPlanDetails }>(dailyPlanHistoryKey(date));
    plan = history?.briefing && history.briefing.date === date && history.connectionId === connectionId ? history.briefing : null;
  }
  if (!plan) return null;
  return options.includeInputs ? plan : publicPlanDetails(plan);
}
