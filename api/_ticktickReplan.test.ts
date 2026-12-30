import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRuleReplan } from './_ruleReplan';
import { replanRemainingToday } from './_ticktickReplan';
import { defaultRuleConfig, readRuleConfig, removeSchedulingRule, type SchedulingRuleId } from '../src/utils/schedulingRules';
import { DAILY_PLAN_KEY, DAILY_PLAN_SETTINGS_KEY, PLAN_SAVE_SEQ_KEY } from './_ticktickDailyPlan';
import { BEIJING, GUANGZHOU, DEFAULT_INTERNSHIP_RULES } from '../src/utils/internship';
import type { TickTickTask } from './_ticktickTrips';

const m = vi.hoisted(() => ({ data: new Map<string, any>(), tasks: [] as TickTickTask[], history: [] as TickTickTask[], abandoned: [] as TickTickTask[], abandonedRead: vi.fn(),
  get: vi.fn(), write: vi.fn(), create: vi.fn(), historyRead: vi.fn(), snapshot: vi.fn(), fullOutlook: vi.fn(), saveOutlook: vi.fn(),
  acquire: vi.fn(), release: vi.fn(), rain: vi.fn(), weather: vi.fn(), hourlyRain: vi.fn(), laundry: vi.fn(), exercise: vi.fn(), publishTraining: vi.fn(), hairOutlook: vi.fn(), chargingOutlook: vi.fn(),
  trip: vi.fn(), wish: vi.fn(), period: vi.fn(), pickupOutlook: vi.fn(), tagsRead: vi.fn(), locationFailure: false, realLocations: false, city: '北京' }));
vi.mock('./_accountKv.js', () => ({ kv: {
  mget: async (...keys: string[]) => keys.map(key => structuredClone(m.data.get(key) ?? null)),
  mset: async (values: Record<string, unknown>) => { for (const [key, value] of Object.entries(values)) m.data.set(key, structuredClone(value)); },
  get: async (key: string) => structuredClone(m.data.get(key) ?? null), hgetall: async (key: string) => structuredClone(m.data.get(key) ?? null),
  eval: async (_script: string, [key]: string[]) => { m.data.delete(key); return 1; },
  incr: async (key: string) => { const next = Number(m.data.get(key) ?? 0) + 1; m.data.set(key, next); return next; },
  set: async (key: string, value: unknown) => { m.data.set(key, structuredClone(value)); return 'OK'; },
} }));
// The November work/rest fixtures have no statutory overrides. Keep the
// real boncal date logic without consulting the live holiday service.
vi.mock('./_bonCal/holidays.js', () => ({ readHolidayYear: async () => ({}) }));
vi.mock('./_ticktickLock.js', () => ({ acquireTickTickLock: m.acquire, releaseTickTickLock: m.release }));
vi.mock('./_outlookSync.js', () => ({ OUTLOOK_CONNECTION_KEY: 'outlook:calendar-connection:v1', OUTLOOK_READ_STATUS_KEY: 'outlook:calendar-read-status:v1', syncOutlookCalendar: m.fullOutlook, saveOutlookSnapshot: m.saveOutlook }));
vi.mock('./_outlookCalendar.js', () => ({ decryptOutlookConnection: () => ({ policy: 'manual' }), readOutlookSnapshot: m.snapshot }));
vi.mock('./_taskVisibilityRules.js', async original => {
  const actual = await original<typeof import('./_taskVisibilityRules')>();
  return { ...actual, visibilityInputs: async (...args: Parameters<typeof actual.visibilityInputs>) => m.realLocations
    ? actual.visibilityInputs(...args)
    : { journal: m.data.get('journal') ?? {}, locations: m.locationFailure ? null : { names: ['北京', '广州', '清迈'], today: m.city ? [m.city] : [], unknown: !m.city } } };
});
vi.mock('./_ticktickLaundry.js', async original => ({ ...await original<typeof import('./_ticktickLaundry')>(), syncLaundrySchedule: m.laundry }));
vi.mock('./_ticktickExercise.js', async original => ({ ...await original<typeof import('./_ticktickExercise')>(), syncExerciseSchedule: m.exercise }));
vi.mock('./_lifeTraining.js', () => ({ syncTrainingSource: m.publishTraining }));
vi.mock('./_outlookHairWash.js', () => ({ syncHairWashOutlook: m.hairOutlook }));
vi.mock('./_outlookCharging.js', () => ({ syncChargingOutlook: m.chargingOutlook }));
vi.mock('./_outlookLaundry.js', () => ({ syncLaundryOutlook: async () => ({ created: 0, updated: 0 }) }));
vi.mock('./_outlookRecurringTaskEvents.js', () => ({ syncRecurringTaskOutlook: m.pickupOutlook }));
vi.mock('./_ticktickPeriodPrediction.js', () => ({ syncPeriodPredictionTask: m.period }));
vi.mock('./_ticktickRainReminder.js', async original => ({ ...await original<typeof import('./_ticktickRainReminder')>(), planRainReminder: m.rain }));
vi.mock('./_dailyWeather.js', () => ({ readDailyWeather: m.weather }));
vi.mock('./_rainReminderNotes.js', async original => ({ ...await original<typeof import('./_rainReminderNotes')>(), readHourlyRain: m.hourlyRain }));
vi.mock('./_ticktickTrips.js', async original => ({ ...await original<typeof import('./_ticktickTrips')>(),
  decryptTickTickToken: () => 'test-token', readAllTickTickTasks: async (api: any, statuses: number[]) => api.filterTasks
    ? api.filterTasks([], statuses) : structuredClone(m.tasks.filter(t => statuses.includes(t.status ?? 0))),
  readConnectedTickTickTemplate: async () => ({ rootTask: { id: 'template' }, tasks: [] }),
  reconcileTickTickTrips: m.trip, reconcileTickTickWishPreparations: m.wish,
  TickTickOpenApiClient: class { getTask = m.get; updateTask = m.write; createTask = m.create; listCompletedTasks = m.historyRead; filterTasks = m.abandonedRead;
    getProjectData = async (projectId: string) => ({ tasks: projectId === 'inbox'
      ? [{ id: 'inbox-sample', projectId: 'inbox-real' }] : m.tasks.filter(task => task.projectId === projectId) });
    listTags = m.tagsRead.getMockImplementation() ? m.tagsRead : undefined; },
}));
const day = '2026-11-03';
const task = (id: string, extra: Partial<TickTickTask> = {}): TickTickTask => ({ id, projectId: 'life', title: id, status: 0,
  isAllDay: true, dueDate: `${day}T00:00:00+0800`, content: '(15m)', ...extra });
const hash = createHash('sha256').update('test-token').digest('hex');
const config = (first: SchedulingRuleId[], predecessors = {}) => { const value = defaultRuleConfig();
  m.data.set('ticktick:rules:v1', readRuleConfig({ ...value, version: 7, order: [...first, ...value.order.filter(id => !first.includes(id))], predecessors })); };
const status = (result: any, id: SchedulingRuleId) => result.rules.results.find((r: any) => r.id === id);

