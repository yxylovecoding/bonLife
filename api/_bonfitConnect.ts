import { authenticateAccount, registerAccount, type BoundAccount } from './_auth.js';
import { canonicalWxUin, consumeBindCode, isBonAccountId, issueBindCode, wxBindKey, type WxBinding } from './_bonfitBind.js';
import { kv } from './_storage.js';

const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;
const LABEL_PREFIX = 'auth:wx-bind-label:v1:';
const HOSTED_LABEL = '微信托管账号';

export type ConnectResult =
  | { status: 'connected'; account: string; loginAccount?: BoundAccount }
  | { status: 'invalid' }
  | { status: 'incomplete' }
  | { status: 'rejected' };

function maskUsername(username: string) {
  if (username.length <= 2) return `${username.slice(0, 1)}*`;
  return `${username.slice(0, 1)}***${username.slice(-1)}`;
}

async function labelOf(wxUin: string) {
  const label = await kv.get<string>(`${LABEL_PREFIX}${wxUin}`);
  return typeof label === 'string' && label ? label : '已连接';
}

async function activeBinding(wxUin: string) {
  const binding = await kv.get<WxBinding>(wxBindKey(wxUin));
  if (!binding || binding.status !== 'active' || !isBonAccountId(binding.bonAccountId)) return null;
  return binding;
}

async function bindAccount(wxUin: string, bonAccountId: string, label: string): Promise<ConnectResult> {
  const issued = await issueBindCode(bonAccountId);
  const consumed = await consumeBindCode(wxUin, issued.code);
  if (consumed === 'conflict') return { status: 'connected', account: await labelOf(wxUin) };
  if (consumed !== 'bound') throw new Error('绑定存储失败');
  await kv.set(`${LABEL_PREFIX}${wxUin}`, label);
  return { status: 'connected', account: label };
}

export async function connectionStatus(wxUin: string): Promise<{ connected: false } | { connected: true; account: string }> {
  const uin = canonicalWxUin(wxUin);
  if (!uin) return { connected: false };
  const binding = await activeBinding(uin);
  if (!binding) return { connected: false };
  return { connected: true, account: await labelOf(uin) };
}

export async function connectHosted(wxUin: string): Promise<ConnectResult> {
  const uin = canonicalWxUin(wxUin);
  if (!uin) return { status: 'invalid' };
  if (await activeBinding(uin)) {
    const existing = await authenticateAccount(uin, uin);
    return { status: 'connected', account: await labelOf(uin), loginAccount: existing ?? undefined };
  }
  const created = await registerAccount(uin, uin) ?? await authenticateAccount(uin, uin);
  if (!created?.accountId) throw new Error('托管账号没有建成');
  const bound = await bindAccount(uin, created.accountId, HOSTED_LABEL);
  return { ...bound, loginAccount: created };
}

export async function connectLogin(wxUin: string, username: string, password: string): Promise<ConnectResult> {
  const uin = canonicalWxUin(wxUin);
  if (!uin) return { status: 'invalid' };
  if (!USERNAME_PATTERN.test(username) || password.length < 6 || password.length > 128) return { status: 'incomplete' };
  if (await activeBinding(uin)) return { status: 'connected', account: await labelOf(uin) };
  const account = await authenticateAccount(username, password);
  if (!account) return { status: 'rejected' };
  return bindAccount(uin, account.accountId, maskUsername(username));
}
