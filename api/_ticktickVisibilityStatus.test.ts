import { beforeEach, expect, it, vi } from 'vitest';
import { inspectTickTickVisibility } from './_ticktickVisibilityStatus';
const m = vi.hoisted(() => ({ get: vi.fn(), inputs: vi.fn(), rules: vi.fn() }));
vi.mock('./_accountKv', () => ({ kv: { get: m.get } }));
vi.mock('./_taskVisibilityRules', async original => ({ ...await original<typeof import('./_taskVisibilityRules')>(), visibilityInputs: m.inputs }));
vi.mock('./_schedulingRules', () => ({ readSchedulingRules: m.rules, RULE_RUN_KEY: 'last' }));
const task = { id: 'target', projectId: 'p', title: '燃脂操', status: 0, priority: 5, tags: ['hidden'], isAllDay: true };
const options = { connectionId: 'connection', projectId: 'p', today: '2026-11-08', calendarState: {}, now: new Date('2026-11-08T06:00:00Z') };
beforeEach(() => {
  vi.clearAllMocks();
  m.inputs.mockResolvedValue({ journal: {}, locations: { names: [], today: [], unknown: false } });
  m.rules.mockResolvedValue({ order: ['visibility-sleep', 'visibility-timed'], removed: [] });
  m.get.mockResolvedValue(null);
});
it('区分未登记的 hidden 与当前规则，不伪造隐藏来源', async () => {
  expect((await inspectTickTickVisibility([task], options))[0]).toMatchObject({ hidden: true,
    decisions: [], recordedOwner: null, budgetHiddenDate: null, sleepRecord: null });
});
it('只返回目标的隐藏记录与冲突，保留规则恢复决定', async () => {
  m.inputs.mockResolvedValue({ journal: { target: { projectId: 'p', addedOn: '2026-11-08', phase: 'added' }, private: { secret: true } },
    locations: { names: [], today: [], unknown: false } });
  m.get.mockImplementation(async key => key.includes('visibility-owned') ? { target: 'visibility-sleep', private: 'visibility-location' }
    : key.includes('budget-hidden') ? { target: '2026-11-07', private: '2026-11-08' }
    : { generatedAt: '2026-11-08T05:00:00Z', scope: 'full', results: [{ id: 'visibility-sleep', status: 'success',
      conflicts: [{ taskId: 'private', winner: 'visibility-location', field: 'hidden' }] }] });
  const result = await inspectTickTickVisibility([task], options);
  expect(result[0]).toMatchObject({ decisions: [{ rule: 'visibility-sleep', hidden: false }],
    recordedOwner: 'visibility-sleep', budgetHiddenDate: '2026-11-07', lastRun: { results: [{ conflicts: [] }] } });
  expect(JSON.stringify(result)).not.toContain('private');
});
it('地点来源失败时不报告确定的当前决定，未匹配时不额外读取', async () => {
  expect(await inspectTickTickVisibility([], options)).toEqual([]);
  expect(m.inputs).not.toHaveBeenCalled();
  m.inputs.mockResolvedValue({ journal: {}, locations: null });
  expect((await inspectTickTickVisibility([task], options))[0]).toMatchObject({ locationSourceAvailable: false, decisions: [] });
});
it('诊断保留原始条件，并标明地点显示仍须等待具体时刻', async () => {
  m.rules.mockResolvedValue({ order: ['visibility-location', 'visibility-timed'], removed: [] });
  m.inputs.mockResolvedValue({ journal: {}, locations: { names: ['广州'], today: ['广州'], unknown: false } });
  const result = await inspectTickTickVisibility([{ ...task, title: '广州出去玩儿', tags: ['广州'],
    isAllDay: false, startDate: '2026-11-08T21:00:00+0800' }], options);
  expect(result[0].decisions).toEqual([
    { rule: 'visibility-location', hidden: false, releaseBlockedBy: 'visibility-timed' },
    { rule: 'visibility-timed', hidden: true },
  ]);
});

it('眼药水的预览被上一条未完成提醒挡住时，检查结果与排期显隐一致', async () => {
  const drop = (hour: string) => ({ ...task, title: '眼药水', id: hour, isAllDay: false,
    repeatFlag: 'RRULE:FREQ=DAILY', dueDate: options.today + 'T' + hour + ':00:00+0800' });
  const status = await inspectTickTickVisibility([drop('13'), drop('15')], options);
  expect(status.map(s => s.decisions.find(d => d.rule === 'visibility-timed')?.hidden)).toEqual([false, true]);
});