describe('日历故障隔离与恢复', () => {
  it.each(['full', 'hourly', 'visibility'] as const)('%s 固定今日即使排在前面也遵守最短间隔', async scope => {
    config(['always-today', 'minimum-interval', 'scene-eligibility']);
    const original = task('dentist', { title: '洗牙', priority: 5, tags: ['at-least', 'always-today'],
      repeatFlag: 'RRULE:FREQ=WEEKLY;INTERVAL=25', repeatFrom: '1' });
    m.tasks = [original];
    m.history = [{ ...original, id: 'completed', status: 2, completedTime: '2026-11-02T09:00:00+0800' }];
    const options = { scope, visibilityKind: 'all' as const };
    const report = await runRuleReplan(options);
    expect(status(report, 'always-today').status).toBe('success');
    expect(m.tasks[0].dueDate).toBe('2027-04-26T00:00:00+0800');
    await runRuleReplan(options);
    expect(m.write).toHaveBeenCalledOnce();
  });
  it('工休未确认时保留班任务日期与显隐，不能在清理旧隐藏时释放', async () => {
    m.realLocations = true;
    m.data.set('app-config', { config: { schoolCity: BEIJING } });
    m.data.set('calendar-tags', {});
    m.tasks = [task('hidden', { tags: ['always-today', '班', 'hidden'] }), task('visible', { tags: ['班'],
      isAllDay: false, startDate: `${day}T10:00:00+0800`, dueDate: `${day}T10:00:00+0800` })];
    m.data.set(`ticktick:visibility-owned:v1:${hash}`, { hidden: 'visibility-location' });
    const originals = structuredClone(m.tasks);
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks).toEqual(originals); expect(m.write).not.toHaveBeenCalled();
  });
  it.each(['休', '班'] as const)('居和%s只在相应居日显示，寄日独立适用', async attendance => {
    const work = '2026-11-13', rest = '2026-11-14', home = '2026-11-15';
    const hiddenDay = attendance === '休' ? work : rest;
    const visibleDays = attendance === '休' ? [rest, home] : [home, '2026-11-16'];
    vi.setSystemTime(new Date(`${hiddenDay}T18:00:00+08:00`)); m.realLocations = true;
    m.tagsRead.mockResolvedValue([{ name: '日子' }, ...['居', '寄', '休', '班', '广州']
      .map(name => ({ name, parent: '日子' }))]);
    m.data.set('app-config', { config: { schoolCity: BEIJING, homeCity: BEIJING, internshipPeriods: [
      { id: 'work', profileId: 'p', profileName: '公司', revision: 1, startDate: work, endDate: '2026-11-17',
        city: GUANGZHOU, schoolCity: BEIJING, rules: { ...DEFAULT_INTERNSHIP_RULES, salary: 100 } },
    ] } });
    m.data.set('calendar-tags', { tagMap: { [home]: 'home' } });
    const original = task('reliability', { title: '看个可靠性论文', priority: 3,
      tags: ['always-today', 'at-least', '当天', '居', '寄', attendance],
      dueDate: `${hiddenDay}T00:00:00+0800`, repeatFlag: 'RRULE:FREQ=WEEKLY;INTERVAL=2' });
    m.tasks = [structuredClone(original)];
    await runRuleReplan({ scope: 'hourly' });
    const next = attendance === '休' ? rest : home;
    expect(m.tasks[0]).toMatchObject({ dueDate: `${next}T00:00:00+0800`, tags: [...original.tags!, 'hidden'] });
    for (const date of visibleDays) {
      vi.setSystemTime(new Date(`${date}T18:00:00+08:00`));
      await runRuleReplan({ scope: 'visibility' });
      expect(m.tasks[0].tags).toEqual(original.tags);
    }
    // 本用例共 3 次 runRuleReplan（hourly＋visibility×2），工作量为邻近单次排期用例的数倍：
    // 单跑实测 ~1.4s，全套 193 文件并行负载下可能越过默认 5s 上限——给足超时余量
    // （断言不变），避免负载敏感型抖动超时。
  }, 15_000);
  it.each((['full', 'hourly', 'visibility'] as const).flatMap(scope => ['班', '休'].map(sceneTag => ({ scope, sceneTag }))))(
    '$scope 沿用日子目录和 boncal $sceneTag 场景，固定今日不能覆盖工休', async ({ scope, sceneTag }) => {
    const rest = sceneTag === '班' ? '2026-11-14' : '2026-11-13', next = sceneTag === '班' ? '2026-11-16' : '2026-11-14';
    vi.setSystemTime(new Date(`${rest}T18:00:00+08:00`)); m.realLocations = true;
    m.tagsRead.mockResolvedValue([{ name: '日子' }, ...['旅', '居', '寄', '广州', '常州', '北京', '休', '班']
      .map(name => ({ name, parent: '日子' }))]);
    m.data.set('app-config', { config: { schoolCity: BEIJING, internshipPeriods: [{ id: 'work', profileId: 'p', profileName: '公司', revision: 1,
      startDate: rest, endDate: '2026-11-17', city: GUANGZHOU, schoolCity: BEIJING, rules: { ...DEFAULT_INTERNSHIP_RULES, salary: 100 } }] } });
    m.data.set('calendar-tags', { dayOverrides: { [next]: { attendance: sceneTag === '班' ? 'work' : 'rest' } } });
    config(['visibility-timed', 'always-today', 'visibility-location']);
    m.tasks = [task('work', { title: '场景待办', tags: ['always-today', '当天', sceneTag, 'routine'], priority: 5,
      isAllDay: false, startDate: `${rest}T10:00:00+0800`, dueDate: `${rest}T10:00:00+0800`,
      reminders: ['TRIGGER:-PT0S'], repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1' })];
    const original = structuredClone(m.tasks[0]);
    const result = await runRuleReplan({ scope });
    expect(status(result, 'visibility-location')).toMatchObject({ status: 'success', deferred: 0 });
    const target = scope === 'visibility' ? rest : next;
    expect(m.tasks[0]).toEqual({ ...original, tags: [...original.tags!, 'hidden'], startDate: `${target}T10:00:00+0800`, dueDate: `${target}T10:00:00+0800` });
    if (scope === 'visibility') await runRuleReplan({ scope: 'hourly' });
    vi.setSystemTime(new Date(`${next}T08:59:59+08:00`));
    await runRuleReplan({ scope }); expect(m.tasks[0].tags).toContain('hidden');
    vi.setSystemTime(new Date(`${next}T09:00:00+08:00`));
    await runRuleReplan({ scope }); expect(m.tasks[0].tags).toEqual(original.tags);
  });
  const fail = () => {
    m.data.set('outlook:calendar-connection:v1', { id: 'outlook', encrypted: 'fixture' });
    m.fullOutlook.mockRejectedValue(new Error('private provider failure'));
    m.snapshot.mockRejectedValue(new Error('private provider failure'));
  };
  it.each(['full', 'hourly', 'visibility'] as const)('%s 未来行程地理查询失败时，当天真实 boncal 地点仍允许定时任务显示', async scope => {
    m.realLocations = true;
    m.data.set('app-config', { config: { schoolCity: GUANGZHOU } });
    m.data.set('calendar-tags', { tagMap: { [day]: 'school', '2027-03-01': 'travel' }, outlookTravelTitles: { '2027-03-01': '大阪' } });
    m.tasks = [task('timed', { tags: ['广州', '居', 'hidden', 'routine'], priority: 5, isAllDay: false,
      startDate: `${day}T13:00:00+0800`, dueDate: `${day}T13:00:00+0800` })];
    const original = structuredClone(m.tasks[0]);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('geocoding unavailable'));
    try {
      const result = await runRuleReplan({ scope });
      expect(status(result, 'visibility-timed')).toMatchObject({ status: 'success', deferred: 0 });
      expect(m.tasks[0]).toEqual({ ...original, tags: ['广州', '居', 'routine'] });
    } finally { fetcher.mockRestore(); }
  });
  it.each(['full', 'hourly', 'visibility'] as const)('%s 当天地理查询确实失败时只保留有地点条件的显隐', async scope => {
    m.realLocations = true;
    m.data.set('calendar-tags', { tagMap: { [day]: 'travel' }, outlookTravelTitles: { [day]: '大阪' } });
    const timed = (id: string, tags: string[]) => task(id, { tags: [...tags, 'hidden', 'routine'], priority: 5,
      isAllDay: false, startDate: `${day}T13:00:00+0800`, dueDate: `${day}T13:00:00+0800` });
    m.tasks = [timed('located', ['广州']), timed('plain', [])];
    const originals = structuredClone(m.tasks);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('geocoding unavailable'));
    try {
      const result = await runRuleReplan({ scope });
      expect(status(result, 'visibility-timed')).toMatchObject({ status: 'success', deferred: 1 });
      expect(m.tasks[0]).toEqual(originals[0]);
      expect(m.tasks[1]).toEqual({ ...originals[1], tags: ['routine'] });
    } finally { fetcher.mockRestore(); }
  });
  it.each(['full', 'hourly', 'visibility'] as const)('%s 双订阅不可用时真实 boncal 地点仍预览一小时，同时隐藏不适用地点与更晚的任务', async scope => {
    fail(); m.realLocations = true;
    vi.setSystemTime(new Date(`${day}T09:01:00+08:00`));
    m.data.set('app-config', { config: { schoolCity: GUANGZHOU, homeCity: BEIJING } });
    m.data.set('outlook:calendar-read-status:v1', { connectionId: 'outlook', error: 'both sources unavailable', syncedAt: '2026-11-01T00:00:00Z' });
    const timed = (id: string, tags: string[], hour: string) => task(id, { tags: [...tags, 'hidden', 'routine'], priority: 5,
      isAllDay: false, startDate: `${day}T${hour}:00:00+0800`, dueDate: `${day}T${hour}:00:00+0800`,
      reminders: ['TRIGGER:PT0S'], repeatFlag: 'RRULE:FREQ=DAILY' });
    m.tasks = [timed('due', ['广州', '居'], '08'), timed('future', ['广州', '居'], '10'), timed('elsewhere', ['北京', '寄'], '10'), timed('later', ['广州', '居'], '11')];
    const originals = structuredClone(m.tasks);
    const result = await runRuleReplan({ scope });
    expect(status(result, 'visibility-timed')).toMatchObject({ status: 'success', deferred: 0 });
    expect(m.tasks[0]).toEqual({ ...originals[0], tags: ['广州', '居', 'routine'] });
    expect(m.tasks[1]).toEqual({ ...originals[1], tags: ['广州', '居', 'routine'] });
    expect(m.tasks[2].tags).toContain('hidden');
    expect(m.tasks[3]).toEqual(originals[3]);
    if (scope === 'visibility') {
      expect(m.fullOutlook).not.toHaveBeenCalled(); expect(m.snapshot).not.toHaveBeenCalled();
    } else expect(status(result, 'daily-plan').status).toBe('skipped');
  });
  it.each(['full', 'hourly'] as const)('%s 订阅故障仍按 boncal 维护地点任务，保留依赖新占用的旧计划；恢复不重复写', async scope => {
    fail();
    const original = task('located', { tags: ['always-today', '居', 'hidden', 'routine'], priority: 5,
      dueDate: '2026-11-04T00:00:00+0800', repeatFlag: 'RRULE:FREQ=DAILY' });
    m.tasks = [task('plain', { tags: ['always-today', 'routine'], priority: 5, dueDate: '2026-11-04T00:00:00+0800' }),
      task('reading', { title: '阅读', tags: ['hidden', 'routine'] }), structuredClone(original)];
    const old = { connectionId: hash, history: [], deadlines: {}, summary: { date: '2026-11-02', todayCount: 1 },
      briefing: { date: '2026-11-02', selected: [], rules: { generatedAt: '2026-11-02T01:00:00Z' } } };
    m.data.set(DAILY_PLAN_KEY, old);
    const result = await runRuleReplan({ scope });
    expect(result).toMatchObject({ partial: true, rulesComplete: false });
    expect(status(result, 'always-today')).toMatchObject({ status: 'success', deferred: 0, updated: 2 });
    expect(status(result, 'daily-plan')).toMatchObject({ status: 'skipped', reason: '日程订阅不可用，保留原安排' });
    expect(m.tasks[0].dueDate).toContain(day); expect(m.tasks[1].tags).toEqual(['routine']);
    expect(m.tasks[2].dueDate).toContain(day); expect(m.tasks[2].repeatFlag).toBe(original.repeatFlag);
    expect(m.data.get(DAILY_PLAN_KEY).briefing).toEqual(old.briefing);
    expect(m.hairOutlook).not.toHaveBeenCalled();
    const writes = m.write.mock.calls.length;
    await runRuleReplan({ scope }); expect(m.write).toHaveBeenCalledTimes(writes); expect(m.create).not.toHaveBeenCalled();
    m.fullOutlook.mockResolvedValue({ connected: false });
    m.snapshot.mockResolvedValue({ startDate: day, endDate: '2026-12-03', tags: {}, availability: { startDate: day, endDate: '2026-12-03', events: [] } });
    const recovered = await runRuleReplan({ scope });
    expect(status(recovered, 'always-today').deferred).toBe(0);
    expect(m.tasks[2].dueDate).toContain(day);
    const recoveredWrites = m.write.mock.calls.length;
    await runRuleReplan({ scope }); expect(m.write).toHaveBeenCalledTimes(recoveredWrites); expect(m.create).not.toHaveBeenCalled();
  });
  it('日历故障跳过排期时，刷新后的完成历史仍落库；旧简报与保存序号不变', async () => {
    fail();
    m.tasks = [task('plain', { tags: ['always-today', 'routine'], dueDate: '2026-11-04T00:00:00+0800' })];
    // 新增完成记录：今天 09:00，落在旧 historyThrough（11-02）窗口之后，待刷新进 history。
    m.history = [{ ...m.tasks[0], id: 'done-today', title: 'done-today', status: 2, completedTime: `${day}T09:00:00+08:00` }];
    const old = { connectionId: hash, history: [], deadlines: {}, historyThrough: '2026-11-02T00:00:00.000Z',
      summary: { date: '2026-11-02', todayCount: 1 },
      briefing: { date: '2026-11-02', selected: [], saveSeq: 5, rules: { generatedAt: '2026-11-02T01:00:00Z' } } };
    m.data.set(DAILY_PLAN_KEY, old);
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'daily-plan').status).toBe('skipped');
    const saved = m.data.get(DAILY_PLAN_KEY);
    // 历史刷新成功：新增完成记录随 history 落库、historyThrough 推进（BonFit 同步读它判定刷新窗口）。
    expect(saved.history.map((record: { id: string }) => record.id)).toContain('done-today');
    expect(Date.parse(saved.historyThrough)).toBeGreaterThan(Date.parse(old.historyThrough));
    // 旧简报与保存序号不变，PLAN_SAVE_SEQ 不递增。
    expect(saved.briefing).toEqual(old.briefing);
    expect(saved.summary).toEqual(old.summary);
    expect(m.data.get(PLAN_SAVE_SEQ_KEY)).toBeUndefined();
  });
  it('部分完成不能满足用户绑定的前序；独立心愿仍提交，重跑复用已确认实例', async () => {
    fail(); m.locationFailure = true; config([], { 'moving-date': ['always-today'] });
    m.tasks = [task('held', { tags: ['always-today', '居'] })];
    m.wish.mockImplementation(async ({ api, state, saveState }) => {
      if (state.wishInstances?.one) return;
      const created = await api.createTask({ projectId: 'life', title: '心愿准备', tags: ['routine'] });
      state.wishInstances = { one: { rootTaskId: created.id, taskIdsByTemplateId: {} } };
      await saveState(state);
    });
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'moving-date').status).toBe('skipped');
    expect(status(result, 'wishes')).toMatchObject({ status: 'success', updated: 1 });
    await runRuleReplan({ scope: 'full' }); expect(m.create).toHaveBeenCalledOnce();
  });
  it('故障时仍尊重当天完成和放弃；历史失败不能强行固定今日', async () => {
    fail();
    m.tasks = ['completed', 'abandoned', 'plain'].map(id => task(id, { title: id, tags: ['always-today', 'routine'],
      dueDate: '2026-11-04T00:00:00+0800', repeatFlag: 'RRULE:FREQ=DAILY' }));
    m.history = [{ ...m.tasks[0], status: 2, completedTime: `${day}T09:00:00+08:00` }];
    m.abandoned = [{ ...m.tasks[1], status: -1, completedTime: `${day}T09:00:00+08:00` }];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks.slice(0, 2).every(task => task.dueDate?.startsWith('2026-11-04'))).toBe(true);
    expect(m.tasks[2].dueDate).toContain(day);
    m.tasks[2].dueDate = '2026-11-04T00:00:00+0800'; m.write.mockClear(); m.historyRead.mockRejectedValue(new Error('history failure'));
    await runRuleReplan({ scope: 'full' }); expect(m.write).not.toHaveBeenCalled();
  });
  it('日历保存失败只撤销依赖日历的字段，独立日期和阅读仍写入', async () => {
    m.fullOutlook.mockResolvedValue({ connected: true, snapshot: { startDate: day, endDate: '2026-12-03', tags: {} },
      connection: { id: 'outlook' }, policy: 'manual', requestedAt: Date.now() });
    m.saveOutlook.mockRejectedValue(new Error('version changed'));
    m.tasks = [task('plain', { tags: ['always-today', 'routine'], dueDate: '2026-11-04T00:00:00+0800' }),
      task('located', { tags: ['always-today', '居', 'routine'], dueDate: '2026-11-04T00:00:00+0800' }),
      task('reading', { title: '阅读', tags: ['hidden', 'routine'] })];
    const result = await runRuleReplan({ scope: 'full' });
    expect(result.partial).toBe(true); expect(status(result, 'always-today').deferred).toBe(1);
    expect(m.data.get('outlook:calendar-read-status:v1')).toMatchObject({ connectionId: 'outlook', error: '日历保存未确认，保留原安排' });
    expect(m.tasks[0].dueDate).toContain(day); expect(m.tasks[1].dueDate).toContain('2026-11-04');
    expect(m.tasks[2].tags).toEqual(['routine']);
  });
  it.each(['expired', 'failed', 'different-connection', 'future', 'yesterday'])('订阅状态 %s 不阻断已保存 boncal 的地点显隐与阅读', async kind => {
    if (kind === 'yesterday') vi.setSystemTime(new Date(`${day}T00:05:00+08:00`));
    m.data.set('outlook:calendar-connection:v1', { id: 'outlook', encrypted: 'fixture' });
    m.data.set('outlook:calendar-read-status:v1', { connectionId: kind === 'different-connection' ? 'old' : 'outlook',
      syncedAt: new Date(Date.now() + (kind === 'future' ? 60_000 : kind === 'expired' ? -7 * 60 * 60_000 : kind === 'yesterday' ? -10 * 60_000 : -60_000)).toISOString(),
      ...(kind === 'failed' ? { error: 'unavailable' } : {}) });
    m.tasks = [task('located', { title: '阅读', tags: ['居', 'hidden', 'routine'] }), task('reading', { title: '阅读', tags: ['hidden', 'routine'] })];
    const result = await runRuleReplan({ scope: 'visibility' });
    expect(result.rulesComplete).toBe(true); expect(m.tasks[0].tags).toEqual(['居', 'routine']); expect(m.tasks[1].tags).toEqual(['routine']);
    expect(m.fullOutlook).not.toHaveBeenCalled(); expect(m.snapshot).not.toHaveBeenCalled();
  });
});

it.each(['full', 'hourly', 'visibility'] as const)('%s 删除阅读显隐后不再改变对应标签，独立规则照常完成', async scope => {
  const saved = removeSchedulingRule(readRuleConfig(defaultRuleConfig()), 'visibility-reading');
  m.data.set('ticktick:rules:v1', saved);
  m.tasks = [task('reading', { title: '阅读', tags: ['routine', 'hidden'] })];
  const result = await runRuleReplan({ scope });
  expect(status(result, 'visibility-reading')).toMatchObject({ status: 'skipped', reason: '已删除，不执行' });
  expect(m.tasks[0].tags).toEqual(['routine', 'hidden']);
  expect(result.rulesComplete).toBe(true);
});

it('删除 Outlook 写入及日历规则不会调用该写入，也不阻断其他规则', async () => {
  let saved = removeSchedulingRule(readRuleConfig(defaultRuleConfig()), 'outlook-hair');
  saved = removeSchedulingRule(saved, 'calendar-travel');
  m.data.set('ticktick:rules:v1', saved);
  const result = await runRuleReplan({ scope: 'full' });
  expect(m.hairOutlook).not.toHaveBeenCalled(); expect(m.chargingOutlook).toHaveBeenCalledOnce();
  expect(status(result, 'calendar-travel').status).toBe('skipped');
  expect(status(result, 'daily-plan').status).toBe('success'); expect(result.rulesComplete).toBe(true);
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(`${day}T21:45:00+08:00`)); vi.resetAllMocks();
  m.data.clear(); m.tasks = []; m.history = []; m.abandoned = []; m.city = '北京'; m.locationFailure = false; m.realLocations = false;
  m.acquire.mockResolvedValue('lock'); m.release.mockResolvedValue(undefined);
  m.data.set('ticktick:connection:v1', { encryptedToken: {}, projectId: 'life', templateRootId: 'template', timeZone: 'Asia/Shanghai' });
  m.data.set('outlook:laundry-write:v1', { calendarId: 'test-calendar' });
  m.data.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 240 });
  m.data.set('calendar-tags', { tagMap: { [day]: 'school', '2026-11-04': 'school', '2026-11-05': 'home' } });
  m.get.mockImplementation(async (_project, id) => structuredClone(m.tasks.find(t => t.id === id)));
  m.write.mockImplementation(async (id, payload) => { const current = m.tasks.find(t => t.id === id)!; Object.assign(current, payload); return structuredClone(current); });
  m.create.mockImplementation(async payload => { const saved = { ...payload, id: `created-${m.tasks.length}`, status: 0 }; m.tasks.push(saved); return structuredClone(saved); });
  m.abandonedRead.mockImplementation(async (projects, statuses) => structuredClone(statuses.includes(-1)
    ? m.abandoned.filter(t => projects.includes(t.projectId)) : m.tasks.filter(t => statuses.includes(t.status ?? 0))));
  m.historyRead.mockImplementation(async () => structuredClone(m.history));
  m.snapshot.mockResolvedValue({ startDate: day, endDate: '2026-12-03', tags: {}, availability: { startDate: day, endDate: '2026-12-03', events: [] } });
  m.fullOutlook.mockResolvedValue({ connected: false });
  m.laundry.mockResolvedValue({ updated: 0, managedTaskIds: new Set(), decisions: [] });
  m.exercise.mockResolvedValue({ updated: 0, managedTaskIds: new Set(), minimumDates: new Map(), fixedDates: new Map() });
  m.publishTraining.mockResolvedValue({});
  m.hairOutlook.mockResolvedValue({ created: 0, updated: 0 }); m.chargingOutlook.mockResolvedValue({ created: 0, updated: 0 });
  m.pickupOutlook.mockResolvedValue({ created: 0, updated: 0 });
  m.trip.mockResolvedValue({}); m.wish.mockResolvedValue({}); m.period.mockResolvedValue({ created: 0, updated: 0 });
});
afterEach(() => vi.useRealTimers());

