import { randomUUID } from 'node:crypto';
import { accountBindKey, bindingSubject, isBonAccountId, wxBindKey, type WxBinding } from './_bonfitBind.js';
import { kv } from './_storage.js';

// 小工具写授权独立于绑定和读密钥：按精确 mt:<appuin>:<wxUin> 记录 bindingId、
// 授权范围、授权版本和撤销状态。旧读权限和旧签名用途不会自动获得写权限。
export const MINITOOL_WRITE_SCOPE = 'day-edit-v1';

export interface BonfitWriteGrant {
  subject: string;
  bindingId: string;
  accountId: string;
  scope: typeof MINITOOL_WRITE_SCOPE;
  version: string;
  grantedAt: string;
  revokedAt: string | null;
}

export interface MiniToolWriteAuth {
  subject: string;
  binding: WxBinding;
  grantVersion: string;
}

export type MiniToolWriteDecision =
  | { status: 'ok'; auth: MiniToolWriteAuth }
  | { status: 'unbound' }
  | { status: 'readonly' };

export function writeGrantKey(subject: string) {
  return `auth:bonfit-write-grant:v1:${subject}`;
}

// 服务端统一的 BonFit 运动日编辑资格：只允许旧版 BonFit 小工具绑定；
// 全站 BonLife 绑定（含旧版本创建的）即使已有误授记录或环境白名单也必须保持只读。
export function isMiniToolWriteEligible(binding: WxBinding | null | undefined): binding is WxBinding {
  return Boolean(binding && binding.status === 'active'
    && (binding.tool === undefined || binding.tool === 'bonfit-legacy'));
}

function envWriteSubject(subject: string) {
  const raw = process.env.BONFIT_MINITOOL_WRITE_SUBJECTS?.trim() ?? '';
  if (!raw) return false;
  const wanted = bindingSubject(subject);
  if (!wanted || !wanted.startsWith('mt:')) return false;
  return raw.split(',').some(item => {
    const candidate = bindingSubject(item.trim());
    return candidate === wanted && candidate.startsWith('mt:');
  });
}

export async function readWriteGrant(subject: string): Promise<BonfitWriteGrant | null> {
  const grant = await kv.get<BonfitWriteGrant>(writeGrantKey(subject));
  return grant && typeof grant === 'object' ? grant : null;
}

function grantMatches(subject: string, binding: WxBinding, grant: BonfitWriteGrant) {
  return grant.subject === subject
    && grant.bindingId === binding.bindingId
    && grant.accountId === binding.bonAccountId
    && grant.scope === MINITOOL_WRITE_SCOPE
    && grant.revokedAt === null
    && typeof grant.version === 'string' && grant.version.length > 0;
}

export async function miniToolWriteDecision(subject: string): Promise<MiniToolWriteDecision> {
  const wanted = bindingSubject(subject);
  if (!wanted || !wanted.startsWith('mt:')) return { status: 'readonly' };
  const binding = await kv.get<WxBinding>(wxBindKey(wanted));
  if (!binding || binding.status !== 'active' || !isBonAccountId(binding.bonAccountId)) return { status: 'unbound' };
  if (!isMiniToolWriteEligible(binding)) return { status: 'readonly' };
  const grant = await readWriteGrant(wanted);
  if (grant) {
    return grantMatches(wanted, binding, grant)
      ? { status: 'ok', auth: { subject: wanted, binding, grantVersion: grant.version } }
      : { status: 'readonly' };
  }
  // 显式配置的精确主体白名单只作引导授权；写入过授权/撤销记录后以记录为准。
  if (envWriteSubject(wanted)) return { status: 'ok', auth: { subject: wanted, binding, grantVersion: 'env' } };
  return { status: 'readonly' };
}

async function subjectForBinding(accountId: string, bindingId: string) {
  const index = await kv.hgetall<Record<string, string>>(accountBindKey(accountId));
  return Object.entries(index ?? {}).find(([, id]) => id === bindingId)?.[0] ?? null;
}

export async function grantMiniToolWrite(accountId: string, bindingId: string, now = Date.now()): Promise<BonfitWriteGrant | null> {
  if (!isBonAccountId(accountId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bindingId)) return null;
  const subject = await subjectForBinding(accountId, bindingId);
  if (!subject || !subject.startsWith('mt:')) return null;
  const binding = await kv.get<WxBinding>(wxBindKey(subject));
  if (!binding || binding.status !== 'active' || binding.bonAccountId !== accountId || binding.bindingId !== bindingId) return null;
  if (!isMiniToolWriteEligible(binding)) return null;
  const grant: BonfitWriteGrant = {
    subject, bindingId, accountId, scope: MINITOOL_WRITE_SCOPE,
    version: randomUUID(), grantedAt: new Date(now).toISOString(), revokedAt: null,
  };
  await kv.set(writeGrantKey(subject), grant);
  return grant;
}

export async function revokeMiniToolWrite(accountId: string, bindingId: string, now = Date.now()): Promise<'revoked' | 'missing'> {
  if (!isBonAccountId(accountId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bindingId)) return 'missing';
  const subject = await subjectForBinding(accountId, bindingId);
  if (!subject) return 'missing';
  const grant = await readWriteGrant(subject);
  if (!grant || grant.accountId !== accountId || grant.bindingId !== bindingId) return 'missing';
  if (grant.revokedAt) return 'revoked';
  await kv.set(writeGrantKey(subject), { ...grant, version: randomUUID(), revokedAt: new Date(now).toISOString() });
  return 'revoked';
}

export interface BindingWriteStatus {
  applicable: boolean;
  authorized: boolean;
  scope: string;
  version?: string;
  grantedAt?: string;
  revokedAt?: string | null;
}

// 网页授权开关使用：列出当前账号各绑定是否可开通 BonFit 小工具运动日编辑。
export async function bindingWriteStatuses(accountId: string): Promise<Record<string, BindingWriteStatus>> {
  if (!isBonAccountId(accountId)) return {};
  const index = await kv.hgetall<Record<string, string>>(accountBindKey(accountId));
  const entries = Object.entries(index ?? {});
  const rows: Record<string, BindingWriteStatus> = {};
  for (const [subject, bindingId] of entries) {
    if (!subject.startsWith('mt:')) {
      rows[bindingId] = { applicable: false, authorized: false, scope: MINITOOL_WRITE_SCOPE };
      continue;
    }
    const binding = await kv.get<WxBinding>(wxBindKey(subject));
    if (!binding || binding.status !== 'active' || binding.bonAccountId !== accountId
        || binding.bindingId !== bindingId || !isMiniToolWriteEligible(binding)) {
      rows[bindingId] = { applicable: false, authorized: false, scope: MINITOOL_WRITE_SCOPE };
      continue;
    }
    const grant = await readWriteGrant(subject);
    const authorized = grant ? grantMatches(subject, binding, grant) : envWriteSubject(subject);
    rows[bindingId] = {
      applicable: true, authorized, scope: MINITOOL_WRITE_SCOPE,
      ...(grant ? { version: grant.version, grantedAt: grant.grantedAt, revokedAt: grant.revokedAt } : {}),
    };
  }
  return rows;
}
