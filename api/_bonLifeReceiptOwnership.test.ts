import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { initializeTursoSchema } from './_tursoSchema.js';
import { createTursoKv } from './_tursoKv.js';
import { ACK_BONLIFE_PENDING } from './_bonfitBind.js';
import { verifiedTodoReceipt } from './_bonLifeReceiptProof.js';
import type { ActionPreview } from './_bonLifeAgent.js';

let client: Client;
const now = Date.parse('2027-01-04T00:00:00.000Z');
const binding = { bindingId: 'ownership-binding', bonAccountId: 'a1'.repeat(16), status: 'active', authVersion: 1, modules: ['done'], writeModules: ['done'] };
const proof = { taskId: 'T', projectId: 'p2', projectName: '清单2', title: '修改六例', date: '2027-01-04', startDate: '2027-01-04T09:00:00+0800', dueDate: '2027-01-04T10:00:00+0800', startMs: Date.parse('2027-01-04T01:00:00Z'), dueMs: Date.parse('2027-01-04T02:00:00Z'), timeZone: 'Asia/Shanghai', isAllDay: false };
const target = { startMs: proof.startMs, dueMs: proof.dueMs, timeZone: 'Asia/Shanghai', isAllDay: false, date: '2027-01-04' };
const original: ActionPreview = {
  previewId: 'todo-ownership', kind: 'action', subject: 'synthetic', appuin: '3330000001', wxUin: '100000000000000042', bonAccountId: binding.bonAccountId,
  bindingId: binding.bindingId, authVersion: 1, module: 'done', action: 'update', target: { projectId: 'p2', projectName: '清单2' },
  changes: { taskId: 'T', title: '修改六例', date: null, expectedUpdate: target, receiptProof: proof },
  before: { taskId: 'T', projectId: 'p2', projectName: '清单2', title: '重名', date: '2027-01-04' }, after: { taskId: 'T', projectId: 'p2', projectName: '清单2', title: '修改六例', date: '2027-01-04' },
  external: {}, connectionId: '', status: 'done', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
  expiresAt: now + 100000, retainUntil: now + 600000, result: proof,
};

beforeEach(async () => {
  client = createClient({ url: 'file::memory:' });
  await initializeTursoSchema(client);
});
afterEach(() => client.close());

describe('收讫原对象归属反例', () => {
  it('S/p1 替换 T/p2、错任务、错目标、缺字段均拒绝且不清号', async () => {
    for (const [label, mutation] of [
      ['wrong-list', { projectId: 'p1', projectName: '清单1' }],
      ['wrong-task', { taskId: 'S' }],
      ['wrong-slot', { startMs: proof.startMs + 60000 }],
      ['wrong-timezone', { timeZone: 'UTC' }],
      ['wrong-all-day', { isAllDay: true }],
      ['missing-field', { taskId: undefined }],
    ] as const) {
      const result = { ...proof, ...mutation };
      const preview = { ...original, result } as ActionPreview;
      expect(verifiedTodoReceipt(preview), label).toBe(false);
      const kv = createTursoKv(client);
      await kv.set('binding', binding);
      await kv.set('preview', preview);
      await kv.hset('index', { [original.previewId]: { previewId: original.previewId, module: 'done', action: 'update', retainUntil: original.retainUntil } });
      const ack = await kv.eval(ACK_BONLIFE_PENDING, ['index', 'binding', 'preview', 'receipt'], [binding.bindingId, binding.bonAccountId, '1', original.previewId, String(now), 'scope', '600']);
      expect(ack, label).toBe(0);
      expect(await kv.hget('index', original.previewId), label).not.toBeNull();
    }
  });

  it('原 T/p2 可收讫；新增错上游任务号拒绝；眼睛不参与本反例', async () => {
    expect(verifiedTodoReceipt(original)).toBe(true);
    const added = { ...original, action: 'add', changes: { title: '新增六例', date: '2027-01-04', receiptProof: { ...proof, taskId: 'new-1', title: '新增六例' } }, result: { ...proof, taskId: 'new-1', title: '新增六例' } } as ActionPreview;
    expect(verifiedTodoReceipt(added)).toBe(true);
    expect(verifiedTodoReceipt({ ...added, result: { ...added.result!, taskId: 'S' } } as ActionPreview)).toBe(false);
  });
});