describe('每天首次 Orche 显示 BonLog 今日训练', () => {
  const key = `ticktick:training-visible-day:v1:${hash}`;
  const workout = (id: string, extra: Partial<TickTickTask> = {}) => task(id, { title: '燃脂操-运动💪🏻是生活的第一个锚点🪝',
    priority: 5, tags: ['hidden', 'bon-hidden', 'routine', '动', '当天'], repeatFlag: 'RRULE:FREQ=WEEKLY;BYDAY=SA', ...extra });
  const planned = (dates = new Map([['training', day]])) => m.exercise.mockResolvedValue({ updated: 0,
    managedTaskIds: new Set(dates.keys()), minimumDates: new Map(), fixedDates: dates });
  it('首次仅去掉当天已安排训练的隐藏标签，保留其他字段；同日不重清，次日重新处理', async () => {
    const original = workout('training');
    m.tasks = [structuredClone(original), workout('future', { dueDate: '2026-11-05T00:00:00+0800' }), task('other', { tags: ['hidden'], priority: 5 })];
    planned(new Map([['training', day], ['future', '2026-11-05']]));
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0]).toEqual({ ...original, tags: ['routine', '动', '当天'] });
    expect(m.tasks[1].tags).toContain('hidden'); expect(m.tasks[2].tags).toContain('hidden');
    expect(m.data.get(key)).toBe(day);
    m.tasks[0].tags!.push('hidden'); m.write.mockClear();
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].tags).toContain('hidden'); expect(m.write).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-11-04T09:00:00+08:00'));
    m.tasks[0].dueDate = '2026-11-04T00:00:00+0800'; planned(new Map([['training', '2026-11-04']]));
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].tags).not.toContain('hidden'); expect(m.data.get(key)).toBe('2026-11-04');
  });
  it('改到今天与取消隐藏合并写入，并覆盖当次具体时刻隐藏', async () => {
    m.tasks = [workout('training', { tags: ['hidden', '动'], isAllDay: false, startDate: '2026-11-04T22:00:00+0800', dueDate: '2026-11-04T22:00:00+0800' })];
    m.exercise.mockImplementation(async (api, options) => {
      if (options.rolling) await api.updateTask('training', { startDate: `${day}T22:00:00+0800`, dueDate: `${day}T22:00:00+0800` });
      return { updated: 0, managedTaskIds: new Set(['training']), minimumDates: new Map(), fixedDates: new Map([['training', day]]) };
    });
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].tags).toEqual(['动']); expect(m.write).toHaveBeenCalledOnce(); expect(m.data.get(key)).toBe(day);
  });
  it.each(['hourly', 'visibility', 'midnight'] as const)('%s 不消耗当天首次训练显示', async mode => {
    m.tasks = [workout('training')]; planned();
    if (mode === 'midnight') vi.setSystemTime(new Date(`${day}T00:10:00+08:00`));
    await runRuleReplan({ scope: mode === 'midnight' ? 'full' : mode });
    expect(m.tasks[0].tags).toContain('hidden'); expect(m.data.has(key)).toBe(false);
  });
  it('放弃副本缺少父任务时，训练规则不能拉回下一次有氧，快照保留当天跳过标记', async () => {
    const next = workout('cardio', { title: '有氧', parentId: 'sports', content: '运动💪🏻是生活的第一个锚点🪝',
      dueDate: '2026-11-05T00:00:00+0800', repeatFlag: 'RRULE:FREQ=WEEKLY;BYDAY=TU,TH' });
    m.tasks = [structuredClone(next)];
    m.abandoned = [{ ...next, id: 'copy', parentId: undefined, status: -1, repeatFlag: undefined, completedTime: day + 'T08:00:00+08:00' }];
    m.exercise.mockImplementation(async (api, options) => {
      if (options.rolling) await api.updateTask(next.id, { dueDate: day + 'T00:00:00+0800' });
      return { updated: 0, managedTaskIds: new Set([next.id]), minimumDates: new Map(), fixedDates: new Map([[next.id, day]]) };
    });
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks).toEqual([next]);
    expect(m.publishTraining.mock.calls.at(-1)?.[1].confirmed.skipped).toEqual({ date: day, ids: new Set([next.id]) });
  });
  it('当天完成和放弃的系列不取消隐藏', async () => {
    m.tasks = [workout('training'), workout('abandoned', { title: '全身力训-运动💪🏻是生活的第一个锚点🪝' })];
    m.history = [{ ...m.tasks[0], status: 2, completedTime: `${day}T08:00:00+08:00` }];
    m.abandoned = [{ ...m.tasks[1], status: -1, completedTime: `${day}T08:00:00+08:00` }];
    planned(new Map(m.tasks.map(t => [t.id, day])));
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks.every(t => t.tags?.includes('hidden'))).toBe(true);
  });
  it('收尾保存训练快照失败时，仍回报并保留已回读的独立规则', async () => {
    m.tasks = [workout('training'), task('fixed', { tags: ['always-today'], dueDate: '2026-11-02T00:00:00+0800' })];
    m.publishTraining.mockRejectedValueOnce(new Error('training snapshot unavailable'));
    const result = await runRuleReplan({ scope: 'full' });
    expect(result).toMatchObject({ partial: true, rulesComplete: false, reconcile: true });
    expect(status(result, 'exercise').status).toBe('failed');
    expect(status(result, 'always-today').status).toBe('success');
    expect(m.tasks[1].dueDate).toContain(day);
  });
  it('训练读取失败或标签写入未确认时不记录成功，修复后可继续首次处理', async () => {
    m.tasks = [workout('training')]; m.exercise.mockRejectedValue(new Error('training unavailable'));
    await runRuleReplan({ scope: 'full' }); expect(m.data.has(key)).toBe(false);
    planned(); m.write.mockResolvedValue(undefined);
    const failed = await runRuleReplan({ scope: 'full' });
    expect(status(failed, 'exercise').status).toBe('failed'); expect(m.data.has(key)).toBe(false);
    m.write.mockImplementation(async (id, payload) => { Object.assign(m.tasks.find(t => t.id === id)!, payload); return structuredClone(m.tasks.find(t => t.id === id)!); });
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].tags).not.toContain('hidden'); expect(m.data.get(key)).toBe(day);
  });
});

describe('统一显隐裁决', () => {
  it.each(['full', 'hourly', 'visibility'] as const)('%s 地点与具体时刻同时满足才显示，切换优先级不绕过任一条件', async scope => {
    vi.setSystemTime(new Date(`${day}T09:00:00+08:00`)); m.city = '广州';
    config(['visibility-location', 'visibility-timed']);
    const original = task('timed', { title: '广州出去玩儿', tags: ['广州', '当天', 'routine'], priority: 5,
      isAllDay: false, startDate: `${day}T21:00:00+0800`, dueDate: `${day}T22:00:00+0800`,
      repeatFlag: 'RRULE:FREQ=DAILY', reminders: ['TRIGGER:PT0S'] });
    m.tasks = [structuredClone(original)];
    await runRuleReplan({ scope });
    expect(m.tasks[0]).toEqual({ ...original, tags: [...original.tags!, 'hidden'] });
    expect(m.write).toHaveBeenCalledOnce();
    await runRuleReplan({ scope }); expect(m.write).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date(`${day}T20:00:00+08:00`));
    await runRuleReplan({ scope }); expect(m.tasks[0]).toEqual(original);
    config(['visibility-timed', 'visibility-location']); m.city = '北京';
    await runRuleReplan({ scope: 'visibility' }); expect(m.tasks[0].tags).toContain('hidden');
    m.city = '广州'; await runRuleReplan({ scope: 'visibility' }); expect(m.tasks[0]).toEqual(original);
  });
  it('晨间仅释放临时隐藏，不抢占尚未到时的隐藏；删除定时规则后按地点显示', async () => {
    vi.setSystemTime(new Date(`${day}T05:01:00+08:00`)); m.city = '广州';
    config(['visibility-sleep', 'visibility-location', 'visibility-timed']);
    m.tasks = [task('timed', { tags: ['广州', 'hidden', 'routine'], isAllDay: false, startDate: `${day}T22:00:00+0800` })];
    m.data.set('journal', { timed: { projectId: 'life', addedOn: day, phase: 'added' } });
    await runRuleReplan({ scope: 'visibility' });
    expect(m.tasks[0].tags).toEqual(['广州', 'hidden', 'routine']); expect(m.write).not.toHaveBeenCalled();
    m.data.set('ticktick:rules:v1', removeSchedulingRule(readRuleConfig(m.data.get('ticktick:rules:v1')), 'visibility-timed'));
    await runRuleReplan({ scope: 'visibility' }); expect(m.tasks[0].tags).toEqual(['广州', 'routine']);
  });
  it('最终改期后重新裁决显隐，不沿用改期前的显示归属', async () => {
    config(['visibility-location', 'visibility-timed', 'always-today']); m.city = '广州';
    m.data.set('app-config', { config: { schoolCity: GUANGZHOU, homeCity: GUANGZHOU } });
    vi.setSystemTime(new Date(`${day}T09:00:00+08:00`));
    m.tasks = [task('timed', { tags: ['广州', 'always-today', 'hidden', 'routine'], priority: 5,
      isAllDay: false, startDate: '2026-11-02T22:00:00+0800', dueDate: '2026-11-02T22:00:00+0800' })];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[0].startDate).toContain(`${day}T22:00:00`);
    expect(m.tasks[0].tags).toContain('hidden'); expect(m.write).toHaveBeenCalledOnce();
  });
  it('定时前序未完成时地点不得替它显示，读取失败也不改变标签', async () => {
    vi.setSystemTime(new Date(`${day}T09:00:00+08:00`)); m.city = '广州';
    config(['visibility-location', 'exercise', 'visibility-timed'], { 'visibility-timed': ['exercise'] });
    m.tasks = [task('timed', { tags: ['广州', 'hidden'], isAllDay: false, startDate: `${day}T22:00:00+0800` })];
    const result = await runRuleReplan({ scope: 'visibility' });
    expect(status(result, 'visibility-timed').status).toBe('skipped');
    expect(m.tasks[0].tags).toEqual(['广州', 'hidden']); expect(m.write).not.toHaveBeenCalled();
    m.locationFailure = true;
    await runRuleReplan({ scope: 'visibility' }); expect(m.write).not.toHaveBeenCalled();
  });
  it.each(['full', 'hourly', 'visibility'] as const)('%s 使用 hidden，兼容清理旧标签且未变化不重写', async scope => {
    config(['visibility-location', 'visibility-reading']);
    const original = task('r', { title: '阅读', tags: ['广州', 'routine', 'bon-hidden', 'hidden'],
      priority: 3, repeatFlag: 'RRULE:FREQ=DAILY', reminders: ['TRIGGER:PT0S'] });
    m.tasks = [structuredClone(original)];
    await runRuleReplan({ scope });
    expect(m.tasks[0]).toEqual({ ...original, tags: ['广州', 'routine', 'hidden'] });
    expect(m.write).toHaveBeenCalledOnce();
    await runRuleReplan({ scope });
    expect(m.write).toHaveBeenCalledOnce();
    m.city = '广州';
    await runRuleReplan({ scope });
    expect(m.tasks[0]).toEqual({ ...original, tags: ['广州', 'routine'] });
    expect(m.write).toHaveBeenCalledTimes(2);
  });
  it('地点读取失败时不迁移旧隐藏标签，保留原状态', async () => {
    m.locationFailure = true;
    const original = task('r', { title: '阅读', tags: ['广州', 'routine', 'bon-hidden'] });
    m.tasks = [structuredClone(original)];
    await runRuleReplan({ scope: 'visibility' });
    expect(m.tasks[0]).toEqual(original); expect(m.write).not.toHaveBeenCalled();
  });
  it.each(['full', 'hourly', 'visibility'] as const)('%s 入口读取同一配置，地点优先于阅读，其他字段不变', async scope => {
    config(['visibility-location', 'visibility-reading']);
    m.tasks = [task('r', { title: '阅读', tags: ['广州', 'routine', '活'], priority: 3, repeatFlag: 'RRULE:FREQ=DAILY', reminders: ['TRIGGER:PT0S'] })];
    const before = structuredClone(m.tasks[0]); const result = await runRuleReplan({ scope });
    expect(result.rules!.version).toBe(7); expect(m.tasks[0]).toEqual({ ...before, tags: [...before.tags!, 'hidden'] });
    expect(m.write).toHaveBeenCalledOnce();
  });
  it('拖动阅读到地点之前确实改变冲突结果', async () => {
    m.tasks = [task('r', { title: '阅读', tags: ['广州', 'routine', 'hidden'] })];
    config(['visibility-reading', 'visibility-location']); await runRuleReplan({ scope: 'visibility' });
    expect(m.tasks[0].tags).toEqual(['广州', 'routine']);
  });
  it('跨日切换城市，多地点满足任一，移除地点标签后解除系统持有的隐藏', async () => {
    m.tasks = [task('r', { tags: ['广州', '清迈', 'routine'] }), task('plain', { tags: ['routine'] })];
    await runRuleReplan({ scope: 'visibility' }); expect(m.tasks[0].tags).toContain('hidden');
    m.city = '广州'; vi.setSystemTime(new Date('2026-11-04T09:00:00+08:00'));
    await runRuleReplan({ scope: 'visibility' }); expect(m.tasks[0].tags).not.toContain('hidden');
    m.city = ''; await runRuleReplan({ scope: 'visibility' }); expect(m.tasks[0].tags).toContain('hidden');
    m.tasks[0].tags = ['routine', 'hidden']; await runRuleReplan({ scope: 'visibility' });
    expect(m.tasks[0].tags).toEqual(['routine']); expect(m.tasks[1].tags).toEqual(['routine']);
  });
  it('地点读取失败保留原显隐，并标记失败而非误判地点', async () => {
    m.locationFailure = true; m.tasks = [task('r', { title: '阅读', tags: ['广州', 'hidden'] })];
    const result = await runRuleReplan({ scope: 'visibility' }); expect(status(result, 'visibility-location')).toMatchObject({ status: 'success', deferred: 1 });
    expect(m.write).not.toHaveBeenCalled(); expect(m.tasks[0].tags).toContain('hidden');
  });
  it('无日期改动的显隐入口不会调用完整日历、生成任务或专项排期', async () => {
    m.tasks = [task('t', { isAllDay: false, dueDate: '2026-11-04T22:00:00+0800' })];
    await runRuleReplan({ scope: 'visibility', visibilityKind: 'timed' });
    expect(m.tasks[0].tags).toEqual(['hidden']); expect(m.fullOutlook).not.toHaveBeenCalled();
    for (const fn of [m.trip, m.wish, m.exercise, m.laundry, m.hairOutlook]) expect(fn).not.toHaveBeenCalled();
  });
  it('夜间入口只维护显隐和运动，不扩大到完整重排', async () => {
    await runRuleReplan({ scope: 'visibility', visibilityKind: 'night' }); expect(m.exercise).toHaveBeenCalledOnce();
    for (const fn of [m.fullOutlook, m.trip, m.wish, m.laundry, m.hairOutlook]) expect(fn).not.toHaveBeenCalled();
  });
});

