import { describe, expect, it } from 'vitest';
import { dayAvailability, freeSlots, occupySlots, slotMinutes } from './_dailyAvailability';
import { estimateTaskMinutes, planTickTickDay, type DailyPlanState } from './_ticktickDailyPlan';
import type { TickTickTask } from './_ticktickTrips';
import type { OutlookAvailability } from '../src/utils/outlookCalendar';

const today = '2026-10-04';
const at = (hour: number, day = today) => `${day}T${String(hour).padStart(2, '0')}:00:00+08:00`;
const task = (id: string, fields: Partial<TickTickTask> = {}): TickTickTask => ({ id, projectId: 'inbox', title: id,
  status: 0, isAllDay: true, startDate: at(0), dueDate: at(0), ...fields });
const event = (start: number, end: number, title = '课程', day = today) => ({ title, start: at(start, day), end: at(end, day) });
const calendar = (events: OutlookAvailability['events'] = []): OutlookAvailability => ({ startDate: today, endDate: '2026-11-04', events });
const free = (overrides: Partial<Parameters<typeof dayAvailability>[0]> = {}) => dayAvailability({ calendar: calendar(), day: today, today,
  timezone: 'Asia/Shanghai', now: new Date(at(9)), tasks: [], fixed: [], completed: [], estimate: estimateTaskMinutes, ...overrides });
const state = (history: TickTickTask[] = []): DailyPlanState => ({ connectionId: 'same', deadlines: {}, history });
const plan = (tasks: TickTickTask[], overrides: Partial<Parameters<typeof planTickTickDay>[0]> = {}) => planTickTickDay({
  tasks, calendarState: {}, today, timezone: 'Asia/Shanghai', now: new Date(at(9)), state: state(), availability: calendar(), ...overrides });

