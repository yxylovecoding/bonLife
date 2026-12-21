import { randomBytes } from 'node:crypto';
import { authenticateAccount, type BoundAccount } from './_auth.js';
import { bindCodeAccount, bindingSubject, canonicalWxUin, consumeBindCode, isBonAccountId, issueBindCode, revokeSelfBinding, wxBindKey, type WxBinding } from './_bonfitBind.js';
import { kv } from './_storage.js';

const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;
const LABEL_PREFIX = 'auth:wx-bind-label:v1:';
const GUEST_LABEL = '游客账号';
const FORMAL_LABEL = '正式账号';
const guestKey = (wxUin: string) => `auth:wx-guest:v1:${wxUin}`;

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
  const uin = bindingSubject(wxUin);
  if (!uin) return { connected: false };
  const binding = await activeBinding(uin);
  if (!binding) return { connected: false };
  return { connected: true, account: await labelOf(uin) };
}

export async function ensureGuestAccount(wxUin: string): Promise<'ready' | 'invalid'> {
  const uin = canonicalWxUin(wxUin);
  if (!uin) return 'invalid';
  if (await activeBinding(uin)) return 'ready';
  const accountId = randomBytes(16).toString('hex');
  const created = await kv.set(guestKey(uin), accountId, { nx: true });
  const id = created ? accountId : await kv.get<string>(guestKey(uin));
  if (typeof id !== 'string' || !isBonAccountId(id)) throw new Error('游客账号没有建成');
  if (await activeBinding(uin)) return 'ready';
  const consumed = await consumeBindCode(uin, (await issueBindCode(id)).code);
  if (consumed !== 'bound' && consumed !== 'conflict') throw new Error('游客账号没有绑上');
  if (consumed === 'bound') await kv.set(`${LABEL_PREFIX}${uin}`, GUEST_LABEL);
  return 'ready';
}

export async function connectHosted(wxUin: string): Promise<ConnectResult> {
  const uin = canonicalWxUin(wxUin);
  if (!uin) return { status: 'invalid' };
  if ((await ensureGuestAccount(uin)) !== 'ready') return { status: 'invalid' };
  return { status: 'connected', account: await labelOf(uin) };
}

export async function adoptBindCode(wxUin: string, code: string): Promise<'bound' | 'switched' | 'invalid' | 'conflict'> {
  const uin = canonicalWxUin(wxUin);
  if (!uin || !/^[a-f0-9]{32}$/.test(code)) return 'invalid';
  const binding = await activeBinding(uin);
  const guestId = await kv.get<string>(guestKey(uin));
  const fromGuest = Boolean(binding && typeof guestId === 'string' && binding.bonAccountId === guestId);
  if (binding && !fromGuest) return 'conflict';
  if (!fromGuest || typeof guestId !== 'string') {
    const consumed = await consumeBindCode(uin, code);
    if (consumed !== 'bound') return consumed;
    await kv.set(`${LABEL_PREFIX}${uin}`, FORMAL_LABEL);
    return 'bound';
  }
  const target = await bindCodeAccount(code);
  if (!target || target === guestId) return 'invalid';
  if ((await revokeSelfBinding(uin)) !== 'revoked') return 'conflict';
  const consumed = await consumeBindCode(uin, code);
  if (consumed !== 'bound') {
    await bindAccount(uin, guestId, GUEST_LABEL);
    return consumed === 'conflict' ? 'conflict' : 'invalid';
  }
  await kv.del(guestKey(uin));
  await kv.set(`${LABEL_PREFIX}${uin}`, FORMAL_LABEL);
  return 'switched';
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