describe('城市待办日期', () => {
  const arrival = '2027-02-12';
  beforeEach(() => {
    m.city = '广州';
    m.data.set('app-config', { config: { schoolCity: BEIJING, homeCity: GUANGZHOU } });
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', '2027-02-11': 'home', [arrival]: 'school', '2027-02-13': 'school' } });
  });
  it.each(['full', 'hourly'] as const)('%s 每轮读取地点目录，新增未知子标签不能当作普通任务排入今天', async scope => {
    m.tagsRead.mockResolvedValue([{ name: '日子' }, { name: '未来住所', parent: '日子' }, { name: '寄', parent: '日子' }]);
    m.tasks = [task('unknown', { tags: ['未来住所'] }), task('plain')];
    const result = await runRuleReplan({ scope });
    expect(m.tagsRead).toHaveBeenCalledOnce();
    expect(result.details?.selected.some(t => t.id === 'unknown')).toBe(false);
    expect(m.tasks.find(t => t.id === 'unknown')!.dueDate).toBe(`${day}T00:00:00+0800`);
  });
  it('地点目录读取失败时停止排程，不能忽略地点继续写任务', async () => {
    m.tagsRead.mockRejectedValue(new Error('PRIVATE provider response'));
    m.tasks = [task('city', { tags: ['北京', 'always-today'], dueDate: '2026-11-01T00:00:00+0800' })];
    await expect(runRuleReplan({ scope: 'full' })).rejects.toThrow('地点标签读取失败');
    expect(m.write).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled();
    expect(m.release).toHaveBeenCalledOnce();
  });
  const swimmingPrep = () => task('prep', { title: '下班准备游泳', priority: 5, tags: ['北京', '居', '洗头', 'routine', 'hidden'],
    isAllDay: false, startDate: `${day}T21:00:00+0800`, dueDate: `${day}T21:15:00+0800`,
    repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=2', repeatFrom: '0', reminders: ['TRIGGER:PT0S'] });
  const washing = () => task('wash', { title: '洗头', priority: 5, tags: ['hidden', '洗头'],
    dueDate: '2026-11-04T22:00:00+0800', repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=2' });
  it.each(['hourly', 'full'] as const)('%s 游泳标签约束最终地点提案，跳过经期周五和异地周一，反复执行不拉回', async scope => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', '2026-11-06': 'school', '2026-11-09': 'home', '2026-11-13': 'school' } });
    m.data.set('bonlife:settings:v1', { cycle: { lastPeriodStart: '2026-11-06', cycleLength: 28, periodLength: 2, automatic: false } });
    const prep = { ...swimmingPrep(), title: '下班！我是条鱼儿', tags: ['游泳', '北京', '居', '当天', 'hidden'],
      repeatFlag: 'RRULE:FREQ=WEEKLY;WKST=MO;INTERVAL=1;BYDAY=MO,FR' };
    m.tasks = [structuredClone(prep)];
    const run = await runRuleReplan({ scope });
    expect(status(run, 'swimming')).toMatchObject({ status: 'success', matched: 1 });
    expect(m.tasks[0]).toEqual({ ...prep, startDate: '2026-11-13T21:00:00+0800', dueDate: '2026-11-13T21:15:00+0800' });
    await runRuleReplan({ scope });
    expect(m.write).toHaveBeenCalledOnce();
  });
  it.each(['hourly', 'full'] as const)('%s 没有游泳字样的双标签准备项同时满足洗头日与经期限制', async scope => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', '2026-11-06': 'school', '2026-11-08': 'school' } });
    m.data.set('bonlife:settings:v1', { cycle: { lastPeriodStart: '2026-11-06', cycleLength: 28, periodLength: 2, automatic: false } });
    m.tasks = [{ ...swimmingPrep(), title: '带上泳镜', tags: [...swimmingPrep().tags!, '游泳'] }, washing()];
    await runRuleReplan({ scope });
    expect(m.tasks[0].startDate).toBe('2026-11-08T21:00:00+0800');
  });
  it('经期缓存失效时即使固定今日先执行也保留游泳准备原日期，不影响其他待办', async () => {
    m.data.set('bonlife:outlook-connection:v1', { id: 'new' });
    const dueDate = '2026-11-15T00:00:00+0800';
    m.tasks = [task('装备', { tags: ['always-today', '游泳'], dueDate }), task('其他', { tags: ['always-today'], dueDate })];
    const result = await runRuleReplan({ scope: 'hourly' });
    expect(status(result, 'swimming').status).toBe('failed');
    expect(m.tasks.map(t => t.dueDate)).toEqual([dueDate, `${day}T00:00:00+0800`]);
  });
  it.each(['full', 'hourly', 'visibility'] as const)('%s 游泳标签独立保护当天完成和放弃的系列', async scope => {
    m.data.set('bonlife:settings:v1', { cycle: { lastPeriodStart: day, cycleLength: 28, periodLength: 2, automatic: false } });
    const prep = (id: string) => task(id, { priority: 5, tags: ['游泳'], repeatFlag: 'RRULE:FREQ=DAILY' });
    m.tasks = [prep('完成'), prep('放弃'), prep('待办')];
    const completedTime = `${day}T09:00:00+0800`;
    m.history = [{ ...m.tasks[0], status: 2, completedTime }];
    m.abandoned = [{ ...m.tasks[1], status: -1, completedTime }];
    await runRuleReplan({ scope, ...(scope === 'visibility' ? { specialty: 'swimming' as const } : {}) });
    expect(m.tasks.map(t => t.dueDate?.slice(0, 10))).toEqual([day, day, '2026-11-05']);
  });
  it.each(['full', 'hourly'] as const)('%s 游泳准备同时符合北京、居、洗头周期，跨年且重复运行不拉回', async scope => {
    const original = swimmingPrep();
    const untagged = task('other-wash', { title: '洗头', priority: 5, tags: ['当天'], dueDate: `${day}T22:00:00+0800` });
    m.tasks = [structuredClone(original), washing(), untagged];
    const result = await runRuleReplan({ scope });
    expect(status(result, 'scene-date').status).toBe('success');
    expect(m.tasks[0]).toEqual({ ...original, startDate: `${arrival}T21:00:00+0800`, dueDate: `${arrival}T21:15:00+0800` });
    const writes = m.write.mock.calls.filter(([id]) => id === 'prep').length;
    await runRuleReplan({ scope });
    expect(m.write.mock.calls.filter(([id]) => id === 'prep')).toHaveLength(writes);
  });
  it.each([['hair-follow', 'scene-date'], ['scene-date', 'hair-follow'], ['swimming', 'scene-date']] as SchedulingRuleId[][])('交换 %s / %s 仍取共同日期', async (first, second) => {
    config([first, second]); m.tasks = [swimmingPrep(), washing()];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].startDate).toBe(`${arrival}T21:00:00+0800`);
  });
  it('首次地点日不是洗头日或处于经期时继续查找，不把游泳仅移到到达日', async () => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', '2026-11-05': 'school', '2026-11-06': 'school', '2026-11-08': 'school' } });
    m.data.set('bonlife:settings:v1', { cycle: { lastPeriodStart: '2026-11-06', cycleLength: 28, periodLength: 2, trainingDays: [], automatic: false } });
    m.tasks = [swimmingPrep(), washing()];
    const result = await runRuleReplan({ scope: 'hourly' });
    expect(status(result, 'scene-date').status).toBe('success');
    expect(m.tasks[0].startDate).toBe('2026-11-08T21:00:00+0800');
  });
  it.each(['no-common-date', 'location-read', 'missing-wash'] as const)('%s 无法确认共同日期时不写入洗头跟随的错误提案', async failure => {
    m.tasks = [swimmingPrep(), washing()];
    if (failure === 'no-common-date') m.data.set('calendar-tags', { tagMap: { [day]: 'home' } });
    if (failure === 'location-read') m.locationFailure = true;
    if (failure === 'missing-wash') m.tasks.pop();
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'scene-date').status).toBe(failure === 'location-read' ? 'skipped' : failure === 'no-common-date' ? 'success' : 'failed');
    if (failure === 'no-common-date') expect(status(result, 'scene-date').deferred).toBe(1);
    expect(m.tasks[0].startDate).toBe(`${day}T21:00:00+0800`);
    expect(m.write.mock.calls.filter(([id]) => id === 'prep')).toHaveLength(0);
  });
  it('当天放弃或完成的游泳准备不被地点校验拉回安排', async () => {
    m.tasks = [swimmingPrep(), washing()];
    m.abandoned = [{ ...m.tasks[0], status: -1, completedTime: `${day}T09:00:00+0800` }];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[0].startDate).toBe(`${day}T21:00:00+0800`);
    m.abandoned = []; m.history = [{ ...m.tasks[0], status: 2, completedTime: `${day}T09:00:00+0800` }];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[0].startDate).toBe(`${day}T21:00:00+0800`);
  });
  it.each(['full', 'hourly', 'visibility', 'midnight'] as const)('%s 固定今日先满足地点，排到二月且重复同步不拉回', async mode => {
    if (mode === 'midnight') vi.setSystemTime(new Date(`${day}T00:01:00+08:00`));
    m.data.set('calendar-tags', { tagMap: { [day]: 'school', [arrival]: 'school' }, dayOverrides: { [day]: { city: GUANGZHOU } } });
    const original = task('bedtime', { title: '下班洗洗睡觉!', priority: 5, tags: ['always-today', '北京', 'routine', 'hidden'],
      startDate: `${day}T21:50:00+0800`, dueDate: `${day}T22:20:00+0800`, isAllDay: false,
      repeatFlag: 'RRULE:FREQ=DAILY', repeatFrom: '1', reminders: ['TRIGGER:PT0S'] });
    m.tasks = [structuredClone(original)];
    const options = { scope: mode === 'midnight' ? 'hourly' as const : mode, visibilityKind: 'all' as const };
    const result = await runRuleReplan(options);
    expect(status(result, 'always-today').status).toBe('success');
    expect(m.tasks[0]).toEqual({ ...original, startDate: `${arrival}T21:50:00+0800`, dueDate: `${arrival}T22:20:00+0800` });
    expect(m.write).toHaveBeenCalledOnce();
    await runRuleReplan(options); expect(m.write).toHaveBeenCalledOnce();
  });
  it.each([['always-today', 'scene-date'], ['scene-date', 'always-today']] as SchedulingRuleId[][])('%s / %s 的排序都不能绕过地点', async (first, second) => {
    config([first, second]);
    m.tasks = [task('bedtime', { tags: ['always-today', '北京', '居', 'hidden'], repeatFlag: 'RRULE:FREQ=DAILY' })];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[0].dueDate).toBe(`${arrival}T00:00:00+0800`);
  });
  it('固定今日的城市来源失败时不改日期', async () => {
    m.locationFailure = true;
    m.tasks = [task('bedtime', { tags: ['always-today', '北京', '居', 'hidden'] })];
    const result = await runRuleReplan({ scope: 'hourly' });
    expect(status(result, 'always-today')).toMatchObject({ status: 'success', deferred: 1 });
    expect(m.write).not.toHaveBeenCalled();
  });
  it.each(['full', 'hourly', 'visibility'] as const)('%s 两种固定今日喷雾撞期时，较久未做的先排，后者跳过非北京日且不回弹', async scope => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', [arrival]: 'school', '2027-02-13': 'home', '2027-02-14': 'school' } });
    const tags = ['寄', 'hidden', '居', 'always-today', '当天', 'at-least', '北京'];
    m.tasks = ['香香喷雾', '除螨喷雾'].map((title, i) => task(String(i), { title, tags, priority: i ? 1 : 3,
      startDate: `${arrival}T00:00:00+0800`, dueDate: `${arrival}T00:00:00+0800`, repeatFlag: 'RRULE:FREQ=WEEKLY;WKST=MO;INTERVAL=1' }));
    m.history = m.tasks.map((t, i) => ({ ...t, status: 2, completedTime: `2026-10-0${2-i}T09:00:00+0800` }));
    for (const mode of [scope, 'visibility', 'hourly'] as const) {
      const result = await runRuleReplan({ scope: mode, visibilityKind: 'daily' });
      expect(status(result, 'sprays')).toMatchObject({ status: 'success', conflicts: [] });
      expect(m.tasks[0]).toMatchObject({ tags, dueDate: '2027-02-14T00:00:00+0800', repeatFlag: 'RRULE:FREQ=WEEKLY;WKST=MO;INTERVAL=1' });
      expect(m.tasks[1]).toMatchObject({ tags, dueDate: `${arrival}T00:00:00+0800` });
    }
    expect(m.write).toHaveBeenCalledOnce();
  });
  it.each(['full', 'hourly'] as const)('%s 喷雾地点与错日共同满足，不锁住逾期日，重复运行不漂移', async scope => {
    m.tasks = [task('fragrance', { title: '香香喷雾', tags: ['北京', 'hidden'],
      repeatFlag: 'RRULE:FREQ=WEEKLY', repeatFrom: '1', startDate: '2026-11-01T08:00:00+0800',
      dueDate: '2026-11-01T08:01:00+0800', isAllDay: false, reminders: ['TRIGGER:PT0S'] }),
      task('mite', { title: '除螨喷雾', tags: ['北京', 'hidden'], repeatFlag: 'RRULE:FREQ=WEEKLY' })];
    m.history = [{ ...m.tasks[0], status: 2, completedTime: '2026-10-01T08:00:00+0800' },
      { ...m.tasks[1], status: 2, completedTime: '2026-10-02T08:00:00+0800' }];
    const result = await runRuleReplan({ scope });
    expect(status(result, 'sprays')).toMatchObject({ status: 'success', conflicts: [] });
    expect(m.tasks[0]).toMatchObject({ startDate: `${arrival}T08:00:00+0800`, dueDate: `${arrival}T08:01:00+0800`,
      repeatFlag: 'RRULE:FREQ=WEEKLY', repeatFrom: '1', reminders: ['TRIGGER:PT0S'] });
    expect(m.tasks[1].dueDate).toBe('2027-02-13T00:00:00+0800');
    expect(m.tasks[0].tags).toEqual(['北京', 'hidden']);
    expect(m.write).toHaveBeenCalledTimes(2);
    await runRuleReplan({ scope }); expect(m.write).toHaveBeenCalledTimes(2);
  });
  it.each([['sprays', 'scene-date'], ['scene-date', 'sprays']] as SchedulingRuleId[][])('交换 %s / %s 顺序不改变兼容约束', async (first, second) => {
    config([first, second]);
    m.tasks = [task('fragrance', { title: '香香喷雾', tags: ['北京', '居', 'hidden'], repeatFlag: 'RRULE:FREQ=WEEKLY' })];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].dueDate).toBe(`${arrival}T00:00:00+0800`);
  });
  it('返京次日地点不符时继续找共同适用日，不能仅加一天', async () => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', [arrival]: 'school', '2027-02-13': 'home', '2027-02-14': 'school' } });
    m.tasks = [task('a', { title: '香香喷雾', tags: ['北京', '居', 'hidden'] }), task('b', { title: '除螨喷雾', tags: ['北京', '居', 'hidden'] })];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks.map(t => t.dueDate)).toEqual([`${arrival}T00:00:00+0800`, '2027-02-14T00:00:00+0800']);
  });
  it('当天放弃与未知重复不被错日覆盖，其他喷雾避开其日期', async () => {
    m.tasks = [task('a', { title: '香香喷雾', tags: ['北京', '居', 'hidden'], dueDate: `${arrival}T00:00:00+0800` }),
      task('b', { title: '除螨喷雾', tags: ['北京', '居', 'hidden'], repeatFlag: 'unsupported', dueDate: `${arrival}T00:00:00+0800` })];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks.map(t => t.dueDate)).toEqual(['2027-02-13T00:00:00+0800', `${arrival}T00:00:00+0800`]);
    m.tasks[1].repeatFlag = 'RRULE:FREQ=WEEKLY';
    m.abandoned = [{ ...m.tasks[1], status: -1, completedTime: `${day}T08:00:00+0800` }];
    m.write.mockClear(); await runRuleReplan({ scope: 'full' }); expect(m.write).not.toHaveBeenCalled();
  });
  it('喷雾错开后的未来时刻会重新隐藏', async () => {
    m.city = '北京';
    m.data.set('calendar-tags', { tagMap: { [day]: 'school', '2026-11-04': 'school' } });
    m.tasks = [task('a', { title: '香香喷雾', tags: ['居', 'routine'], isAllDay: false, startDate: `${day}T20:00:00+0800`, dueDate: `${day}T20:01:00+0800` }),
      task('b', { title: '除螨喷雾', tags: ['居', 'routine'], isAllDay: false, startDate: `${day}T20:00:00+0800`, dueDate: `${day}T20:01:00+0800` })];
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'sprays').status).toBe('success');
    expect(m.tasks[1]).toMatchObject({ startDate: '2026-11-04T20:00:00+0800', dueDate: '2026-11-04T20:01:00+0800', tags: ['居', 'routine', 'hidden'] });
  });
  it('实际完成占用当天；写后未确认时标记喷雾规则失败', async () => {
    m.city = '北京';
    m.data.set('calendar-tags', { tagMap: { [day]: 'school', '2026-11-04': 'school' } });
    m.tasks = [task('a', { title: '香香喷雾', tags: ['北京', '居', 'routine'], repeatFlag: 'RRULE:FREQ=WEEKLY' })];
    m.history = [task('done-mite', { title: '除螨喷雾', status: 2, completedTime: `${day}T08:00:00+0800` })];
    m.write.mockResolvedValue(undefined);
    const failed = await runRuleReplan({ scope: 'full' });
    expect(status(failed, 'sprays').status).toBe('failed');
    expect(m.tasks[0].dueDate).toBe(`${day}T00:00:00+0800`);
    m.write.mockImplementation(async (id, payload) => { Object.assign(m.tasks.find(t => t.id === id)!, payload); return structuredClone(m.tasks.find(t => t.id === id)!); });
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'sprays').status).toBe('success');
    expect(m.tasks[0].dueDate).toBe('2026-11-04T00:00:00+0800');
  });
  it('无共同可用日期或地点读取失败时不提交部分喷雾改期', async () => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', [arrival]: 'school' } });
    m.tasks = [task('a', { title: '香香喷雾', tags: ['北京', '居', 'hidden'] }), task('b', { title: '除螨喷雾', tags: ['北京', '居', 'hidden'] })];
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'sprays')).toMatchObject({ status: 'success', deferred: 2 });
    expect(result.reconcile).toBe(false);
    expect(m.write).not.toHaveBeenCalled();
    m.locationFailure = true;
    await runRuleReplan({ scope: 'full' }); expect(m.write).not.toHaveBeenCalled();
  });
  it('返京日期取消后只暂缓喷雾和游泳，保留原日期，补回北京日期后正常安排', async () => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', [arrival]: 'home', '2027-02-13': 'home', '2027-02-14': 'home' } });
    const tags = ['北京', '居', '寄', 'hidden', 'always-today', 'at-least'];
    m.tasks = [
      task('a', { title: '香香喷雾', tags, dueDate: `${arrival}T00:00:00+0800`, repeatFlag: 'RRULE:FREQ=WEEKLY' }),
      task('b', { title: '除螨喷雾', tags, dueDate: '2027-02-13T00:00:00+0800', repeatFlag: 'RRULE:FREQ=WEEKLY' }),
      { ...swimmingPrep(), tags: [...swimmingPrep().tags!, '游泳'] }, washing(),
    ];
    const original = structuredClone(m.tasks);
    const first = await runRuleReplan({ scope: 'full' });
    expect(status(first, 'sprays')).toMatchObject({ status: 'success', deferred: 2 });
    expect(status(first, 'scene-date')).toMatchObject({ status: 'success', deferred: 1 });
    expect(status(first, 'swimming')).toMatchObject({ status: 'success', deferred: 1 });
    expect(status(first, 'outlook-swimming')).toMatchObject({ status: 'skipped', reason: '前序等待适用日期，保留原安排' });
    expect(first).toMatchObject({ partial: true, rulesComplete: false, reconcile: false });
    expect(m.data.get('ticktick:daily-special-success:v1')).toEqual({ date: day, connectionId: hash });
    expect(m.tasks.slice(0, 3).map(t => t.dueDate)).toEqual(original.slice(0, 3).map(t => t.dueDate));
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', [arrival]: 'school', '2027-02-13': 'school', '2027-02-14': 'school' } });
    const next = await runRuleReplan({ scope: 'full' });
    expect(status(next, 'sprays')).toMatchObject({ status: 'success' });
    expect(status(next, 'sprays').deferred).toBeUndefined();
    expect(status(next, 'scene-date').deferred).toBeUndefined();
    expect(m.tasks[0].dueDate).not.toBe(m.tasks[1].dueDate);
    expect(m.tasks[2].dueDate).toContain('2027-02-');
  });
  it.each(['full', 'hourly'] as const)('%s 将已隐藏的过期北京待办跨年顺延并保持重复、提醒和时刻，重试幂等', async scope => {
    const original = task('beijing', { tags: ['hidden', '北京市', '玩'], dueDate: '2026-11-01T15:30:00+0800',
      startDate: '2026-11-01T14:30:00+0800', isAllDay: false, priority: 3,
      repeatFlag: 'RRULE:FREQ=WEEKLY', repeatFrom: 2, reminders: ['TRIGGER:PT0S'] });
    m.tasks = [structuredClone(original)];
    const result = await runRuleReplan({ scope });
    expect(status(result, 'scene-date').status).toBe('success');
    expect(m.tasks[0]).toEqual({ ...original, startDate: `${arrival}T14:30:00+0800`, dueDate: `${arrival}T15:30:00+0800` });
    expect(m.write).toHaveBeenCalledOnce();
    await runRuleReplan({ scope });
    expect(m.write).toHaveBeenCalledOnce();
  });
  it('城市与场景同时匹配，未匹配时继续查未来日期', async () => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'school', [arrival]: 'school' }, dayOverrides: { [day]: { city: GUANGZHOU } } });
    m.tasks = [task('both', { tags: ['居', '北京', 'hidden'], repeatFlag: 'RRULE:FREQ=WEEKLY' }),
      task('no-match', { tags: ['寄', '北京', 'hidden'] }), task('either', { tags: ['广州', '北京', 'routine'] })];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].dueDate).toBe(`${arrival}T00:00:00+0800`);
    expect(m.tasks[1].dueDate).toBe(`${day}T00:00:00+0800`);
    expect(m.tasks[2].dueDate).toBe(`${day}T00:00:00+0800`);
  });
  it.each(['full', 'hourly'] as const)('%s 旅行期间提前各种周期的旅行任务，单次任务保留原日期和无日期状态', async scope => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'travel', '2027-02-13': 'travel' } });
    const future = '2027-02-13T21:00:00+0800';
    const fields = { tags: ['旅', '当天', 'hidden'], priority: 5, isAllDay: false, timeZone: 'Asia/Shanghai',
      startDate: future, dueDate: future, reminders: ['TRIGGER:-PT0S'] };
    const flags = ['RRULE:FREQ=DAILY;INTERVAL=1', 'RRULE:FREQ=WEEKLY', 'RRULE:FREQ=MONTHLY', 'RRULE:FREQ=YEARLY'];
    m.tasks = [...flags.map((repeatFlag, i) => task('旅行提醒' + i, { ...fields, repeatFlag })),
      task('单次', fields), task('未定', { tags: ['旅'], dueDate: undefined })];
    await runRuleReplan({ scope });
    flags.forEach((repeatFlag, i) => expect(m.tasks[i]).toMatchObject({ repeatFlag,
      startDate: day + 'T21:00:00+0800', dueDate: day + 'T21:00:00+0800', reminders: fields.reminders }));
    expect(m.tasks[4].dueDate).toBe(future);
    expect(m.tasks[5].dueDate).toBeUndefined();
  });
  it('单次、已完成、当天放弃和未知重复规则保留，独立显隐不改日期', async () => {
    m.tasks = [task('future', { tags: ['北京', 'hidden'], dueDate: '2027-02-13T00:00:00+0800' }),
      task('done', { tags: ['北京'], status: 2, completedTime: `${day}T10:00:00+0800` }),
      task('abandoned', { repeatFlag: 'RRULE:FREQ=DAILY', tags: ['北京', 'hidden'] }),
      task('unknown', { tags: ['北京', 'hidden'], repeatFlag: 'unsupported' }),
      task('overdue', { repeatFlag: 'RRULE:FREQ=DAILY', tags: ['北京', 'hidden'] })];
    m.abandoned = [task('abandoned', { status: -1, completedTime: `${day}T10:00:00+0800` })];
    const dates = m.tasks.map(t => t.dueDate);
    await runRuleReplan({ scope: 'visibility' });
    expect(m.tasks.map(t => t.dueDate)).toEqual(dates);
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks.slice(0, 4).map(t => t.dueDate)).toEqual(dates.slice(0, 4));
    expect(m.tasks[4].dueDate).toBe(`${arrival}T00:00:00+0800`);
  });
  it('城市读取失败或没有明确的未来地点时保留原日期', async () => {
    m.tasks = [task('beijing', { repeatFlag: 'RRULE:FREQ=DAILY', tags: ['北京', 'hidden'] })];
    m.locationFailure = true;
    const result = await runRuleReplan({ scope: 'hourly' });
    expect(status(result, 'scene-date')).toMatchObject({ status: 'skipped', reason: 'boncal 地点未确认，保留原安排' });
    expect(m.write).not.toHaveBeenCalled();
    m.locationFailure = false;
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', [arrival]: 'travel' } });
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[0].dueDate).toBe(`${day}T00:00:00+0800`);
  });
});