describe('Outlook 实际空档', () => {
  it('明细区分距午夜、排期时段与日程占用，重叠和进行中的日程只扣一次', () => {
    const result = free({ now: new Date(`${today}T20:30:00+08:00`),
      calendar: calendar([event(20, 21, '阅读'), event(20, 21, '阅读')]),
      tasks: [task('reading', { title: '阅读', priority: 5, content: '(1h)' })] });
    expect(result.breakdown).toMatchObject({ clockRemainingMinutes: 210, windowMinutes: 90,
      occupiedMinutes: 30, freeMinutes: 60, importantAdditionalMinutes: 0,
      afterReservationsMinutes: 60, bufferMinutes: 0, allocationRatio: 1, importantReservationEnabled: true,
      importantOccupiedMinutes: 0, freeAfterImportantMinutes: 60 });
    expect(result.breakdown.importantReservations).toHaveLength(1);
    expect(result.breakdown.importantReservations[0].additionalMinutes).toBe(0);
    expect(result.remainingMinutes).toBe(60);
  });
  it('先预留未完成重要事项，再预留原定普通任务', () => {
    const important = task('important', { title: '准备材料', priority: 5, content: '(30m)' });
    const fixed = task('fixed', { content: '(10m)' });
    const result = free({ now: new Date(at(20)), calendar: calendar([event(10, 11, important.title)]),
      tasks: [important, fixed], fixed: [fixed] });
    expect(result.breakdown).toMatchObject({ clockRemainingMinutes: 240, windowMinutes: 120,
      freeMinutes: 120, importantAdditionalMinutes: 30, fixedAdditionalMinutes: 10,
      importantOccupiedMinutes: 30, freeAfterImportantMinutes: 90, afterReservationsMinutes: 80, bufferMinutes: 0 });
    expect(result.remainingMinutes).toBe(80);
  });
  it('午餐 11–14、晚餐 18–20 与重叠日程按并集扣除，没有额外休息系数', () => {
    expect(free().totalMinutes).toBe(480);
    expect(free({ calendar: calendar([event(9, 13), event(10, 14), event(9, 13)]) }).totalMinutes).toBe(360);
    expect(free({ calendar: calendar([event(11, 14), event(18, 20)]) }).totalMinutes).toBe(480);
    expect(free({ profile: 'evening' }).totalMinutes).toBe(120);
    for (const profile of ['day', 'evening', 'calendar'] as const) {
      expect(free({ profile }).slots.every(([start, end]) => ![[11, 14], [18, 20]].some(([from, to]) => start < Date.parse(at(to)) && end > Date.parse(at(from))))).toBe(true);
    }
  });
  it('按上海时区扣除 2026-10-07 回归样本与排期窗口的交集', () => {
    const day = '2026-10-07';
    const iso = (hour: number) => `${day}T${String(hour).padStart(2, '0')}:00:00+08:00`;
    const result = dayAvailability({
      calendar: { startDate: day, endDate: '2026-10-08', events: [
        { title: '奥森', start: iso(9), end: iso(11) },
        { title: '吃饭', start: iso(12), end: iso(13) },
        { title: '潘家园', start: iso(14), end: iso(16) },
      ] },
      day, today: day, timezone: 'Asia/Shanghai', now: new Date(iso(8)),
      tasks: [], fixed: [], completed: [], estimate: estimateTaskMinutes,
    });
    expect(result.breakdown).toMatchObject({ windowMinutes: 480, occupiedMinutes: 240, freeMinutes: 240 });
    expect(result.unmatchedEventMinutes).toBe(240);
    expect(result.remainingMinutes).toBe(240);
    expect(result.slots).toEqual([
      [Date.parse(iso(16)), Date.parse(iso(18))],
      [Date.parse(iso(20)), Date.parse(iso(22))],
    ]);
  });
  it('Outlook 与 TickTick 的同名唯一事项只计一次，歧义不猜配', () => {
    const important = task('reading', { title: '阅读', priority: 5 });
    const timed = task('training', { title: '训练', priority: 5, isAllDay: false, startDate: at(10), dueDate: at(11) });
    const cal = calendar([event(9, 10, '阅读'), event(10, 11, '训练')]);
    expect(free({ calendar: cal, tasks: [important, timed] }).totalMinutes).toBe(free({ calendar: cal }).totalMinutes);
    expect(free({ calendar: cal, tasks: [important, { ...important, id: 'another' }] }).totalMinutes).toBe(330);
  });
  it('只计算剩余时间，未定时重要事项从剩余空档先预留', () => {
    expect(free({ now: new Date(at(21)) }).remainingMinutes).toBe(60);
    expect(free({ now: new Date(at(21)), tasks: [task('important', { priority: 5, title: '重要事项 45分钟' })] }).remainingMinutes).toBe(15);
    expect(free({ now: new Date(at(23)) }).remainingMinutes).toBe(0);
  });
  it.each([[5, 300], [12, 300], [17, 120], [20, 60]])('在 %i 点只使用剩余空档，日程重叠部分不重复扣', (hour, minutes) => {
    const result = free({ now: new Date(at(hour)), calendar: calendar([event(9, 11), event(13, 14), event(20, 21)]) });
    expect(result.remainingMinutes).toBe(minutes);
    expect(result.slots.every(([start]) => start >= Date.parse(at(hour)))).toBe(true);
  });
  it('已错过但未完成的重要事项重新预留，未结束的具体时段不重复扣估时', () => {
    const important = task('reading', { title: '阅读 45分钟', priority: 5 });
    expect(free({ now: new Date(at(20)), calendar: calendar([event(9, 10, important.title)]),
      tasks: [important] }).remainingMinutes).toBe(75);
    expect(free({ now: new Date(at(20)), tasks: [task('timed', { priority: 5, isAllDay: false,
      startDate: at(9), dueDate: at(10) })] }).remainingMinutes).toBe(60);
    expect(free({ now: new Date(at(20)), tasks: [task('timed', { priority: 5, isAllDay: false,
      startDate: at(20), dueDate: at(21) })] }).remainingMinutes).toBe(60);
  });
  it('正在进行的约定只占剩余部分，未来日期仍按完整一天参与周期分配', () => {
    const result = free({ now: new Date(`${today}T20:30:00+08:00`), calendar: calendar([event(20, 21, '阅读')]),
      tasks: [task('reading', { title: '阅读', priority: 5 })] });
    expect(result.remainingMinutes).toBe(60);
    expect(free({ now: new Date(at(20)), day: '2026-10-05' }).remainingMinutes).toBe(480);
  });
  it('重要清单保留不关我事，排除 routine、隐藏、已完成及未来事项', () => {
    const result = free({ now: new Date(at(21)), tasks: [
      task('included', { priority: 5, tags: ['不关我事'], content: '(20m)' }),
      task('routine', { priority: 5, tags: ['routine'], content: '(30m)' }),
      task('hidden', { priority: 5, tags: ['hidden'], content: '(30m)' }),
      task('done', { priority: 5, status: 2, content: '(30m)' }),
      task('future', { priority: 5, dueDate: at(0, '2026-10-05'), content: '(30m)' }),
    ] });
    expect(result.breakdown.importantReservations.map(item => item.task.id)).toEqual(['included']);
    expect(result.breakdown).toMatchObject({ importantAdditionalMinutes: 20, freeAfterImportantMinutes: 40 });
    expect(result.remainingMinutes).toBe(40);
  });
  it('重要事项定时区间与 Outlook 重叠只扣并集，未定时估时再扣一次', () => {
    const result = free({ now: new Date(at(20)), calendar: calendar([event(20, 21)]), tasks: [
      task('timed', { priority: 5, isAllDay: false, startDate: `${today}T20:30:00+08:00`, dueDate: `${today}T21:30:00+08:00` }),
      task('untimed', { priority: 5, content: '(15m)' }),
    ] });
    expect(result.breakdown).toMatchObject({ freeMinutes: 60, importantAdditionalMinutes: 15,
      importantOccupiedMinutes: 45, freeAfterImportantMinutes: 15, afterReservationsMinutes: 15 });
    expect(result.remainingMinutes).toBe(15);
  });
  it('已完成任务若已在日历中占用时间，不再扣一次；未记在日历的完成量仍占额度', () => {
    const done = task('done', { title: '阅读', status: 2, completedTime: at(10) });
    expect(free({ calendar: calendar([event(9, 10, '阅读')]), completed: [done] }).completedMinutes).toBe(0);
    expect(free({ completed: [done] }).completedMinutes).toBe(15);
  });
  it('跨午夜占用与连续空档正确裁剪', () => {
    expect(free({ calendar: calendar([{ title: '行程', start: '2026-10-03T23:00:00+08:00', end: at(10) }]) }).totalMinutes).toBe(420);
    const slots = freeSlots([[0, 120 * 60_000]], [[30 * 60_000, 60 * 60_000], [90 * 60_000, 120 * 60_000]]);
    expect(slotMinutes(slots)).toBe(60);
    expect(occupySlots(slots, 45)).toBe(false);
  });
  it('时区不同时，日程和空档窗口仍能正确对齐', () => {
    const londonNow = new Date('2026-10-04T09:00:00Z');
    const result = dayAvailability({
      calendar: { startDate: today, endDate: '2026-11-04', events: [
        { title: 'London Meeting', start: '2026-10-04T10:00:00Z', end: '2026-10-04T11:00:00Z' }
      ] },
      day: today, today, timezone: 'UTC', now: londonNow,
      tasks: [], fixed: [], completed: [], estimate: estimateTaskMinutes
    });
    expect(result.totalMinutes).toBe(420);
    expect(result.remainingMinutes).toBe(420);
  });
});

