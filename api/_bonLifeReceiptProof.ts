import type { ActionPreview } from './_bonLifeAgent.js';

export function verifiedTodoReceipt(preview: ActionPreview): boolean {
  const result = preview.result ?? {};
  if (preview.module !== 'done') return false;
  if (preview.action === 'delete') return result.deleted === true;
  if (preview.action !== 'add' && preview.action !== 'update') return false;
  const expected = preview.changes.receiptProof as Record<string, unknown> | undefined;
  if (!expected || result.deleted === true || expected.deleted === true) return false;
  for (const key of ['taskId', 'projectId', 'projectName', 'title', 'date']) {
    if (expected[key] !== result[key]) return false;
  }
  if (preview.action === 'add') {
    return result.title === preview.changes.title && result.date === preview.changes.date
      && result.projectId === preview.target.projectId && result.projectName === preview.target.projectName
      && (preview.changes.date === null ? (result.startDate === null || result.startDate === undefined)
        && (result.dueDate === null || result.dueDate === undefined)
        : typeof result.startDate === 'string' && typeof result.dueDate === 'string')
      && typeof result.timeZone === 'string' && typeof result.isAllDay === 'boolean';
  }
  const target = preview.changes.expectedUpdate as Record<string, unknown> | undefined;
  if (result.taskId !== preview.changes.taskId || result.title !== preview.changes.title
    || result.timeZone !== target?.timeZone || result.isAllDay !== target?.isAllDay) return false;
  for (const [ms, text] of [['startMs', 'startDate'], ['dueMs', 'dueDate']] as const) {
    if (target?.[ms] === null || target?.[ms] === undefined) {
      if (result[text] !== null && result[text] !== undefined) return false;
    } else if (typeof result[text] !== 'string' || result[ms] !== target[ms] || expected[ms] !== target[ms]) return false;
  }
  return true;
}