describe('残留完成时间的固定今日任务', () => {
  it.each(['full', 'hourly', 'visibility'] as const)('%s 将明确未完成的子任务移到今天，写后确认且重复执行不重写', async scope => {
    m.data.set('calendar-tags', { tagMap: { [day]: 'intern' } });
    const info = vi.spyOn(console, 'info');
    const original = task('reopened', { title: 'transformer', parentId: 'parent', tags: ['always-today', '班'],
      dueDate: '2026-11-02T00:00:00+0800', completedTime: '2026-09-17T04:14:43.000+0000', content: '(1.5h)', priority: 3 });
    m.tasks = [structuredClone(original)];
    const result = await runRuleReplan({ scope, visibilityKind: 'all' });
    expect(status(result, 'always-today')).toMatchObject({ status: 'success', updated: 1 });
    expect(m.tasks[0]).toEqual({ ...original, dueDate: `${day}T00:00:00+0800` });
    expect(info).toHaveBeenCalledWith('[ticktick-reopened-date]', JSON.stringify({
      titleHash: createHash('sha256').update(original.title).digest('hex').slice(0, 16), date: day, scope, verified: true,
    }));
    expect(m.write).toHaveBeenCalledOnce();
    info.mockRestore();
    await runRuleReplan({ scope, visibilityKind: 'all' });
    expect(m.write).toHaveBeenCalledOnce();
  });
  it('同日放弃保护仍覆盖带旧完成时间的重复系列', async () => {
    const original = task('reopened', { tags: ['always-today'], repeatFlag: 'RRULE:FREQ=DAILY',
      completedTime: '2026-09-17T04:14:43Z', dueDate: '2026-11-04T00:00:00+0800' });
    m.tasks = [structuredClone(original)];
    m.abandoned = [{ ...original, id: 'old', status: -1, completedTime: `${day}T08:00:00+08:00` }];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0]).toEqual(original); expect(m.write).not.toHaveBeenCalled();
  });
});