describe('根据日历安排普通待办', () => {
  it.each(['travel', 'intern'])('%s 日期标记不占用下午，晚间约定仍扣时且任务场景仍生效', (scene) => {
    const s = state();
    const result = plan([
      task('ordinary', { content: '(30m)' }),
      task('home-only', { tags: ['寄'], content: '(10m)' }),
    ], { state: s, calendarState: { tagMap: { [today]: scene } },
      now: new Date(`${today}T14:45:01+08:00`), availability: calendar([event(19, 22, '晚间约定')]) });
    expect(result.summary).toMatchObject({ todayCount: 1, plannedMinutes: 30, availableMinutes: 194 });
    expect(s.briefing!.selected.map(t => t.id)).toEqual(['ordinary']);
    expect(s.briefing!.breakdown).toMatchObject({ windowMinutes: 314, occupiedMinutes: 120,
      freeMinutes: 194, afterReservationsMinutes: 194, newTaskCapacityMinutes: 194 });
  });
  it.each(['day', 'evening', 'calendar'] as const)('%s 模式在不同日期场景下使用相同时间预算', (profile) => {
    const tasks = [task('ordinary', { content: '(30m)' })];
    const overrides = { availabilityProfile: profile, availability: calendar([event(15, 16), event(20, 21)]) };
    const expected = plan(tasks, overrides).summary;
    for (const scene of ['travel', 'intern']) {
      expect(plan(tasks, { ...overrides, calendarState: { tagMap: { [today]: scene } } }).summary).toEqual(expected);
    }
  });
  it('保存同次排期明细、日上限扣减、所选任务与估时来源，读取不需要重新推断', () => {
    const s = state([task('done', { content: '(45m)', status: 2, completedTime: at(10) })]);
    const result = plan([task('short', { title: '小任务', content: '（1m）' })], { state: s,
      now: new Date(at(20)), budgetMinutes: 60 });
    expect(s.briefing).toMatchObject({ date: today, generatedAt: new Date(at(20)).toISOString(),
      selected: [{ id: 'short', minutes: 1, durationBasis: '待办描述中的时长标注' }],
      breakdown: { afterBufferMinutes: 120, completedTodayMinutes: 45, dailyLimitMinutes: 60,
        dailyLimitReductionMinutes: 105, newTaskCapacityMinutes: 15 } });
    expect(s.briefing!.selected.reduce((sum, task) => sum + task.minutes, 0)).toBe(result.summary.plannedMinutes);
    expect(s.briefing!.selected).toHaveLength(result.summary.todayCount);
    expect(s.briefing!.selected[0].reasons.join('；')).toContain('可放入剩余空档');
  });
  it('四次执行逐次缩减未完成任务，摘要与实际剩余容量一致', () => {
    let tasks = Array.from({ length: 32 }, (_, i) => task(String(i), { repeatFlag: 'RRULE:FREQ=WEEKLY' }));
    const s = state();
    for (const [hour, minutes, count] of [[5, 480, 32], [12, 360, 24], [17, 180, 12], [20, 120, 8], [23, 0, 0]]) {
      const result = plan(tasks, { state: s, now: new Date(at(hour)) });
      expect(result.summary).toMatchObject({ availableMinutes: minutes, plannedMinutes: minutes, todayCount: count });
      tasks = tasks.map(t => ({ ...t, startDate: at(0, result.dates.get(t.id)), dueDate: at(0, result.dates.get(t.id)) }));
    }
  });
  it('延迟执行按实际时刻计算，上午完成的任务不能恢复已经过去的时间', () => {
    const tasks = Array.from({ length: 30 }, (_, i) => task(String(i)));
    const history = Array.from({ length: 10 }, (_, i) => task(`done${i}`, { status: 2, completedTime: at(10) }));
    const result = plan(tasks, { now: new Date(`${today}T20:45:00+08:00`), state: state(history) });
    expect(result.summary).toMatchObject({ availableMinutes: 75, plannedMinutes: 75, todayCount: 5 });
  });
  it('设置手动每日上限时也受剩余时间约束，上限不会在每次执行时重置', () => {
    const tasks = Array.from({ length: 30 }, (_, i) => task(String(i)));
    for (const availability of [calendar(), undefined]) {
      expect(plan(tasks, { availability, now: new Date(at(21)), budgetMinutes: 240 }).summary.availableMinutes).toBe(60);
      expect(plan(tasks, { availability, now: new Date(at(23)), budgetMinutes: 240 }).summary.todayCount).toBe(0);
      const history = [task('done', { title: '任务 45分钟', status: 2, completedTime: at(10) })];
      expect(plan(tasks, { availability, now: new Date(at(20)), budgetMinutes: 60, state: state(history) })
        .summary.availableMinutes).toBe(15);
    }
  });
  it('空闲日增加，繁忙日减少，场景限制始终保留', () => {
    const tasks = Array.from({ length: 20 }, (_, i) => task(String(i), { repeatFlag: 'RRULE:FREQ=WEEKLY' }));
    const quiet = plan(tasks);
    const busy = plan(tasks, { availability: calendar([event(9, 20)]) });
    expect(quiet.summary.plannedMinutes).toBeGreaterThan(30);
    expect(busy.summary.plannedMinutes).toBeLessThan(quiet.summary.plannedMinutes);
    expect(busy.summary.plannedMinutes).toBeLessThanOrEqual(120);
    const scene = plan([
      task('home', { tags: ['寄'], repeatFlag: 'RRULE:FREQ=WEEKLY' }),
      task('once', { tags: ['寄'] }),
    ], { calendarState: { tagMap: { [today]: 'school', '2026-10-05': 'home' } } });
    expect(scene.dates.has('once')).toBe(false);
    expect(scene.dates.get('home')).toBe('2026-10-05');
  });
  it('总分钟足够但没有连续长空档时，长任务不塞进今日', () => {
    const busy = [event(9, 10), event(11, 12), event(13, 14), event(15, 16), event(17, 18), event(19, 20), event(21, 22)];
    const result = plan([task('long', { title: '电影' }), task('small', { title: '喷雾' })], { availability: calendar(busy) });
    expect(result.dates.get('long')).toBe('2026-10-05');
    expect(result.dates.get('small')).toBe(today);
  });
  it('未来空闲不再缩减今天的可用容量；反复同步结果稳定', () => {
    const tasks = Array.from({ length: 20 }, (_, i) => task(String(i), { repeatFlag: 'RRULE:FREQ=WEEKLY' }));
    const history = tasks.map(t => ({ ...t, status: 2, completedTime: '2026-10-01T09:00:00+08:00' }));
    const quiet = plan(tasks, { state: state(history) });
    const s = state(history);
    const availability = calendar(['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08'].map(day => event(9, 22, '满课', day)));
    const busy = plan(tasks, { state: s, availability });
    expect(busy.summary.todayCount).toBe(20);
    expect(quiet.summary.todayCount).toBe(20);
    const moved = tasks.map(t => ({ ...t, startDate: at(0, busy.dates.get(t.id)), dueDate: at(0, busy.dates.get(t.id)) }));
    expect(plan(moved, { state: s, availability })).toEqual(busy);
  });
  it('完成后的额度不会无限回填，手动上限可选，范围不足则不猜空闲', () => {
    const history = Array.from({ length: 32 }, (_, i) => task(`done${i}`, { status: 2, completedTime: at(10) }));
    expect(plan([task('new')], { state: state(history) }).summary.todayCount).toBe(0);
    expect(plan(Array.from({ length: 10 }, (_, i) => task(String(i))), { budgetMinutes: 30 }).summary.plannedMinutes).toBe(30);
    expect(() => plan([task('new')], { availability: { ...calendar(), endDate: today } })).toThrow('范围不足');
  });
  it('空闲只填入无优先级和低优先级，未来的中优先级和高优先级不被拉入', () => {
    const later = '2026-10-10T00:00:00+08:00';
    const medium = task('medium', { priority: 3, content: '(30m)', dueDate: later });
    const low = task('low', { priority: 1, content: '(30m)', dueDate: later });
    const none = task('none', { priority: 0, content: '(30m)', dueDate: later });
    const high = task('high', { priority: 5, content: '(30m)', dueDate: later });
    const result = plan([medium, low, none, high], { now: new Date(at(21)) });
    expect(result.dates.has('medium')).toBe(false);
    expect(result.dates.has('high')).toBe(false);
    expect([result.dates.get('low'), result.dates.get('none')].sort()).toEqual([today, today]);
  });
  it('今天的中优先级不因空档不足被挪走，低优先级仍可延后', () => {
    const medium = task('medium', { priority: 3, content: '(45m)' });
    const low = task('low', { priority: 1, content: '(30m)' });
    const result = plan([medium, low], { now: new Date(at(21)) });
    expect(result.dates.has('medium')).toBe(false);
    expect(result.dates.get('low')).toBe('2026-10-05');
    expect(result.summary).toMatchObject({ todayCount: 0, plannedMinutes: 0, availableMinutes: 15 });
  });
  it('中优先级定时占用只扣剩余窗口交集，结束等于开始时按估时，重叠只扣一次', () => {
    const timed = task('timed', { priority: 3, isAllDay: false, startDate: `${today}T20:30:00+08:00`, dueDate: `${today}T22:30:00+08:00` });
    const openEnded = task('open', { priority: 3, isAllDay: false, content: '(40m)', startDate: `${today}T20:30:00+08:00`, dueDate: `${today}T20:30:00+08:00` });
    const high = task('high', { priority: 5, isAllDay: false, startDate: `${today}T20:00:00+08:00`, dueDate: `${today}T21:00:00+08:00` });
    const medium = task('medium', { priority: 3, isAllDay: false, startDate: `${today}T20:30:00+08:00`, dueDate: `${today}T21:30:00+08:00` });
    expect(free({ now: new Date(at(20)), tasks: [timed] }).remainingMinutes).toBe(30);
    expect(free({ now: new Date(at(20)), tasks: [openEnded] }).remainingMinutes).toBe(80);
    expect(free({ now: new Date(at(20)), tasks: [high, medium] }).remainingMinutes).toBe(30);
  });
  it('隐藏、routine 和不关我事的中优先级不预留估时', () => {
    const result = free({ now: new Date(at(21)), tasks: [
      task('hidden', { priority: 3, tags: ['hidden'], content: '(30m)' }),
      task('routine', { priority: 3, tags: ['routine'], content: '(30m)' }),
      task('other', { priority: 3, tags: ['不关我事'], content: '(30m)' }),
    ] });
    expect(result.remainingMinutes).toBe(60);
  });
  it('未匹配到任务的 Outlook 日程会正确扣减每日上限额度', () => {
    const pool = [task('task', { content: '(30m)' })];
    const result = plan(pool, {
      availability: calendar([{ title: 'Meeting', start: at(9), end: at(10) }]),
      budgetMinutes: 60
    });
    expect(result.summary.todayCount).toBe(0);
    expect(result.summary.availableMinutes).toBe(0);
  });
});
