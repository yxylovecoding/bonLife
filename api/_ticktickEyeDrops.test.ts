import { describe, expect, it } from 'vitest';
import { eyeDropAdvances, eyeDropStamp } from './_ticktickEyeDrops.js';
import type { TickTickTask } from './_ticktickTrips.js';

const day = '2026-11-03';
const now = new Date(day + 'T17:30:00+08:00');
const drop = (id: string, hour: string, patch: Partial<TickTickTask> = {}): TickTickTask => ({
  id, projectId: 'inbox', title: '眼药水', isAllDay: false, repeatFlag: 'RRULE:FREQ=DAILY',
  dueDate: day + 'T' + hour + ':00:00+0800', ...patch,
});

describe('眼药水过期去重', () => {
  it('以北京时间当天为界，忽略其他任务和不可见、完成或放弃的周期', () => {
    const ignored = [{ status: 2 }, { status: -1 }, { isAllDay: true }, { repeatFlag: undefined },
      { tags: ['routine'] }, { tags: ['hidden'] }, { title: '买眼药水' }, { dueDate: '2026-11-02T15:59:00Z' }];
    const tasks = ignored.map((patch, i) => drop(String(i), '16', patch));
    const early = drop('early', '00', { dueDate: '2026-11-02T16:00:00Z' });
    expect(eyeDropAdvances([...tasks, early, drop('last', '15'), drop('preview', '18')], day, now))
      .toEqual([{ ...early, dueDate: '2026-11-03T16:00:00.000Z' }]);
  });

  it('同刻只留一条，保留各自重复间隔、时长与提醒', () => {
    const b = drop('b', '17', { repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=2', startDate: day + 'T16:55:00',
      reminders: ['TRIGGER:PT0S'], repeatFrom: '2' });
    const [next] = eyeDropAdvances([b, drop('a', '17')], day, now);
    expect(next).toEqual({ ...b, startDate: '2026-11-05T08:55:00.000Z', dueDate: '2026-11-05T09:00:00.000Z' });
    expect(eyeDropStamp(next)).toBe(eyeDropStamp({ ...next, repeatFrom: 2, dueDate: '2026-11-05T17:00:00+0800' }));
    expect(eyeDropStamp(next)).not.toBe(eyeDropStamp(b));
  });

  it('不擅自改写有限次数的重复任务', () => {
    const first = drop('first', '10', { repeatFlag: 'RRULE:FREQ=DAILY;COUNT=3' });
    expect(() => eyeDropAdvances([first, drop('last', '15')], day, now)).toThrow('不支持安全跳过');
  });
});