describe('日期优先级与失败传播', () => {
  it.each([false, true])('洗衣与固定今日冲突使用真实拖动顺序（洗衣优先 %s），合并后只写一次', async laundryFirst => {
    m.tasks = [task('wash', { title: '洗衣服', tags: ['always-today'], dueDate: '2026-11-09T00:00:00+0800' })];
    config(laundryFirst ? ['laundry', 'always-today'] : ['always-today', 'laundry']);
    m.laundry.mockImplementation(async (api: any) => { await api.updateTask('wash', { dueDate: '2026-11-08T00:00:00+0800' }); return { managedTaskIds: new Set(['wash']) }; });
    const result = await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].dueDate).toBe(`${laundryFirst ? '2026-11-08' : day}T00:00:00+0800`); expect(m.write).toHaveBeenCalledOnce();
    const loser = status(result, laundryFirst ? 'always-today' : 'laundry'); expect(loser.conflicts[0].winner).toBe(laundryFirst ? 'laundry' : 'always-today');
  });
  it('前序计算失败跳过依赖链，独立阅读继续，低优先级不替代失败日期', async () => {
    config(['laundry', 'always-today'], { exercise: ['laundry'], 'daily-plan': ['exercise'] });
    m.tasks = [task('wash', { title: '洗衣服', tags: ['always-today'], dueDate: '2026-11-09T00:00:00+0800' }), task('r', { title: '阅读', tags: ['routine', 'hidden'] })];
    m.laundry.mockRejectedValue(new Error('private provider body'));
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'laundry').status).toBe('failed'); expect(status(result, 'daily-plan').status).toBe('skipped'); expect(status(result, 'exercise').status).toBe('skipped'); expect(status(result, 'exercise-rollover').status).toBe('success');
    expect(m.tasks[0].dueDate).toBe('2026-11-09T00:00:00+0800'); expect(m.tasks[1].tags).toEqual(['routine']); expect(JSON.stringify(result)).not.toContain('private provider');
  });
  it('小时入口不拿旧的范围外前序结果绕过绑定', async () => {
    config([], { 'daily-plan': ['laundry'] }); m.tasks = [task('large', { content: '(1h)' })];
    const result = await replanRemainingToday(); expect(status(result, 'daily-plan').status).toBe('skipped'); expect(m.write).not.toHaveBeenCalled();
  });
  it('前序写入失败后不执行依赖 Outlook 分支，独立分支继续', async () => {
    config([], { 'outlook-hair': ['always-today'] }); m.tasks = [task('hair', { title: '洗头', tags: ['always-today'], dueDate: '2026-11-08T00:00:00+0800' })];
    m.write.mockRejectedValue(new Error('network')); const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'always-today').status).toBe('failed'); expect(status(result, 'outlook-hair').status).toBe('skipped');
    expect(m.hairOutlook).not.toHaveBeenCalled(); expect(m.chargingOutlook).toHaveBeenCalledOnce();
  });
  it('Outlook 读取本轮已确认日期，读取完成历史后才安排月经提醒', async () => {
    m.tasks = [task('hair', { title: '洗头', tags: ['always-today'], dueDate: '2026-11-08T00:00:00+0800' })];
    m.history = [task('old', { title: '月经提醒', status: 2, completedTime: '2026-11-02T09:00:00+0800' })];
    await runRuleReplan({ scope: 'full' });
    expect(m.hairOutlook).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tasks: [expect.objectContaining({ dueDate: `${day}T00:00:00+0800` })] }));
    expect(m.period).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ completedTasks: expect.arrayContaining([expect.objectContaining({ id: 'old' })]) }));
  });
  it.each(['completed', 'edited'])('并发 %s 被写前校验拒绝，保留原任务及旧计划', async kind => {
    m.tasks = [task('large', { content: '(1h)' })]; m.get.mockResolvedValueOnce({ ...m.tasks[0], ...(kind === 'completed' ? { status: 2 } : { content: 'changed' }) });
    const result = await replanRemainingToday(); expect(status(result, 'daily-plan').status).toBe('failed'); expect(m.write).not.toHaveBeenCalled(); expect(result.dailyPlan).toBeUndefined();
  });
  it('历史失败保留旧计划和日期，独立显隐仍完成', async () => {
    const summary = { date: '2026-11-02', todayCount: 8 };
    m.data.set(DAILY_PLAN_KEY, { connectionId: hash, history: [], deadlines: {}, summary });
    m.tasks = [task('large', { content: '(1h)' }), task('r', { title: '阅读', tags: ['routine', 'hidden'] })];
    m.historyRead.mockRejectedValue(new Error('private history'));
    const result = await replanRemainingToday(); expect(result.dailyPlan).toEqual(summary); expect(status(result, 'daily-plan').status).toBe('failed');
    expect(m.tasks[0].dueDate).toContain(day); expect(m.tasks[1].tags).toEqual(['routine']); expect(m.data.get(DAILY_PLAN_KEY).summary).toEqual(summary);
  });
  it('只有 Outlook 连接时仍刷新订阅', async () => {
    m.data.delete('ticktick:connection:v1'); await runRuleReplan({ scope: 'full', allowDisconnected: true }); expect(m.fullOutlook).toHaveBeenCalledOnce();
  });
  it.each([false, true])('日历版本在待办写入前确认，过期快照不产生任务写入：%s', async stale => {
    m.tasks = [task('large', { content: '(1h)' })];
    m.fullOutlook.mockResolvedValue({ connected: true, connection: { id: 'calendar' }, policy: 'manual', requestedAt: Date.now(),
      snapshot: { startDate: day, endDate: '2026-12-03', tags: {} },
      availability: { startDate: day, endDate: '2026-12-03', events: [] } });
    m.saveOutlook.mockImplementation(async () => {
      expect(m.write).not.toHaveBeenCalled();
      if (stale) throw new Error('日历已更新，请重新同步');
    });
    if (stale) {
      const result = await runRuleReplan({ scope: 'full' });
      expect(status(result, 'calendar-travel')).toMatchObject({ status: 'failed', reason: '日历保存未确认，保留原安排' });
      expect(status(result, 'daily-plan').status).toBe('skipped'); expect(result.rulesComplete).toBe(false);
      expect(m.write).not.toHaveBeenCalled(); expect(m.tasks[0].dueDate).toContain(day);
    } else {
      const result = await runRuleReplan({ scope: 'full' });
      expect(status(result, 'daily-plan').status).toBe('success');
      expect(m.saveOutlook).toHaveBeenCalledOnce(); expect(m.tasks[0].dueDate).toContain('2026-11-04');
      expect(result.details!.date).toBe(day);
    }
  });
  it('独立待办生成失败不丢弃已确认的今日预算结果，仍报告该规则失败', async () => {
    m.data.set(DAILY_PLAN_KEY, { connectionId: hash, history: [], deadlines: {}, summary: { date: '2026-11-02', todayCount: 8 } });
    m.tasks = [task('a-selected'), task('b-deferred')];
    m.period.mockRejectedValue(new Error('unavailable'));
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'period-reminder').status).toBe('failed'); expect(result.rulesComplete).toBe(false);
    expect(status(result, 'daily-plan').status).toBe('success');
    expect(m.tasks[1].dueDate).toContain('2026-11-04');
    expect(m.data.get(DAILY_PLAN_KEY).summary).toMatchObject({ date: day, todayCount: 1, plannedMinutes: 15 });
    expect(result.details!.rules!.results.find(rule => rule.id === 'period-reminder')!.status).toBe('failed');
  });
});

describe('小时轮换保留原业务边界', () => {
  it.each(['full', 'hourly'] as const)('%s 固定周四的周会在周一地点适用时仍落到最近的周四', async scope => {
    vi.setSystemTime(new Date('2026-11-30T08:00:00+08:00'));
    m.data.set('app-config', { config: { schoolCity: GUANGZHOU } });
    m.data.set('calendar-tags', { tagMap: {
      '2026-11-26': 'travel', '2026-11-30': 'intern', '2026-12-03': 'intern', '2026-12-10': 'intern',
    } });
    const repeatFlag = 'RRULE:FREQ=WEEKLY;WKST=MO;INTERVAL=1;BYDAY=TH';
    m.tasks = [task('6af5700087a40f1721f7e525', { title: '周会 ', tags: ['广州', '班'], repeatFlag, isAllDay: false,
      timeZone: 'Asia/Shanghai', startDate: '2026-11-30T16:00:00+0800', dueDate: '2026-11-30T16:00:00+0800' })];
    const result = await runRuleReplan({ scope });
    expect(status(result, 'scene-date').status).toBe('success');
    expect(m.tasks[0].startDate).toBe('2026-12-03T16:00:00+0800');
    expect(m.tasks[0].dueDate).toBe('2026-12-03T16:00:00+0800');
    expect(m.tasks[0].repeatFlag).toBe(repeatFlag);
    const writes = m.write.mock.calls.length;
    await runRuleReplan({ scope });
    expect(m.tasks[0].dueDate).toBe('2026-12-03T16:00:00+0800');
    expect(m.write).toHaveBeenCalledTimes(writes);
  });
  it.each(['full', 'hourly'] as const)('%s 仅寄长周期逾期任务在寄场景仍排到今日', async scope => {
    m.tagsRead.mockResolvedValue([{ name: '日子' }, { name: '寄', parent: '日子' }]);
    m.data.set('calendar-tags', { tagMap: { [day]: 'home', '2026-11-04': 'home' } });
    m.tasks = [task('home-backlog', { tags: ['寄'], priority: 5, repeatFlag: 'RRULE:FREQ=WEEKLY', dueDate: '2026-11-02T00:00:00+0800' })];
    const result = await runRuleReplan({ scope });
    expect(status(result, 'scene-date').status).toBe('success');
    expect(m.tasks[0].dueDate).toBe(`${day}T00:00:00+0800`);
    expect(m.tasks[0].repeatFlag).toBe('RRULE:FREQ=WEEKLY');
  });
  it.each([{ tag: '居', directory: ['寄'] }, { tag: '寓', directory: ['居'] }])(
    '目录外 $tag 不被长周期场景保护抢占，仍可按预算延期', async ({ tag, directory }) => {
      m.tagsRead.mockResolvedValue([{ name: '日子' }, ...directory.map(name => ({ name, parent: '日子' }))]);
      m.tasks = [task('backlog', { tags: [tag], repeatFlag: 'RRULE:FREQ=WEEKLY', content: '(2h)', dueDate: '2026-11-02T00:00:00+0800' })];
      const result = await runRuleReplan({ scope: 'full' });
      expect(status(result, 'repeat-date').status).toBe('success');
      expect(m.tasks[0].dueDate).toBe('2026-11-04T00:00:00+0800');
    },
  );
  it.each([['daily-plan', 'scene-date'], ['scene-date', 'daily-plan']] as const)(
    '%s 在 %s 之前：场景合适但未排入预算的任务隐藏，重新入选时恢复', async (first, second) => {
      config([first, second]);
      vi.setSystemTime(new Date(day + 'T09:00:00+08:00'));
      m.data.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 40 });
      const future = '2026-11-04T00:00:00+0800';
      m.tasks = [task('书衣', { repeatFlag: 'RRULE:FREQ=DAILY', tags: ['居', '玩'], content: '(2h)', dueDate: '2026-11-02T00:00:00+0800' }),
        task('已手动隐藏', { tags: ['hidden'] }), task('未来普通项', { dueDate: future, content: '(2h)' })];
      const firstRun = await runRuleReplan({ scope: 'full' });
      expect(firstRun.details?.selected).toEqual([]);
      expect(m.tasks[0].dueDate?.slice(0, 10)).toBe(first === 'daily-plan' ? '2026-11-04' : day);
      expect(m.tasks[0].tags).toEqual(['居', '玩', 'hidden']);
      expect(m.tasks[2].tags).toBeUndefined();
      await runRuleReplan({ scope: 'visibility', visibilityKind: 'daily' });
      expect(m.tasks[0].tags).toContain('hidden');
      await runRuleReplan({ scope: 'hourly' });
      expect(m.tasks[0].tags).toContain('hidden');
      vi.setSystemTime(new Date(day + 'T09:30:00+08:00'));
      m.data.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 240 });
      const expanded = await runRuleReplan({ scope: 'hourly' });
      expect(expanded.details?.selected.some(item => item.id === '书衣')).toBe(true);
      expect(m.tasks[0].tags).toEqual(['居', '玩']);
      expect(m.tasks[1].tags).toEqual(['hidden']);
    });
  it('预算隐藏恢复时继续服从其他隐藏原因', async () => {
    m.data.set('app-config', { config: { schoolCity: BEIJING } });
    m.tasks = [task('书衣', { repeatFlag: 'RRULE:FREQ=DAILY', tags: ['居', '北京'], content: '(2h)' })];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[0].tags).toContain('hidden');
    m.city = '广州';
    m.data.set('app-config', { config: { schoolCity: GUANGZHOU } });
    vi.setSystemTime(new Date(day + 'T09:00:00+08:00'));
    const result = await runRuleReplan({ scope: 'hourly' });
    expect(result.details?.selected).toEqual([]);
    expect(m.tasks[0].tags).toEqual(['居', '北京', 'hidden']);
  });
  it('滴答已加标签但回包丢失时，下轮仍能恢复预算隐藏', async () => {
    m.tasks = [task('书衣', { repeatFlag: 'RRULE:FREQ=DAILY', tags: ['居'], content: '(2h)' })];
    m.write.mockImplementationOnce(async (_id, payload) => {
      Object.assign(m.tasks[0], payload);
      throw new Error('connection lost');
    });
    const failed = await runRuleReplan({ scope: 'hourly' });
    expect(status(failed, 'daily-plan').status).toBe('failed');
    expect(m.tasks[0].tags).toContain('hidden');
    vi.setSystemTime(new Date('2026-11-04T09:00:00+08:00'));
    const next = await runRuleReplan({ scope: 'hourly' });
    expect(next.details?.selected.map(item => item.id)).toContain('书衣');
    expect(m.tasks[0].tags).toEqual(['居']);
  });
  it.each(['full', 'hourly'] as const)('%s 不把缺少状态但带完成时间的记录交给普通轮换，其他未完成任务仍按剩余时间延期', async scope => {
    const completed = task('a-completed', { status: undefined, completedTime: '2026-11-02T10:00:00+0800', content: '(1h)' });
    m.tasks = [structuredClone(completed), task('b-selected'), task('c-deferred')];
    const result = await runRuleReplan({ scope });
    expect(status(result, 'daily-plan').status).toBe('success');
    expect(m.tasks[0]).toEqual(completed);
    expect(m.tasks[1].dueDate).toContain(day);
    expect(m.tasks[2].dueDate).toContain('2026-11-04');
    expect(result.dailyPlan).toMatchObject({ todayCount: 1, plannedMinutes: 15 });
    expect(m.write.mock.calls.map(([id]) => id)).toEqual(['c-deferred']);
  });
  it.each(['00:30', '01:01', '04:59', '05:00'])('%s 自动入口休息，连写锁也不获取', async time => {
    vi.setSystemTime(new Date(`${day}T${time}:00+0800`)); expect(await replanRemainingToday({ scheduled: true })).toEqual({ busy: false, skipped: 'rest-window' }); expect(m.acquire).not.toHaveBeenCalled();
  });
  it('最久未完成者先选，较新完成者延期，引用同轮规则版本', async () => {
    m.tasks = [task('older'), task('newer')]; m.history = [task('older', { status: 2, completedTime: '2026-10-01T12:00:00+0800' }), task('newer', { status: 2, completedTime: '2026-10-28T12:00:00+0800' })];
    const result = await replanRemainingToday(); expect(result.dailyPlan).toMatchObject({ todayCount: 1, plannedMinutes: 15 });
    expect(m.tasks[0].dueDate).toContain(day); expect(m.tasks[1].dueDate).toContain('2026-11-04'); expect(result.details!.rules!.version).toBe(0);
  });
  it('高优先级、未来未选中、routine、训练及洗衣均不被普通轮换改期', async () => {
    m.tasks = [task('important', { priority: 5, dueDate: '2026-11-05T00:00:00+0800' }), task('future', { content: '(1h)', dueDate: '2026-11-05T00:00:00+0800' }),
      task('routine', { tags: ['routine'] }), task('training', { title: '游泳' }), task('wash', { title: '洗衣服' })];
    const before = structuredClone(m.tasks); await replanRemainingToday(); expect(m.tasks).toEqual(before);
  });
  it('当日已完成的唯一重复系列保留下一次日期', async () => {
    m.tasks = [task('next', { title: '固定今日', tags: ['always-today'], repeatFlag: 'RRULE:FREQ=DAILY', dueDate: '2026-11-04T00:00:00+0800' })];
    m.history = [task('previous', { title: '固定今日', status: 2, completedTime: `${day}T09:00:00+0800` })];
    await replanRemainingToday(); expect(m.tasks[0].dueDate).toContain('2026-11-04'); expect(m.write).not.toHaveBeenCalled();
  });
  it('普通轮换保留其他标签、提醒、重复设置和原 checklist 日期', async () => {
    m.tasks = [task('large', { content: '(1h)', tags: ['活'], reminders: ['TRIGGER:PT0S'], repeatFlag: 'RRULE:FREQ=DAILY',
      items: [{ id: 'item', title: 'child', status: 0, startDate: `${day}T00:00:00+0800` }] })];
    const before = structuredClone(m.tasks[0]); await replanRemainingToday();
    expect(m.tasks[0]).toEqual({ ...before, tags: ['活', 'hidden'], dueDate: '2026-11-04T00:00:00+0800' });
  });
});

