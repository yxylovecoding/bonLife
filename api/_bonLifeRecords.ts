import { randomUUID } from 'node:crypto';
import { kv as accountKv } from './_accountKv.js';
import { authorizeAccountScope, runAccountRequest } from './_accountScope.js';

// 五模块（运动/健康/账单/衣柜/生活记录）的通用记录接口。
// 字段模型与独立前端 record-drafts.js 一致；查询直接返回，写入走预览→确认→回读。
// 记录存放在账号隔离 KV 的哈希里，确认写入用带版本核对的 Lua 脚本保证只写一次。

export const FIVE_MODULES = ['fit', 'well', 'bills', 'clothes', 'log'] as const;
export type FiveModule = (typeof FIVE_MODULES)[number];
export const OPERATIONS = ['add', 'update', 'delete'] as const;
export type Operation = (typeof OPERATIONS)[number];

interface FieldSpec { key: string; label: string; options?: string[]; number?: boolean; integer?: boolean }
interface ResourceSpec { label: string; fields: FieldSpec[] }
const f = (key: string, label: string, options?: string[], number?: boolean, integer?: boolean): FieldSpec =>
  ({ key, label, options, number, integer });

export const MODULE_RESOURCES: Record<FiveModule, Record<string, ResourceSpec>> = {
  fit: {
    project: { label: '运动项目', fields: [f('title', '名称')] },
    record: { label: '按日运动', fields: [f('project', '运动项目'), f('state', '状态', ['计划中', '已完成', '休息日'])] },
    plan: { label: '运动计划', fields: [f('project', '运动项目'), f('minutes', '分钟', undefined, true, true), f('text', '记录内容')] },
  },
  well: {
    body: { label: '身体指标', fields: [f('metric', '指标', ['体重', '体脂率', '腰围']), f('value', '数值', undefined, true)] },
    mood: { label: '心情', fields: [f('text', '记录内容')] },
    eyes: { label: '眼睛', fields: [f('text', '记录内容')] },
    symptom: { label: '症状', fields: [f('title', '名称'), f('text', '记录内容')] },
    care: { label: '护理', fields: [f('kind', '护理类型', ['皮肤', '眼部', '化妆']), f('text', '记录内容')] },
    cycle: { label: '周期', fields: [f('length', '周期天数', undefined, true, true), f('text', '记录内容')] },
  },
  bills: {
    transaction: { label: '收支', fields: [f('title', '名称'), f('direction', '收支类型', ['支出', '收入']), f('amount', '金额', undefined, true), f('category', '分类')] },
    budget: { label: '预算', fields: [f('title', '名称'), f('amount', '金额', undefined, true)] },
    balance: { label: '盘账', fields: [f('account', '账户'), f('amount', '金额', undefined, true)] },
    asset: { label: '资产与物品', fields: [f('title', '名称'), f('amount', '金额', undefined, true), f('text', '记录内容')] },
    wish: { label: '心愿', fields: [f('title', '名称'), f('amount', '金额', undefined, true), f('text', '记录内容')] },
    trip: { label: '出行费用', fields: [f('title', '名称'), f('basis', '费用类型', ['计划', '实际']), f('amount', '金额', undefined, true), f('text', '记录内容')] },
  },
  clothes: {
    item: { label: '单品', fields: [f('title', '名称'),
      f('category', '类别', ['文胸', '内衣', '上衣', '下装', '连衣裙', '外套', '鞋', '配饰']),
      f('color', '颜色', ['黑', '白', '灰', '米', '棕', '蓝', '绿', '红', '粉', '紫', '黄', '橙', '多色']),
      f('state', '状态', ['可穿', '待洗', '收起', '已丢弃'])] },
    outfit: { label: '选日穿搭', fields: [f('title', '名称'), f('items', '单品名称'), f('text', '记录内容')] },
  },
  log: {
    record: { label: '日记录', fields: [f('title', '名称'), f('text', '记录内容')] },
  },
};

