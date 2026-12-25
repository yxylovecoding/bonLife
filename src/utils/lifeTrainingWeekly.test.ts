import { describe, expect, it } from 'vitest';
import { DEFAULT_CYCLE } from './bonLife';
import { activeTrainingRoutine, parseTrainingSettings, rollingTrainingPlan, type TrainingSource } from './lifeTraining';

const settings = parseTrainingSettings({ projects: [], revision: '', weekly: ['有氧', '轻有氧', '力量', '有氧', '力量', '轻有氧', '力量'] });
const source: TrainingSource = { year: 2026, connected: true, syncedAt: null, settings,
  tasks: ['上半身', '全身力训', '臀腿', 'HIIT', '燃脂操', '未分类'].map(name =>
    ({ id: name, name, title: name, schedule: '', dates: [], notes: '', links: [] })) };

describe('按星期安排训练类型', () => {
  it('旧数据保持原来的方案，切换再切回不改变预测或七天安排', () => {
    const legacy = { projects: [], revision: '' };
    const rotation = parseTrainingSettings({ ...settings, routine: 'rotation' });
    const weekly = parseTrainingSettings({ ...rotation, routine: 'weekly' });
    expect(activeTrainingRoutine(legacy)).toBe('rotation');
    expect(activeTrainingRoutine(settings)).toBe('weekly');
    expect(activeTrainingRoutine(rotation)).toBe('rotation');
    expect(weekly.weekly).toEqual(settings.weekly);
    const run = (config: typeof settings) => rollingTrainingPlan(2026, 12, '2026-12-21',
      { ...source, settings: config }, DEFAULT_CYCLE, [], {}).plans;
    expect(run(rotation)).toEqual(run(legacy));
    expect(run(weekly)).toEqual(run(settings));
    expect(run(weekly)).not.toEqual(run(rotation));
  });
  it('切回轮换后保留已完成的轻有氧和手动训练', () => {
    const rotation = parseTrainingSettings({ ...settings, routine: 'rotation' });
    const result = rollingTrainingPlan(2026, 12, '2026-12-29', { ...source, settings: rotation,
      completions: [{ date: '2026-12-28', project: '轻有氧快走' }] }, DEFAULT_CYCLE, [], {
      'training:2026-12-30': { text: '', revision: '', training: { mode: 'manual', plan: '休息', effort: 'rest', completed: false } },
    });
    expect(result.plans.get('2026-12-28')).toMatchObject({ completed: true, plan: '轻有氧快走' });
    expect(result.plans.get('2026-12-30')?.effort).toBe('rest');
  });
  it('健身日跨月只显示健身，切回轮换仍可选择部位，完成健身不代记部位', () => {
    const gym = parseTrainingSettings({ ...settings, routine: 'weekly', weekly: ['有氧', '有氧', '健身', '有氧', '健身', '有氧', '健身'] });
    const parent = { ...source.tasks[0], id: 'parent', title: '健身', name: '健身' };
    const input = { ...source, settings: gym, tasks: [...source.tasks, parent] };
    const start = '2026-12-26';
    for (const [year, month] of [[2026, 12], [2027, 1]]) {
      const { plans } = rollingTrainingPlan(year, month, start, input, DEFAULT_CYCLE, [], {});
      for (const [day, record] of plans) {
        if (day < start) continue;
        const name = [2, 4, 6].includes(new Date(day).getUTCDay()) ? '健身' : '有氧';
        expect(record, day).toMatchObject({ plan: name, projects: [name], completed: false });
      }
    }
    const beforeSync = rollingTrainingPlan(2026, 12, start, { ...source, settings: gym }, DEFAULT_CYCLE, [], {});
    expect(beforeSync.plans.get(start)?.plan).toBe('健身');
    const done = rollingTrainingPlan(2026, 12, start, { ...input, completions: [{ date: start, project: '健身' }] }, DEFAULT_CYCLE, [], {});
    expect(done.plans.get(start)).toMatchObject({ completed: true, projects: ['健身'] });
    expect(done.coverage.some(row => row.completed)).toBe(false);
    const rotation = rollingTrainingPlan(2026, 12, start, { ...input, settings: { ...gym, routine: 'rotation' } }, DEFAULT_CYCLE, [], {});
    expect(rotation.coverage.map(row => row.task.name)).toEqual(expect.arrayContaining(['上半身', '全身力训', '臀腿']));
    expect(rotation.coverage.map(row => row.task.name)).not.toContain('健身');
  });
  it('跨年每周三次力量、四次统一有氧，不强制具体项目', () => {
    const start = '2026-12-25';
    for (const [year, month] of [[2026, 12], [2027, 1]]) {
      const result = rollingTrainingPlan(year, month, start, source, DEFAULT_CYCLE, [], {});
      for (const [date, record] of result.plans) {
        if (date < start) continue;
        const day = new Date(date).getUTCDay();
        expect(record.projects, date).toHaveLength(1);
        expect([2, 4, 6].includes(day)
          ? ['上半身', '全身力训', '臀腿'] : ['有氧'], date).toContain(record.projects![0]);
      }
    }
  });
  it('放弃周五有氧只跳过本次，保留手动私教、周六力量和周日有氧', () => {
    const date = '2026-12-25';
    const input = { ...source, tasks: [...source.tasks, { ...source.tasks[0], id: 'cardio', title: '有氧', name: '有氧', skippedDate: date }] };
    const result = rollingTrainingPlan(2026, 12, date, input, DEFAULT_CYCLE, [], {});
    expect(result.plans.get(date)).toMatchObject({ projects: [], completed: false });
    expect(result.completedByDate.has(date)).toBe(false);
    expect(result.byDate.get(date)).toEqual([]);
    expect(result.plans.get('2026-12-26')?.projects).toHaveLength(1);
    expect(result.plans.get('2026-12-27')?.projects).toEqual(['有氧']);
    const manual = rollingTrainingPlan(2026, 12, date, input, DEFAULT_CYCLE, [], {
      ['training:' + date]: { text: '', revision: '', training: { mode: 'manual', plan: '私教', effort: 'normal', completed: false } },
    });
    expect(manual.plans.get(date)?.plan).toBe('私教');
  });
  it('旧轻有氧合并到有氧，完成父任务不重复安排，不代记两个子项', () => {
    expect(settings.weekly).toEqual(['有氧', '有氧', '力量', '有氧', '力量', '有氧', '力量']);
    const result = rollingTrainingPlan(2026, 12, '2026-12-25', { ...source,
      completions: [{ project: '有氧', date: '2026-12-25' }] }, DEFAULT_CYCLE, [], {});
    expect(result.plans.get('2026-12-25')).toMatchObject({ projects: ['有氧'], completed: true });
    expect(result.coverage.some(item => item.completed)).toBe(false);
  });
  it('实际快走不占恢复额度，保留手动和已完成项目', () => {
    const result = rollingTrainingPlan(2026, 12, '2026-12-29', { ...source, completions: [
      { date: '2026-12-26', project: '臀腿' }, { date: '2026-12-27', project: '燃脂操' },
      { date: '2026-12-28', project: '轻有氧快走' }] }, DEFAULT_CYCLE, [], {
      'training:2026-12-30': { text: '', revision: '', training: { mode: 'manual', plan: '休息', effort: 'rest', completed: false } },
    });
    expect(result.plans.get('2026-12-28')?.completed).toBe(true);
    expect(result.plans.get('2026-12-29')?.projects).toHaveLength(1);
    expect(result.plans.get('2026-12-30')?.plan).toBe('休息');
  });
  it('只允许有效的七天设置，自动模式兼容原设置', () => {
    expect(() => parseTrainingSettings({ ...settings, weekly: ['力量'] })).toThrow();
    expect(() => parseTrainingSettings({ ...settings, weekly: Array(7).fill('未知') })).toThrow();
    expect(parseTrainingSettings({ ...settings, weekly: Array(7).fill('自动') })).toEqual({ projects: [], revision: '' });
    expect(parseTrainingSettings(settings)).toEqual(settings);
  });
});
