import type { SchedulingRun } from './schedulingRules';

const planDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
export function currentTickTickPlan(plan: TickTickPlanDetails | null | undefined, now = new Date()): TickTickPlanDetails | null {
  return plan?.date === planDay.format(now) ? plan : null;
}

export interface TickTickPlanTask {
  id: string;
  projectId: string;
  title: string;
  minutes: number;
  durationBasis?: string;
  sourceRule?: 'always-today';
  reasons: string[];
  start?: string;
  end?: string;
}

export interface TickTickPlanInput {
  id: string; projectId: string; title: string; status?: number;
  isAllDay?: boolean; startDate?: string; dueDate?: string; timeZone?: string; tags?: string[];
}

export interface TickTickPlanReservation {
  id: string;
  projectId: string;
  title: string;
  intervals: { start: string; end: string }[];
  additionalMinutes: number;
  coveredByCalendar?: boolean;
  elapsedInterval?: { start: string; end: string };
  // 军师方案 C（TEA-14558 候选）：构造时按同一项目与任务 ID 标注隐藏项——
  // 受限响应面（同步/replan 回执、小工具与 PA Orche 查询）据此不回隐藏项标题/原始 ID/标签；
  // 本人网页 plan-details 保留主线展示。旧快照构造的行无此标志，按原样保留、不追溯推算。
  hidden?: boolean;
}

export interface TickTickPlanDetails {
  rules?: SchedulingRun;
  saveSeq?: number;
  inputs?: TickTickPlanInput[];
  date: string;
  generatedAt: string;
  selected: TickTickPlanTask[];
  // Older saved plans contain the selected tasks but no capacity snapshot.
  breakdown?: {
    clockRemainingMinutes: number;
    remainingWindows: { start: string; end: string }[];
    calendarEvents?: { title: string; start: string; end: string; overlapMinutes: number }[];
    windowMinutes: number;
    occupiedMinutes: number;
    freeMinutes: number;
    important: { id: string; projectId: string; title: string; minutes: number; additionalMinutes: number; durationBasis: string }[];
    importantAdditionalMinutes: number;
    importantReservationEnabled?: boolean;
    // Missing in legacy snapshots. These values are calculated by the scheduler.
    importantOccupiedMinutes?: number;
    freeAfterImportantMinutes?: number;
    taskReservations?: TickTickPlanReservation[];
    taskOccupiedMinutes?: number;
    taskAdditionalMinutes?: number;
    fixedAdditionalMinutes: number;
    afterReservationsMinutes: number;
    bufferMinutes: number;
    allocationRatio: number;
    afterBufferMinutes: number;
    dailyLimitMinutes: number | null;
    completedTodayMinutes: number;
    dailyLimitReductionMinutes: number;
    newTaskCapacityMinutes: number;
    cycleTargetMinutes: number;
    selectionMode?: 'remaining-time';
    unallocatedMinutes?: number;
  };
}