export function isFiveModule(value: unknown): value is FiveModule {
  return typeof value === 'string' && (FIVE_MODULES as readonly string[]).includes(value);
}
export function resourceLabel(module: FiveModule, resource: string): string {
  return MODULE_RESOURCES[module]?.[resource]?.label ?? resource;
}
export function resourceSpec(module: FiveModule, resource: string): ResourceSpec | null {
  const mod = MODULE_RESOURCES[module];
  return mod && Object.prototype.hasOwnProperty.call(mod, resource) ? mod[resource] : null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/;
export function isRecordDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export interface ValidatedDraft {
  date: string;
  fields: Record<string, string>;
}
export type DraftValidation = { ok: true; draft: ValidatedDraft } | { ok: false; error: string };

function validateNumber(spec: FieldSpec, value: string): string | null {
  if (!/^\d+(?:\.\d{1,4})?$/.test(value) || !Number.isFinite(Number(value)) || Number(value) > 1e12) return '数值无效';
  if (spec.integer && (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 3660)) return '数值超出范围';
  return null;
}

// 校验规则与前端 record-drafts.js parseDraft 一致：字段为字符串、限长、无控制字符、
// 选项必须命中、数字格式受限；删除只带日期；修改/删除必须带目标编号；新增不得带目标编号。
export function validateDraft(module: FiveModule, resource: string, operation: Operation,
  values: unknown, targetId: unknown): DraftValidation {
  const spec = resourceSpec(module, resource);
  if (!spec) return { ok: false, error: '资源无效' };
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { ok: false, error: '记录内容无效' };
  const raw = values as Record<string, unknown>;
  const keys = Object.keys(raw);
  const allowed = ['date', ...spec.fields.map(item => item.key)];
  if (keys.some(key => !allowed.includes(key))) return { ok: false, error: '记录内容无效' };
  if (!isRecordDate(raw.date)) return { ok: false, error: '日期无效' };
  const draft: ValidatedDraft = { date: raw.date, fields: {} };
  if (operation === 'delete') {
    if (keys.some(key => key !== 'date')) return { ok: false, error: '删除只带日期' };
    if (typeof targetId !== 'string' || !targetId.trim()) return { ok: false, error: '请先选择原记录' };
    return { ok: true, draft };
  }
  if (operation === 'add') {
    if (targetId !== undefined) return { ok: false, error: '新增不接受目标编号' };
  } else {
    if (typeof targetId !== 'string' || !targetId.trim()) return { ok: false, error: '请先选择原记录' };
  }
  for (const item of spec.fields) {
    const input = raw[item.key];
    if (typeof input !== 'string' || input.length > 500 || CONTROL_RE.test(input)) return { ok: false, error: `${item.label}无效` };
    const value = input.trim();
    if (item.key !== 'text' && !value) return { ok: false, error: `${item.label}不能为空` };
    if (item.options && !item.options.includes(value)) return { ok: false, error: `${item.label}选项无效` };
    if (item.number) {
      const problem = validateNumber(item, value);
      if (problem) return { ok: false, error: `${item.label}${problem}` };
    }
    draft.fields[item.key] = value;
  }
  return { ok: true, draft };
}

export const recordStoreKey = (module: string, resource: string) => `bonlife:records:v1:${module}:${resource}`;

export interface StoredRecord {
  id: string; date: string; revision: string; createdAt: string; updatedAt: string;
  [key: string]: unknown;
}

// 写入用原子脚本在同一事务内完成版本核对与落库；确认只执行一次另由 ActionPreview 原子 claim 保证。

function decodeRecord(value: unknown): StoredRecord | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as StoredRecord;
  if (typeof value === 'string' && value) {
    try { return JSON.parse(value) as StoredRecord; } catch { return null; }
  }
  return null;
}

export async function readRecords(accountId: string, module: FiveModule, resource: string,
  date?: string): Promise<StoredRecord[]> {
  const stored = await runAccountRequest(() => {
    authorizeAccountScope(accountId);
    return accountKv.hgetall<Record<string, StoredRecord>>(recordStoreKey(module, resource));
  });
  const rows = Object.values(stored ?? {}).map(decodeRecord).filter((row): row is StoredRecord => Boolean(row));
  const filtered = date ? rows.filter(row => row.date === date) : rows;
  return filtered.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1
    : a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id)));
}

export async function findRecord(accountId: string, module: FiveModule, resource: string,
  recordId: string): Promise<StoredRecord | null> {
  const stored = await runAccountRequest(() => {
    authorizeAccountScope(accountId);
    return accountKv.hget<StoredRecord>(recordStoreKey(module, resource), recordId);
  });
  return decodeRecord(stored);
}

export interface RecordWriteResult {
  ok: boolean;
  conflict?: boolean;
  missing?: boolean;
  record?: StoredRecord | null;
}

// 版本核对与写入必须在同一事务内：分开做时两个并发改同一版本的请求会都通过核对、
// 后者覆盖前者。返回码：1 成功；0 新增遇已存在；-1 目标不存在；-2 版本冲突。
export const WRITE_BONLIFE_RECORD = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
local mode = ARGV[2]
if raw and raw ~= '' then
  local cur = cjson.decode(raw)
  if mode == 'add' then return {0, raw} end
  if (cur.revision or '') ~= ARGV[3] then return {-2, raw} end
  if mode == 'delete' then
    redis.call('HDEL', KEYS[1], ARGV[1])
    return {1, ''}
  end
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[4])
  return {1, ARGV[4]}
end
if mode == 'add' then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[4])
  return {1, ARGV[4]}
end
return {-1, ''}
`;

export async function writeRecord(accountId: string, module: FiveModule, resource: string,
  operation: Operation, recordId: string, baseRevision: string,
  nextRecord: StoredRecord | null): Promise<RecordWriteResult> {
  // 确认只执行一次由 ActionPreview 的原子 claim（已注册的 UPDATE_BONLIFE_PREVIEW）保证；
  // 这里版本核对与写入由 WRITE_BONLIFE_RECORD 在同一事务内完成：预览与确认之间记录被
  // 外部改动、或两个请求改同一版本并发时返回冲突，只能一个成功。
  return runAccountRequest(async () => {
    authorizeAccountScope(accountId);
    const key = recordStoreKey(module, resource);
    const encoded = nextRecord === null ? '' : JSON.stringify(nextRecord);
    const outcome = await accountKv.eval(WRITE_BONLIFE_RECORD, [key], [recordId, operation, baseRevision, encoded]);
    const code = Array.isArray(outcome) ? Number(outcome[0]) : Number.NaN;
    const payload = Array.isArray(outcome) ? outcome[1] : undefined;
    if (code === 1) return { ok: true, record: operation === 'delete' ? null : nextRecord };
    if (code === 0) return { ok: false, record: decodeRecord(payload) };
    if (code === -1) return { ok: false, missing: true };
    return { ok: false, conflict: true, record: decodeRecord(payload) };
  });
}

export function newRevision(): string {
  return randomUUID().replace(/-/g, '');
}

// 公开记录形态：去掉内部 revision/createdAt/updatedAt，只保留日期与业务字段。
export function publicRecord(record: StoredRecord | null, spec: ResourceSpec | null): Record<string, unknown> | null {
  if (!record) return null;
  const out: Record<string, unknown> = { id: record.id, date: record.date };
  for (const item of spec?.fields ?? []) out[item.key] = record[item.key] ?? '';
  return out;
}