describe('远端新增专项接入同一裁决', () => {
  const eyeDrop = (hour: string, date = day) => task(hour, { title: '眼药水', priority: 3, isAllDay: false,
    startDate: `${date}T${hour}:00:00+0800`, dueDate: `${date}T${hour}:00:00+0800`, timeZone: 'Asia/Shanghai',
    createdTime: `2026-10-08T${hour}:00:00+0800`, repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1', repeatFrom: '1',
    tags: ['当天', '居', '寄', 'always-today', 'at-least'], reminders: ['TRIGGER:PT0S'] });

  const advancedEye = (hour: string) => {
    const t = eyeDrop(hour, '2026-11-04');
    const date = new Date(t.dueDate!).toISOString();
    return { ...t, dueDate: date, startDate: date, tags: [...t.tags!, 'hidden'] };
  };

  it('眼药水只顺延较早时段，最近时段完成后同日重排也不会拉回旧提醒', async () => {
    vi.setSystemTime(new Date(day + 'T17:30:00+08:00'));
    m.tasks = ['10', '13', '15', '17', '20'].map(hour => eyeDrop(hour));
    m.tasks[0].repeatFrom = m.tasks[1].repeatFrom = '2';
    m.history = m.tasks.map(t => ({ ...eyeDrop(t.id, '2026-11-02'), id: 'past-' + t.id,
      status: 2, completedTime: `2026-11-02T${t.id}:05:00+0800` }));
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks.slice(0, 4)).toEqual([{ ...advancedEye('10'), repeatFrom: '2' },
      { ...advancedEye('13'), repeatFrom: '2' }, advancedEye('15'), eyeDrop('17')]);
    expect(m.tasks[4].tags).toContain('hidden');
    const reservations = m.data.get(DAILY_PLAN_KEY).briefing.breakdown.taskReservations;
    expect(reservations.map((item: { id: string }) => item.id).sort()).toEqual(['17', '20']);
    m.history.push({ ...eyeDrop('17'), status: 2, completedTime: day + 'T17:30:00+0800' });
    m.tasks.splice(3, 1);
    m.write.mockClear();
    await runRuleReplan({ scope: 'hourly' });
    expect(m.write).not.toHaveBeenCalled();
  });

  it.each(['full', 'hourly'] as const)('%s 眼药水先按地点和最短间隔回到居日，再只留当天最近到点的一条', async scope => {
    m.tasks = [eyeDrop('10'), eyeDrop('13'), ...['15', '17', '20'].map(hour => eyeDrop(hour, '2027-02-04'))];
    for (const t of m.tasks.slice(2)) t.tags!.push('hidden');
    m.history = m.tasks.slice(2).map(t => ({ ...eyeDrop(t.id, '2026-11-02'), id: 'past-' + t.id,
      status: 2, completedTime: `2026-11-02T${t.id}:05:00+0800` }));
    const run = await runRuleReplan({ scope });
    expect(status(run, 'latest-eye-drops').status).toBe('success');
    expect(m.tasks.slice(0, 4)).toEqual(['10', '13', '15', '17'].map(advancedEye));
    expect(m.tasks[4]).toEqual(eyeDrop('20'));
    expect(m.write).toHaveBeenCalledTimes(5);
    m.write.mockClear();
    await runRuleReplan({ scope });
    expect(m.write).not.toHaveBeenCalled();
  });

  it('单独停用眼药水过期去重时保留所有到点时段', async () => {
    m.data.set('ticktick:rules:v1', removeSchedulingRule(readRuleConfig(defaultRuleConfig()), 'latest-eye-drops'));
    m.tasks = [eyeDrop('10'), eyeDrop('13')];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks).toEqual([eyeDrop('10'), eyeDrop('13')]);
  });

  it('眼药水只按通用规则保护当天完成、放弃及无匹配历史的未来周期', async () => {
    m.tasks = ['10', '13', '15'].map(hour => eyeDrop(hour, '2026-11-04'));
    m.history = [ { ...eyeDrop('10'), status: 2, completedTime: day + 'T10:05:00+0800' },
      { ...eyeDrop('13', '2026-11-02'), status: 2, completedTime: '2026-11-02T13:05:00+0800' } ];
    m.abandoned = [{ ...eyeDrop('13'), status: -1, completedTime: day + 'T13:05:00+0800' }];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks.map(t => t.dueDate)).toEqual(['10', '13', '15'].map(hour => eyeDrop(hour, '2026-11-04').dueDate));
  });

  it.each(['full', 'hourly', 'visibility'] as const)('%s 眼药水有到点项时不同时显示预览，其他任务仍提前显示', async scope => {
    vi.setSystemTime(new Date(day + 'T19:00:00+08:00'));
    const other = { ...eyeDrop('20'), id: 'other', title: '其他定时任务' };
    m.tasks = [eyeDrop('17'), eyeDrop('20'), other];
    await runRuleReplan({ scope });
    expect(m.tasks[0]).toEqual(eyeDrop('17'));
    expect(m.tasks[1]).toEqual({ ...eyeDrop('20'), tags: [...eyeDrop('20').tags!, 'hidden'] });
    expect(m.tasks[2].tags).not.toContain('hidden');
    m.write.mockClear();
    await runRuleReplan({ scope });
    expect(m.write).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(day + 'T20:00:00+08:00'));
    await runRuleReplan({ scope });
    expect(m.tasks[1]).toEqual(eyeDrop('20'));
    expect(m.tasks[0].tags).toContain('hidden');
    if (scope === 'visibility') await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[0]).toEqual(advancedEye('17'));
  });

  it('上一条处理后下次排期恢复眼药水预览', async () => {
    vi.setSystemTime(new Date(day + 'T19:25:00+08:00'));
    m.tasks = [eyeDrop('17'), eyeDrop('20')];
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks[1].tags).toContain('hidden');
    m.history.push({ ...eyeDrop('17'), status: 2, completedTime: day + 'T19:26:00+0800' });
    m.tasks.shift();
    vi.setSystemTime(new Date(day + 'T19:30:00+08:00'));
    await runRuleReplan({ scope: 'hourly' });
    expect(m.tasks).toEqual([eyeDrop('20')]);
  });

  it('模板内容与搬家日期合并后一次写入，完成项保留完成时的内容和日期', async () => {
    const make = (id: string, title: string, parentId?: string) => task(id, { title, parentId, tags: ['routine'], content: 'same', items: [{ id: `${id}-item`, title: '牙刷', status: 1 }] });
    const titles = ['🪥漱', '🧴护', '💄妆', '🛀浴', '📷相机', '🧥', '随身背包', '⚪️小袋子', '⚫️小袋子', '【⚪️】'];
    m.tasks = [make('template','出门todo模板'),make('moving','搬家模板'),make('a','出门前一天','template'),make('b','出门前三天','moving'),
      ...titles.flatMap((title,i)=>[make(`a${i}`,`🧳${title}`,'a'),make(`b${i}`,i===9?'📦':`📦${title}`,'b')]),
      make('jg','搬家-京广-11.10'),make('stage','出门前三天','jg'),make('brush','🎒🪥漱','stage'),
      {...make('done-box','📦','stage'), status:2, completedTime:'2026-11-02T10:00:00Z',content:'old'}];
    m.tasks.find(task=>task.id==='a0')!.content='new contents';
    const run = await runRuleReplan({scope:'hourly'});
    expect(status(run,'template-content').status).toBe('success'); expect(status(run,'moving-date').status).toBe('success');
    expect(m.tasks.find(task=>task.id==='brush')).toMatchObject({content:'new contents',dueDate:'2026-11-07T00:00:00+0800',tags:['routine']});
    expect(m.tasks.find(task=>task.id==='done-box')).toMatchObject({content:'old',status:2,completedTime:'2026-11-02T10:00:00Z',dueDate:'2026-11-03T00:00:00+0800'});
    expect(m.write.mock.calls.filter(([id])=>id==='brush')).toHaveLength(1);
    const state=m.data.get(`ticktick:template-pairs:v1:${hash}:template`);
    expect(Object.keys(state.pairs)).toHaveLength(10);expect(state.departureDates.jg.date).toBe('2026-11-10');
  });
  it('接车按充电最终日期创建，Outlook 只收到已验证的正式任务 ID', async () => {
    m.tasks=[task('charge',{title:'电动车充电',tags:['always-today'],priority:5,dueDate:'2026-11-08T00:00:00+0800'})];
    const result=await runRuleReplan({scope:'full'});
    expect(status(result,'vehicle-pickup').status).toBe('success'); expect(status(result,'outlook-pickup').status).toBe('success');
    const pickup=m.tasks.find(task=>task.title==='接电动车')!;
    expect(pickup).toMatchObject({startDate:'2026-11-04T07:20:00+0800',dueDate:'2026-11-04T07:40:00+0800',tags:['当天','hidden']});
    expect(m.tasks.find(task=>task.id==='charge')?.tags).toContain('当天');
    expect(m.tasks.find(task=>task.id==='charge')).toMatchObject({ isAllDay: false,
      startDate: '2026-11-03T20:00:00+0800', dueDate: '2026-11-03T21:00:00+0800' });
    expect(m.write.mock.calls.filter(([id])=>id==='charge')).toHaveLength(1);
    expect(m.pickupOutlook).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({tasks:[expect.objectContaining({id:pickup.id,dueDate:pickup.dueDate})]}),expect.anything());
    expect(JSON.stringify(m.pickupOutlook.mock.calls)).not.toContain('draft-');
  });
  it('写入日历未连接时不标记今日专项成功', async () => {
    m.data.delete('outlook:laundry-write:v1');m.tasks=[task('hair',{title:'洗头',tags:['routine']})];
    const result=await runRuleReplan({scope:'full'});expect(status(result,'outlook-hair').status).toBe('failed');
    expect(m.data.get('ticktick:daily-special-success:v1')).toBeNull();
  });
  it('接车保留场景标签但日期仍跟随充电次日', async () => {
    m.tasks = [task('charge', { title: '电动车充电', priority: 5 }), task('pickup', {
      title: '接电动车', priority: 5, tags: ['居', '北京'], isAllDay: false,
      content: '原有接车', repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=6', reminders: ['TRIGGER:PT0S'],
      startDate: '2026-11-03T07:20:00+0800', dueDate: '2026-11-03T07:40:00+0800',
    })];
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'vehicle-pickup').status).toBe('success');
    expect(m.tasks.find(t => t.id === 'pickup')).toMatchObject({ startDate: '2026-11-04T07:20:00+0800', tags: ['居', '北京', '当天', 'hidden'] });
    expect(m.tasks.filter(t => t.title === '接电动车')).toHaveLength(1);
  });
  it.each(['电动车充电', '接电动车'])('当天放弃且已无待办的 %s 不重新补建', async title => {
    const charging = task('charge', { title: '电动车充电', priority: 5, repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=6' });
    m.tasks = title === '接电动车' ? [charging] : [];
    m.history = [{ ...charging, id: 'completed-charge', status: 2, completedTime: '2026-10-26T12:00:00Z' }];
    m.abandoned = [task('abandoned', { title, status: -1, completedTime: `${day}T10:00:00+08:00` })];
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'vehicle-pickup').status).toBe('success');
    expect(m.tasks.some(t => t.title === title)).toBe(false);
    expect(m.create).not.toHaveBeenCalled();
  });
});


describe('每日场景任务完成后从明天选日', () => {
  it.each([
    ['old-occurrence', '2026-11-03T01:00:00Z'],
    ['nuts', '2026-11-02T23:58:00Z'],
    ['old-occurrence', '2026-11-02T23:58:00Z'],
  ])('按上海完成日和重复系列修复当天待办 (%s, %s)', async (completedId, completedTime) => {
    const atEight = day + 'T08:00:00+0800';
    const tomorrow = '2026-11-04T08:00:00+0800';
    const nuts = task('nuts', { title: '吃坚果', priority: 5, tags: ['当天', '居', '活'], isAllDay: false,
      startDate: atEight, dueDate: atEight, repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1', repeatFrom: '1',
      reminders: ['TRIGGER:PT0S'] });
    m.tasks = [structuredClone(nuts)];
    m.history = [task(completedId, { title: nuts.title, status: 2, completedTime })];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0]).toMatchObject({ startDate: tomorrow, dueDate: tomorrow, repeatFlag: nuts.repeatFlag,
      repeatFrom: nuts.repeatFrom, reminders: nuts.reminders, status: 0 });
    m.write.mockClear();
    await runRuleReplan({ scope: 'full' });
    expect(m.write).not.toHaveBeenCalled();
  });
});

describe('当天放弃的重复任务不重新安排', () => {
  it.each(['full', 'hourly', 'visibility'] as const)('%s 保留场景任务、普通任务和固定今日的下一次日期', async scope => {
    const future = '2026-11-04T08:00:00+0800';
    m.tasks = [task('nuts', { title: '吃坚果', priority: 5, tags: ['居', '当天'], isAllDay: false,
      dueDate: future, startDate: future, repeatFlag: 'RRULE:FREQ=DAILY' }),
      task('normal', { title: '普通循环', dueDate: future, repeatFlag: 'RRULE:FREQ=DAILY' }),
      task('always', { title: '固定今日循环', tags: ['always-today'], dueDate: future, repeatFlag: 'RRULE:FREQ=DAILY' })];
    const originals = structuredClone(m.tasks);
    m.abandoned = m.tasks.map(t => ({ ...t, id: `old-${t.id}`, status: -1, completedTime: `${day}T08:00:00+08:00` }));
    const result = await runRuleReplan({ scope, visibilityKind: 'daily' });
    expect(result.rulesComplete).toBe(true);
    for (const original of originals) {
      const saved = m.tasks.find(t => t.id === original.id)!;
      expect(saved.dueDate).toBe(future); expect(saved.repeatFlag).toBe(original.repeatFlag);
      expect(saved.startDate).toBe(original.startDate);
    }
    const state = m.data.get(DAILY_PLAN_KEY);
    expect(state.history).toEqual([]);
    expect(state.briefing?.selected ?? []).toEqual([]);
  });
  it('放弃历史读取失败不写入任何任务', async () => {
    m.tasks = [task('nuts', { title: '吃坚果', tags: ['居'], dueDate: '2026-11-04T08:00:00+0800', repeatFlag: 'RRULE:FREQ=DAILY' })];
    m.abandonedRead.mockImplementation(async (_projects, statuses) => {
      if (statuses.includes(-1)) throw new Error('unavailable');
      return structuredClone(m.tasks);
    });
    await expect(runRuleReplan({ scope: 'full' })).rejects.toThrow('unavailable');
    expect(m.write).not.toHaveBeenCalled();
  });
  it('场景规则换优先级仍不能覆盖放弃决定，次日恢复安排', async () => {
    config(['scene-date', 'always-today', 'daily-plan']);
    const future = '2026-11-04T08:00:00+0800';
    m.tasks = [task('nuts', { title: '吃坚果', priority: 5, tags: ['居'], dueDate: future, repeatFlag: 'RRULE:FREQ=DAILY' })];
    m.abandoned = [task('old', { title: '吃坚果', status: -1, completedTime: `${day}T08:00:00+08:00` })];
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].dueDate).toBe(future);
    vi.setSystemTime(new Date('2026-11-04T09:00:00+08:00'));
    m.tasks[0].dueDate = '2026-11-06T08:00:00+0800';
    await runRuleReplan({ scope: 'full' });
    expect(m.tasks[0].dueDate?.slice(0, 10)).toBe('2026-11-04');
  });
});

