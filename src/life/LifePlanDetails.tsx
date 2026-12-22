import { ruleTitle } from '../utils/schedulingRules';
import type { TickTickPlanDetails, TickTickPlanReservation } from '../utils/tickTickPlanDetails';

const minuteText = (value: number) => `${Number(value.toFixed(1))} 分钟`;
const when = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
const taskKey = (task: { projectId: string; id: string }) => JSON.stringify([task.projectId, task.id]);
const timeRange = ({ start, end }: { start: string; end: string }) => `${time.format(new Date(start))}–${time.format(new Date(end))}`;

export default function LifePlanDetails({ plan }: { plan: TickTickPlanDetails }) {
  const b = plan.breakdown;
  const calendarName = plan.rules?.calendar?.provider === 'google' ? 'Google 订阅副本' : 'Outlook 日程';
  const reservations: TickTickPlanReservation[] = [...b?.taskReservations ?? (b?.important ?? []).map(task => ({ ...task, intervals: [] }))];
  reservations.sort((a, b) => (a.intervals[0]?.start ?? '9999').localeCompare(b.intervals[0]?.start ?? '9999'));
  const reservedIds = new Set(reservations.map(taskKey));
  const selectedById = new Map(plan.selected.map(task => [taskKey(task), task]));
  const fixedTodayName = ruleTitle('always-today', plan.rules);
  const otherTasks = plan.selected.filter(task => !reservedIds.has(taskKey(task)));
  const total = reservations.length + otherTasks.length;
  const todayTasks = <details className="life-plan-collapsible" open>
    <summary><span>今日事 · 共 {total} 项</span></summary>
    {b?.taskReservations ? <p className="life-plan-meta">定时占用 {minuteText(b.taskOccupiedMinutes ?? 0)} · 另需预留 {minuteText(b.taskAdditionalMinutes ?? 0)}</p>
      : b && <p className="life-plan-meta">这份快照仅保存了部分待办明细。</p>}
    {total ? <ul className="life-plan-tasks">
      {reservations.map(task => {
        const key = taskKey(task);
        const ranges = task.intervals.map(timeRange);
        const reservation = task.additionalMinutes > 0 ? `预留 ${minuteText(task.additionalMinutes)}`
          : task.coveredByCalendar ? '日程已预留' : '';
        const source = selectedById.get(key)?.sourceRule === 'always-today' ? fixedTodayName : '';
        const elapsed = task.elapsedInterval ? `${timeRange(task.elapsedInterval)} 已过时` : '';
        return <li key={key}>
          <div><span>{task.title}</span><span>{[source, ...ranges, elapsed, reservation].filter(Boolean).join(' · ')}</span></div>
        </li>;
      })}
      {otherTasks.map(task => <li key={taskKey(task)}>
        <div><span>{task.title}</span><span>{task.sourceRule === 'always-today' ? fixedTodayName
          : task.reasons.some(reason => reason.startsWith('保留原') || reason === '已预留待办') ? '已预留' : '本轮安排'} · {minuteText(task.minutes)}</span></div>
      </li>)}
    </ul> : <p className="life-plan-meta">暂无待办。</p>}
  </details>;
  return <div className="life-plan-details" id="life-plan-details" role="region" aria-label="排期详情">
    <p className="life-plan-meta">{when.format(new Date(plan.generatedAt))} 排期快照 · 北京时间</p>
    {plan.rules && <details className="life-plan-collapsible"><summary>规则执行 · 配置 v{plan.rules.version}</summary>
      <ol className="life-plan-tasks">{plan.rules.results.map(result => <li key={result.id}>
        <div><span>{ruleTitle(result.id, plan.rules)}</span><span>{result.status === 'success' ? result.deferred ? `暂缓 · ${result.deferred} 项` : `完成 · ${result.matched} 项` : result.status === 'failed' ? '失败' : '跳过'}</span></div>
        {result.reason && <p>{result.reason}</p>}
        {!!result.conflicts?.length && <p>冲突采用：{[...new Set(result.conflicts.map(conflict => ruleTitle(conflict.winner, plan.rules)))].join('、')}</p>}
      </li>)}</ol>
    </details>}
    {b ? <section aria-label="剩余可排期时间">
        <dl className="life-plan-ledger">
          <div className="life-plan-time"><dt>可排期时间</dt><dd>{minuteText(b.windowMinutes)}</dd></div>
        </dl>
        <details className="life-plan-collapsible">
          <summary><span>{calendarName} · 共 {b.calendarEvents?.length ?? 0} 项 · 占用可排期时间 {minuteText(b.occupiedMinutes)}</span></summary>
          {b.calendarEvents?.length ? <ul className="life-plan-tasks">{b.calendarEvents.map((event, index) => <li key={`${event.start}:${event.title}:${index}`}>
            <div><span>{event.title || '未命名日程'}</span><span>{minuteText((Date.parse(event.end) - Date.parse(event.start)) / 60_000)}</span></div>
            <p>{time.format(new Date(event.start))}—{time.format(new Date(event.end))}</p>
          </li>)}</ul> : <p className="life-plan-meta">暂无日程。</p>}
        </details>
        <dl className="life-plan-ledger">
          <div className="life-plan-time life-plan-time-after-calendar"><dt>扣除日程后剩余</dt><dd>{minuteText(b.freeMinutes)}</dd></div>
        </dl>
        {todayTasks}
        <dl className="life-plan-ledger">
          <div className="life-plan-time life-plan-time-after-important"><dt>扣除今日事预留后剩余</dt><dd>{minuteText(b.afterReservationsMinutes)}</dd></div>
          <div className="life-plan-subtotal"><dt>本轮可新增安排</dt><dd>{minuteText(b.newTaskCapacityMinutes)}</dd></div>
        </dl>
      </section> : <><p className="life-plan-meta">暂无时间明细，Orchestrate 完成后可查看。</p>{todayTasks}</>}
  </div>;
}
