import { createHash } from 'node:crypto';

// D.1《本人确认与一次执行》第 2 步（TEA-14379 · 队长 01a2a1c3 分阶段审核通过 ·
// 军师方案附件 BonLife-D1-confirmation.md）：业务提交与旧授权升级的默认拒绝门禁。
// 在第 1 步宿主核查证实存在独立可信签发方之前，可信签发方注册表恒为空——
// 首次兑换全站码使用微信验签的 bindConfirm({id})，见 bonlifeBindConfirm。
// commit 与旧绑定升级（含旧别名 previewId）没有独立有效证明时统一拒绝：
// 不占用原预览、不消耗绑定码、不写授权与业务、不向异账号返回详情；
// 查询、预览、取消、原号查结果不受影响。新增签发方或改走网页确认须另交队长审核；
// 普通弹窗回调、文字同意、布尔字段、服务换票、预览返回的随机数都不能单独放行。

export interface PersonalConfirmationProof {
  /** 可信签发方标识——必须命中注册表；生产注册表恒空（默认拒绝）。 */
  issuer: string;
  /** 本次确认的操作：commit 或 bindConfirm。 */
  action: 'commit' | 'bindConfirm';
  /** 工具主体 mt:{appuin}:{wxUin}——绑定本人与当前会话的工具身份。 */
  subject: string;
  /** 服务端本次预览/操作单号。 */
  previewId: string;
  /** 预览快照完整内容哈希——只对应这一份服务端快照。 */
  contentHash: string;
  issuedAt: number;
  /** 期限不超过原预览到期时间。 */
  expiresAt: number;
}

const PROOF_FIELDS = ['issuer', 'action', 'subject', 'previewId', 'contentHash', 'issuedAt', 'expiresAt'] as const;

// 第 1 步宿主核查结论（2026-12-23，对 wxg-mp/mmbiz tea14379-a3a8b26d 只读实测）：
// - PA：mmbizwxamtpersonalagent/bonlife_intent.py:373–420 仅允许 query/addTodo/
//   previewOrche/draftRecord/clarify/unsupported，无提交意图；legacy_stream_bridge.py:443–446
//   将 BonLife 请求交受限解析器。
// - OpenAPI：mt_openapi_bonlife_protocol.cpp:1318 对 bindConfirm/commit/cancel/result 只收
//   单个合法 id；mmbizwxamtopenapi.proto InvokeOpenApiReq（:76 附近）无点击证明字段；
//   mt_openapi_bonlife_downstream.cpp:77–93 的签名是工具身份级（appuin 由微信写入签名正文、
//   客户端不能代填），mt_openapi_bonlife_source.cpp:39 的可信调用方按模块核验。
// → 现有宿主链路不存在受保护的确认控件与服务端可核验的确认结果，注册表因此恒空。
// D.1 首审修正：生产模块不提供任何注册入口——注册表为私有恒空且不可变；独立加载
// 本模块（任何环境、含 NODE_ENV=production）不产生注册函数、添加调用或可改注册表的
// 导出。运行代码保持不可注册、默认拒绝。测试签发移到测试替身（测试文件内 vi.mock
// 替换本模块的核验实现），生产模块不导出任何修改注册表的手段。
// 签发方名称加内容摘要不能证明本人点击——真实签发方须按 D.1 第 1 步独立核验存在
// 受保护的确认界面与服务端可核验的确认结果，不得靠填入名称开放。
const trustedIssuers: ReadonlySet<string> = new Set();

function canonicalJson(value: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) ordered[key] = value[key] ?? null;
  return JSON.stringify(ordered);
}

const BIND_FIELDS = ['previewId', 'subject', 'appuin', 'wxUin', 'bonAccountId', 'accountLabel',
  'modules', 'writeModules', 'mode', 'codeKey', 'legacyBindingId', 'createdAt', 'expiresAt'];
const ACTION_FIELDS = ['previewId', 'kind', 'subject', 'appuin', 'wxUin', 'bonAccountId', 'bindingId',
  'authVersion', 'module', 'action', 'target', 'changes', 'before', 'after', 'external',
  'connectionId', 'reserve', 'trialChanges', 'unfitted', 'canCommit', 'createdAt', 'expiresAt'];

/** 预览快照的完整展示内容哈希——签发方与验证方使用同一口径；易变字段（status/result 等）不入哈希。 */
export function previewContentHash(kind: 'bind' | 'action', record: object | null | undefined): string {
  const fields = kind === 'bind' ? BIND_FIELDS : ACTION_FIELDS;
  const source = (record ?? {}) as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of fields) picked[key] = source[key];
  return createHash('sha256').update(canonicalJson(picked)).digest('hex');
}

export function proofShapeIsValid(value: unknown): value is PersonalConfirmationProof {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== [...PROOF_FIELDS].sort().join(',')) return false;
  return typeof record.issuer === 'string' && record.issuer !== ''
    && (record.action === 'commit' || record.action === 'bindConfirm')
    && typeof record.subject === 'string' && record.subject !== ''
    && typeof record.previewId === 'string'
    && typeof record.contentHash === 'string' && /^[0-9a-f]{64}$/.test(record.contentHash)
    && typeof record.issuedAt === 'number' && Number.isFinite(record.issuedAt)
    && typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt);
}

export interface ConfirmationContext {
  action: 'commit' | 'bindConfirm';
  /** 调用方工具主体（含本人与会话）。 */
  subject: string;
  previewId: string;
  kind: 'bind' | 'action';
  /** 业务函数在验证点已读取的服务端预览快照（SitePreview/ActionPreview 等结构）。 */
  record: object | null;
  now: number;
}

export type ConfirmationRejection = 'ABSENT' | 'MALFORMED' | 'MISMATCH' | 'UNTRUSTED_ISSUER' | 'HASH' | 'EXPIRED' | 'CONSUMED';

/**
 * 独立有效证明的完整核验：结构 → 操作与归属匹配 → 签发方可信（注册表，生产恒空）→
 * 快照内容一致 → 未消费（status pending）→ 期限不超过原预览且未过。
 * 任一不满足即拒绝；拒绝原因只在服务端内部使用，响应不携带详情。
 */
export function verifyPersonalConfirmation(value: unknown, ctx: ConfirmationContext):
  { ok: true } | { ok: false; reason: ConfirmationRejection } {
  if (value === undefined || value === null) return { ok: false, reason: 'ABSENT' };
  if (!proofShapeIsValid(value)) return { ok: false, reason: 'MALFORMED' };
  if (value.action !== ctx.action || value.subject !== ctx.subject || value.previewId !== ctx.previewId) {
    return { ok: false, reason: 'MISMATCH' };
  }
  if (!trustedIssuers.has(value.issuer)) return { ok: false, reason: 'UNTRUSTED_ISSUER' };
  if (!ctx.record) return { ok: false, reason: 'MISMATCH' };
  const record = ctx.record as Record<string, unknown>;
  if (record.status !== 'pending') return { ok: false, reason: 'CONSUMED' };
  if (previewContentHash(ctx.kind, record) !== value.contentHash) return { ok: false, reason: 'HASH' };
  const previewExpiry = typeof record.expiresAt === 'number' ? record.expiresAt : Number.NaN;
  if (!(value.expiresAt > ctx.now) || !(value.expiresAt <= previewExpiry)) return { ok: false, reason: 'EXPIRED' };
  return { ok: true };
}