it.each(['full', 'hourly'] as const)('%s 仅日预报失败时只请求关窗补跑，不要求再跑全套规则', async scope => {
  vi.setSystemTime(new Date(`${day}T07:01:00+08:00`));
  m.rain.mockRejectedValue(new Error('当天降雨预报未确认'));
  const result = await runRuleReplan({ scope });
  expect(result).toMatchObject({ partial: true, rulesComplete: false, reconcile: false, rainRetry: result.rules!.generatedAt });
  if (scope === 'full') expect(m.data.get('ticktick:daily-special-success:v1')).toEqual({ date: day, connectionId: hash });
});

it.each(['full', 'hourly'] as const)('%s 接入雨天规则与统一回读，关窗固定时刻不被普通轮换顺延', async scope => {
  vi.setSystemTime(new Date(`${day}T07:01:00+08:00`));
  m.rain.mockImplementation(async (api, options) => {
    if (options.tasks.some((t: TickTickTask) => t.title === '关窗')) return;
    await api.createTask({ projectId: options.projectId, title: '关窗', tags: ['活', '当天'],
      startDate: `${day}T08:00:00+0800`, dueDate: `${day}T08:00:00+0800`, isAllDay: false, timeZone: 'Asia/Shanghai', reminders: ['TRIGGER:PT0S'] });
    options.deferState(() => { m.data.set('rain-confirmed', true); });
  });
  const first = await runRuleReplan({ scope });
  expect(status(first, 'rain-reminder').status).toBe('success'); expect(m.data.get('rain-confirmed')).toBe(true);
  const saved = structuredClone(m.tasks.find(t => t.title === '关窗')!);
  expect(m.get).toHaveBeenCalledWith('life', saved.id);
  vi.setSystemTime(new Date(`${day}T21:00:00+08:00`));
  m.data.set(DAILY_PLAN_SETTINGS_KEY, { budgetMinutes: 10 });
  await runRuleReplan({ scope });
  expect(m.tasks.find(t => t.id === saved.id)).toMatchObject({ startDate: saved.startDate, dueDate: saved.dueDate, reminders: ['TRIGGER:PT0S'] });
  expect(m.create).toHaveBeenCalledOnce();
});

it('独立显隐与删除雨天规则不调用关窗生成', async () => {
  await runRuleReplan({ scope: 'visibility' }); expect(m.rain).not.toHaveBeenCalled();
  m.data.set('ticktick:rules:v1', removeSchedulingRule(readRuleConfig(defaultRuleConfig()), 'rain-reminder'));
  await runRuleReplan({ scope: 'full' }); expect(m.rain).not.toHaveBeenCalled();
});

describe('雨天关窗独立于 Outlook 刷新', () => {
  const key = `ticktick:rain-reminder:v1:${hash}`;
  beforeEach(async () => {
    vi.setSystemTime(new Date(`${day}T07:01:00+08:00`));
    const actual = await vi.importActual<typeof import('./_ticktickRainReminder')>('./_ticktickRainReminder');
    m.rain.mockImplementation(actual.planRainReminder);
    m.data.set('app-config', { config: { schoolCity: GUANGZHOU, homeCity: BEIJING } });
    m.data.set('outlook:calendar-connection:v1', { id: 'outlook', encrypted: 'fixture' });
    m.weather.mockResolvedValue({ days: { [day]: { code: 61, precipitation: 2 } }, stale: false });
    m.hourlyRain.mockResolvedValue({ hours: Array.from({ length: 24 }, (_, i) => i === 9 ? 2 : 0), fetchedAt: new Date().toISOString() });
  });
  const failOutlook = () => {
    m.fullOutlook.mockRejectedValue(new Error('subscription unavailable'));
    m.snapshot.mockRejectedValue(new Error('subscription unavailable'));
  };
  it.each(['full', 'hourly'] as const)('%s Outlook 读取失败仍按已保存 boncal 城市查雨，回读确认且同日不重复', async scope => {
    failOutlook();
    const original = task('keep', { tags: ['always-today', '居'], dueDate: '2026-11-04T00:00:00+0800' });
    m.tasks = [structuredClone(original)];
    const result = await runRuleReplan({ scope });
    expect(status(result, 'calendar-travel')).toMatchObject({ status: 'skipped', reason: '日程订阅不可用，保留原安排' });
    expect(status(result, 'daily-plan').status).not.toBe('success');
    expect(status(result, 'rain-reminder')).toMatchObject({ status: 'success', updated: 1 });
    expect(m.weather).toHaveBeenCalledWith(expect.objectContaining(GUANGZHOU), day, day, 'Asia/Shanghai');
    const reminder = m.tasks.find(t => t.title === '关窗')!;
    expect(reminder).toMatchObject({ startDate: `${day}T08:00:00+0800`, dueDate: `${day}T08:00:00+0800`,
      priority: 5, tags: expect.arrayContaining(['当天']), reminders: ['TRIGGER:PT0S'] });
    expect(reminder.content).toContain('09:00–10:00：雨量 2 毫米，最大小时雨量 2 毫米');
    expect(reminder.content).toContain(`天气查询：${day} 07:01:00（北京时间）`);
    expect(m.get).toHaveBeenCalledWith('life', reminder.id);
    expect(m.data.get(key)).toBe(day);
    expect(m.tasks.find(t => t.id === 'keep')?.dueDate).toContain(day);
    await runRuleReplan({ scope });
    expect(m.create).toHaveBeenCalledOnce(); expect(m.weather).toHaveBeenCalledOnce();
  });
  it.each(['full', 'hourly'] as const)('%s 城市只取已保存 boncal，不提前使用本轮 Outlook 的未保存场景', async scope => {
    const snapshot = { startDate: day, endDate: '2026-12-03', tags: { [day]: 'home' },
      availability: { startDate: day, endDate: '2026-12-03', events: [] } };
    m.snapshot.mockResolvedValue(snapshot);
    m.fullOutlook.mockResolvedValue({ connected: true, snapshot, availability: snapshot.availability,
      connection: { id: 'outlook' }, policy: 'outlook', requestedAt: Date.now() });
    const result = await runRuleReplan({ scope });
    expect(status(result, 'rain-reminder').status).toBe('success');
    expect(m.weather).toHaveBeenCalledWith(expect.objectContaining(GUANGZHOU), day, day, 'Asia/Shanghai');
  });
  it('Outlook 保存失败仍可提交关窗，其余排期保留且没有虚报整轮成功', async () => {
    m.fullOutlook.mockResolvedValue({ connected: true,
      snapshot: { startDate: day, endDate: '2026-12-03', tags: {} }, connection: { id: 'outlook' }, policy: 'manual', requestedAt: Date.now() });
    m.saveOutlook.mockRejectedValue(new Error('calendar write unavailable'));
    const original = task('keep', { tags: ['always-today', '居'], dueDate: '2026-11-04T00:00:00+0800' });
    m.tasks = [structuredClone(original)];
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'rain-reminder')).toMatchObject({ status: 'success', updated: 1 });
    expect(status(result, 'calendar-travel').status).toBe('failed');
    expect(status(result, 'always-today')).toMatchObject({ status: 'success', deferred: 1 });
    expect(result.rulesComplete).toBe(false);
    expect(m.tasks.find(t => t.id === 'keep')).toEqual(original);
    expect(m.write).not.toHaveBeenCalled(); expect(m.data.get(key)).toBe(day);
  });
  it('无可确认城市时失败并保留重试机会，不将旧 Outlook 日程当作城市', async () => {
    failOutlook(); m.data.set('app-config', { config: {} });
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'rain-reminder')).toMatchObject({ status: 'failed', reason: 'boncal 当天城市未确认' });
    expect(m.weather).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled(); expect(m.data.has(key)).toBe(false);
  });
  it('Outlook 失败时仍保留历史读取和任务回读保护', async () => {
    failOutlook(); m.historyRead.mockRejectedValue(new Error('history unavailable'));
    const historyFailed = await runRuleReplan({ scope: 'full' });
    expect(status(historyFailed, 'rain-reminder').status).toBe('failed');
    expect(m.create).not.toHaveBeenCalled(); expect(m.data.has(key)).toBe(false);
    m.historyRead.mockResolvedValue([]); m.get.mockResolvedValue(undefined);
    const writeUnconfirmed = await runRuleReplan({ scope: 'full' });
    expect(status(writeUnconfirmed, 'rain-reminder').status).toBe('failed');
    expect(m.create).toHaveBeenCalledOnce(); expect(m.data.has(key)).toBe(false);
    m.get.mockImplementation(async (_project, id) => structuredClone(m.tasks.find(t => t.id === id)));
    const recovered = await runRuleReplan({ scope: 'full' });
    expect(status(recovered, 'rain-reminder').status).toBe('success');
    expect(m.create).toHaveBeenCalledOnce(); expect(m.data.get(key)).toBe(day);
  });
  it('用户显式绑定的 Outlook 前序依赖仍受尊重', async () => {
    failOutlook(); config([], { 'rain-reminder': ['calendar-travel'] });
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'rain-reminder').status).toBe('skipped');
    expect(m.weather).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled(); expect(m.data.has(key)).toBe(false);
  });
  it('P2 回归：取消昨天关窗的草稿改期后不消耗当天，重试成功提交后才记录', async () => {
    m.fullOutlook.mockResolvedValue({ connected: true, snapshot: { startDate: day, endDate: '2026-12-03', tags: {} },
      connection: { id: 'outlook' }, policy: 'manual', requestedAt: Date.now() });
    m.saveOutlook.mockRejectedValue(new Error('calendar write unavailable'));
    const original = task('old-rain', { title: '关窗', tags: ['活', '当天', 'always-today', '居'], isAllDay: false,
      startDate: '2026-11-02T08:00:00+0800', dueDate: '2026-11-02T08:00:00+0800', reminders: ['TRIGGER:PT0S'] });
    m.tasks = [structuredClone(original)];
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await runRuleReplan({ scope: 'full' });
      expect(status(result, 'always-today')).toMatchObject({ status: 'success', deferred: 1 });
      expect(status(result, 'rain-reminder')).toMatchObject({ status: 'failed', reason: '当天关窗任务未确认，保留重试机会' });
      expect(m.tasks).toEqual([original]); expect(m.data.has(key)).toBe(false);
    }
    expect(m.create).not.toHaveBeenCalled(); expect(m.write).not.toHaveBeenCalled();
    m.saveOutlook.mockResolvedValue(undefined);
    const recovered = await runRuleReplan({ scope: 'full' });
    expect(status(recovered, 'rain-reminder').status).toBe('success');
    expect(m.tasks[0].startDate).toBe(`${day}T08:00:00+0800`); expect(m.data.get(key)).toBe(day);
    expect(m.create).not.toHaveBeenCalled();
  });
  it.each(['date', 'missing', 'identity'] as const)('既有今日关窗在最终确认时变为 %s，保留当天重试机会', async change => {
    failOutlook();
    const original = task('rain', { title: '关窗', tags: ['活', '当天'], isAllDay: false,
      startDate: `${day}T08:00:00+0800`, dueDate: `${day}T08:00:00+0800` });
    m.tasks = [original];
    m.get.mockImplementation(async () => change === 'missing' ? undefined : { ...original,
      ...change === 'date' ? { startDate: '2026-11-04T08:00:00+0800' } : { id: 'other' } });
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'rain-reminder').status).toBe('failed');
    expect(m.data.has(key)).toBe(false); expect(m.create).not.toHaveBeenCalled();
  });
  it('新任务回读后又被外部改期，最终检查前不提前保存当天标记', async () => {
    failOutlook(); let reads = 0;
    m.get.mockImplementation(async (_project, id) => {
      const current = m.tasks.find(t => t.id === id)!;
      if (++reads === 2) {
        expect(m.data.has(key)).toBe(false);
        current.startDate = current.dueDate = '2026-11-04T08:00:00+0800';
      }
      return structuredClone(current);
    });
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'rain-reminder').status).toBe('failed');
    expect(m.create).toHaveBeenCalledOnce(); expect(m.data.has(key)).toBe(false);
  });
  it.each(['full', 'hourly'] as const)('既有缺口：%s 没有任何未完成任务时仍读取并去重已放弃的今日关窗', async scope => {
    failOutlook();
    m.abandoned = [task('abandoned-rain', { title: '关窗', tags: ['活', '当天'], status: -1,
      startDate: `${day}T08:00:00+0800`, completedTime: `${day}T06:30:00+0800` })];
    const result = await runRuleReplan({ scope });
    expect(m.abandonedRead).toHaveBeenCalledWith(['life'], [-1]);
    expect(status(result, 'rain-reminder')).toMatchObject({ status: 'success', reason: '已有同日关窗，不重复创建' });
    expect(m.create).not.toHaveBeenCalled(); expect(m.weather).not.toHaveBeenCalled(); expect(m.data.get(key)).toBe(day);
    expect(m.data.get(DAILY_PLAN_KEY).history).toEqual([]);
  });
  it.each(['2026-11-02', day])('放弃记录按原提醒日期 %s 去重，不混淆放弃动作日期', async reminderDay => {
    failOutlook();
    m.abandoned = [task('abandoned-rain', { title: '关窗', tags: ['活', '当天'], status: -1,
      startDate: `${reminderDay}T08:00:00+0800`, completedTime: '2026-11-02T23:00:00+0800' })];
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'rain-reminder').status).toBe('success');
    expect(m.create).toHaveBeenCalledTimes(reminderDay === day ? 0 : 1);
  });
  it('创建回读失败后用户放弃了任务，下轮从放弃记录恢复，不再补建', async () => {
    failOutlook(); m.get.mockResolvedValue(undefined);
    await runRuleReplan({ scope: 'full' }); expect(m.data.has(key)).toBe(false);
    m.abandoned = m.tasks.map(t => ({ ...t, status: -1, completedTime: `${day}T07:01:00+0800` }));
    m.tasks = [];
    const result = await runRuleReplan({ scope: 'full' });
    expect(status(result, 'rain-reminder').status).toBe('success');
    expect(m.create).toHaveBeenCalledOnce(); expect(m.data.get(key)).toBe(day);
  });
  it.each(['failure', 'truncated', 'wrong-project'] as const)('空清单放弃历史 %s 时拒绝创建，不把读取异常当作没有记录', async kind => {
    m.abandonedRead.mockImplementation(async (_projects, statuses) => {
      if (!statuses.includes(-1)) return [];
      if (kind === 'failure') throw new Error('history unavailable');
      return Array.from({ length: kind === 'truncated' ? 200 : 1 }, (_, i) => task(`abandoned-${i}`, {
        status: -1, projectId: kind === 'wrong-project' ? 'other' : 'life', completedTime: `${day}T06:30:00+0800` }));
    });
    await expect(runRuleReplan({ scope: 'full' })).rejects.toThrow();
    expect(m.create).not.toHaveBeenCalled(); expect(m.data.has(key)).toBe(false);
  });
});
