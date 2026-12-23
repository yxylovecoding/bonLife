import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import LifePlanDetails from '../src/life/LifePlanDetails';
import { planTickTickDay, type DailyPlanState } from './_ticktickDailyPlan';
import { projectRestrictedPlan } from './_ticktickPlanDetails';
import { withActiveRule, withRulePolicy } from './_rulePolicy';
import { defaultRuleConfig } from '../src/utils/schedulingRules';
import type { TickTickTask } from './_ticktickTrips';

const today = '2026-10-11';
const task = (id: string, minutes: number, priority = 0): TickTickTask => ({ id, projectId: 'inbox', title: id,
  content: `(${minutes}m)`, status: 0, isAllDay: true, dueDate: `${today}T00:00:00+08:00`, priority });
const state = (): DailyPlanState => ({ connectionId: 'test', history: [], deadlines: {} });
const shown = (s: DailyPlanState) => renderToStaticMarkup(createElement(LifePlanDetails, { plan: s.briefing! }));

describe('后台排期与页面共用预算', () => {
  it.each([['22:00', 0], ['21:45', 15]])('日程从 %s 开始时，页面区分完整时长和排期占用', (start, occupiedMinutes) => {
    const s = state();
    const end = start === '22:00' ? '22:30' : '22:15';
    planTickTickDay({ state: s, today, now: new Date(`${today}T20:00:00+08:00`), calendarState: {}, tasks: [],
      availability: { startDate: today, endDate: '2026-11-12', events: [
        { title: '洗头', start: `${today}T${start}:00+08:00`, end: `${today}T${end}:00+08:00` },
      ] } });
    const html = shown(s);
    expect(html).toContain('<span>洗头</span><span>30 分钟</span>');
    expect(html).toContain(`Outlook 日程 · 共 1 项 · 占用可排期时间 ${occupiedMinutes} 分钟`);
    expect(html).toContain(`<dt>扣除日程后剩余</dt><dd>${120 - occupiedMinutes} 分钟</dd>`);
  });
  it.each([[91, 0, 0], [61, 30, 1], [120, 0, 0]])('空闲91分钟、重要事项%i分钟，新增额度为%i分钟', (important, capacity, count) => {
    const s = state();
    const result = planTickTickDay({ state: s, today, now: new Date(`${today}T15:28:01+08:00`),
      tasks: [task('ordinary-long', 60), task('ordinary-short', 30), task('important', important, 5)],
      calendarState: { tagMap: { [today]: 'travel' } }, availability: { startDate: today, endDate: '2026-11-12', events: [
        { title: '晚间约定', start: `${today}T19:00:00+08:00`, end: `${today}T22:00:00+08:00` },
        { title: '吃饭', start: `${today}T17:00:00+08:00`, end: `${today}T18:00:00+08:00` },
      ] } });
    expect(s.briefing!.breakdown).toMatchObject({ windowMinutes: 271, occupiedMinutes: 180, freeMinutes: 91,
      importantOccupiedMinutes: important, freeAfterImportantMinutes: capacity, newTaskCapacityMinutes: capacity });
    expect(result.summary).toMatchObject({ availableMinutes: capacity, plannedMinutes: capacity, todayCount: count });
    expect(s.briefing!.selected.reduce((sum, t) => sum + t.minutes, 0)).toBeLessThanOrEqual(capacity);
    if (!count) expect(result.dates.get('ordinary-short')).toBe('2026-10-12');
    const html = shown(s);
    expect(html).toContain(`<dt>扣除今日事预留后剩余</dt><dd>${capacity} 分钟</dd>`);
    expect(html).toContain(`<dt>本轮可新增安排</dt><dd>${capacity} 分钟</dd>`);
    expect(html).toContain(`今日事 · 共 ${1 + count} 项`);
  });
  it('重要事项已有 Outlook 预约时不重复扣除，页面显示另需时间', () => {
    const s = state();
    planTickTickDay({ state: s, today, now: new Date(`${today}T20:00:00+08:00`), calendarState: {},
      tasks: [task('预约事项', 60, 5), task('未定时重要事项', 30, 5), task('ordinary', 30)],
      availability: { startDate: today, endDate: '2026-11-12', events: [
        { title: '预约事项', start: `${today}T20:00:00+08:00`, end: `${today}T21:00:00+08:00` },
      ] } });
    expect(s.briefing!.breakdown).toMatchObject({ freeMinutes: 60, importantAdditionalMinutes: 30,
      importantOccupiedMinutes: 30, freeAfterImportantMinutes: 30, newTaskCapacityMinutes: 30 });
    expect(s.briefing!.selected.map(t => t.id)).toEqual(['ordinary']);
    expect(shown(s)).toContain('今日事 · 共 3 项');
    expect(shown(s)).toContain('定时占用 0 分钟 · 另需预留 30 分钟');
    expect(shown(s)).toContain('日程已预留');
    expect(shown(s)).toContain('<dt>本轮可新增安排</dt><dd>30 分钟</dd>');
  });
  it('旧快照直接显示后台额度，不在前端制造二次扣减', () => {
    const s = state();
    planTickTickDay({ state: s, today, now: new Date(`${today}T20:00:00+08:00`), calendarState: {},
      tasks: [task('ordinary', 30)], budgetMinutes: 60 });
    delete s.briefing!.breakdown!.taskReservations;
    s.briefing!.breakdown!.important = [{ ...task('important', 90, 5), minutes: 90, additionalMinutes: 0, durationBasis: '' }];
    expect(shown(s)).toContain('<dt>本轮可新增安排</dt><dd>60 分钟</dd>');
    expect(shown(s)).toContain('这份快照仅保存了部分待办明细');
  });
  it('今日事列出重叠定时事项、已过时的中优先级任务和固定安排，额度按时间并集扣除', () => {
    const s = state();
    const timed = (id: string, start: string, minutes: number, priority: number, tags: string[] = []): TickTickTask => ({
      ...task(id, minutes, priority), isAllDay: false, tags, startDate: `${today}T${start}:00+08:00`, dueDate: `${today}T${start}:00+08:00`,
    });
    planTickTickDay({ state: s, today, now: new Date(`${today}T16:03:00+08:00`), calendarState: {},
      tasks: [timed('体力', '16:00', 15, 3), timed('去黑头', '20:00', 15, 3, ['hidden']),
        timed('晚上洗漱', '20:00', 15, 5, ['routine', 'hidden']), timed('力扣', '10:00', 30, 3),
        { ...task('看电影', 120, 1), tags: ['always-today'] }],
      availability: { startDate: today, endDate: '2026-11-12', events: [] },
    });
    expect(s.briefing!.breakdown).toMatchObject({ taskOccupiedMinutes: 27, taskAdditionalMinutes: 150, newTaskCapacityMinutes: 60 });
    const html = shown(s);
    expect(html).toContain('今日事 · 共 5 项');
    expect(html).toContain('<span>体力</span><span>16:03–16:15</span>');
    expect(html).toContain('<span>去黑头</span><span>20:00–20:15</span>');
    expect(html).toContain('<span>晚上洗漱</span><span>20:00–20:15</span>');
    expect(html).toContain('<span>力扣</span><span>10:00–10:30 已过时 · 预留 30 分钟</span>');
    expect(html).toContain('<span>看电影</span><span>固定今日 · 预留 120 分钟</span>');
    expect(html.match(/看电影/g)).toHaveLength(1);
  });
  it('普通轮换优先于固定今日时，低优先级的电影按空档入选', () => {
    const s = state();
    const config = defaultRuleConfig();
    config.order = ['daily-plan', ...config.order.filter(rule => rule !== 'daily-plan')];
    withRulePolicy(config, () => withActiveRule('daily-plan', () => planTickTickDay({
      state: s, today, now: new Date(`${today}T20:00:00+08:00`), calendarState: {},
      tasks: [{ ...task('看电影', 120, 1), tags: ['always-today'] }],
      availability: { startDate: today, endDate: '2026-11-12', events: [] },
    })));
    expect(shown(s)).toContain('<span>看电影</span><span>本轮安排 · 120 分钟</span>');
    expect(s.briefing!.breakdown?.fixedAdditionalMinutes).toBe(0);
  });
  it('隐藏项仍计时而身份受控：重叠只扣一次、额外预留与剩余额度不变、未隐藏定时项仍可见、旧标签兼容', () => {
    const s = state();
    const timed = (id: string, start: string, end: string, minutes: number, tags: string[] = []): TickTickTask => ({
      ...task(id, minutes, 3), isAllDay: false, tags,
      startDate: `${today}T${start}:00+08:00`, dueDate: `${today}T${end}:00+08:00`,
    });
    planTickTickDay({ state: s, today, now: new Date(`${today}T16:00:00+08:00`), calendarState: {},
      tasks: [
        timed('可见定时项', '20:00', '20:15', 15),
        timed('隐藏重叠项', '20:10', '20:25', 15, ['hidden']),
        timed('旧标签隐藏项', '21:00', '21:15', 15, ['bon-hidden']),
      ],
      availability: { startDate: today, endDate: '2026-11-12', events: [] },
    });
    const breakdown = s.briefing!.breakdown!;
    // 重叠只扣一次：20:00-20:15 与 20:10-20:25 取并集 25 分钟，加 21:00-21:15 的 15 分钟＝40；
    // 若逐项相加会是 45——40 证明隐藏与可见项的占用并集只扣一次（隐藏占用仍计时）。
    expect(breakdown.taskOccupiedMinutes).toBe(40);
    // 网页展示保留主线：未隐藏定时项仍可见（隐藏项在网页的展示由主线用例保障）。
    expect(shown(s)).toContain('可见定时项');
    // 行按构造时标注 hidden（同一项目与任务 ID；受限响应面的受控投影依据，旧标签 bon-hidden 兼容）。
    const rows = breakdown.taskReservations!;
    expect(rows.find(item => item.id === '隐藏重叠项')?.hidden).toBe(true);
    expect(rows.find(item => item.id === '旧标签隐藏项')?.hidden).toBe(true);
    expect(rows.find(item => item.id === '可见定时项')?.hidden).toBeFalsy();
    // 受控投影（C.1）后额外预留与剩余额度不变（计时口径保留），隐藏项身份不回传；
    // 实时可见集合仅含「可见定时项」（同项目与任务 ID），隐藏行与缺标记行均去身份。
    const stripped = projectRestrictedPlan(s.briefing!, new Set(['inbox:可见定时项']));
    expect(stripped.breakdown!.taskOccupiedMinutes).toBe(breakdown.taskOccupiedMinutes);
    expect(stripped.breakdown!.taskAdditionalMinutes).toBe(breakdown.taskAdditionalMinutes);
    expect(stripped.breakdown!.newTaskCapacityMinutes).toBe(breakdown.newTaskCapacityMinutes);
    const strippedText = JSON.stringify(stripped.breakdown!.taskReservations);
    expect(strippedText).not.toContain('隐藏重叠项');
    expect(strippedText).not.toContain('旧标签隐藏项');
    expect(strippedText).toContain('可见定时项');
  });
});
