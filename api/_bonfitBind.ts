import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { kv } from './_storage.js';

// 绑定记录和登录账号一样走未分账号的 KV。业务数据才加 account:{id}: 前缀。
export const BIND_CODE_TTL_SECONDS = 600;
const UINT64_MAX = 18446744073709551615n;

export interface WxBinding {
  bindingId: string;
  bonAccountId: string;
  status: 'active' | 'revoked';
  boundAt: string;
  revokedAt: string | null;
  tool?: 'bonfit-legacy' | 'bonlife';
  modules?: string[];
  writeModules?: string[];
  authVersion?: number;
  accountLabel?: string;
}

export interface BindCodeRecord {
  bonAccountId: string;
  expiresAt: number;
  accountLabel?: string;
}

export const SITE_MODULES = ['log', 'fit', 'cal', 'well', 'done', 'orche', 'bills', 'clothes', 'cv'] as const;
// 五模块（运动/健康/账单/衣柜/生活记录）随全站绑定开放写权限；旧绑定的 writeModules 在绑定时冻结，不随之扩权。
export const SITE_WRITE_MODULES = ['done', 'orche', 'fit', 'well', 'bills', 'clothes', 'log'] as const;
export const SITE_SCOPE = { modules: [...SITE_MODULES], writeModules: [...SITE_WRITE_MODULES] };

export function bindingModules(binding: WxBinding | null): { modules: string[]; writeModules: string[] } {
  if (!binding || binding.status !== 'active') return { modules: [], writeModules: [] };
  if (!Array.isArray(binding.modules)) return { modules: ['fit'], writeModules: [] };
  return {
    modules: binding.modules.filter((item): item is string => typeof item === 'string'),
    writeModules: Array.isArray(binding.writeModules)
      ? binding.writeModules.filter((item): item is string => typeof item === 'string') : [],
  };
}

export function bindingAuthVersion(binding: WxBinding | null): number {
  return binding && Number.isInteger(binding.authVersion) && binding.authVersion! > 0 ? binding.authVersion! : 1;
}

export interface BindingSummary {
  bindingId: string;
  boundAt: string;
  status: 'active' | 'revoked';
  tool?: 'bonlife';
  accountLabel?: string;
  modules?: string[];
  writeModules?: string[];
}

export const CONSUME_BONFIT_BIND = `
local raw = redis.call('GET', KEYS[1])
if not raw or raw == '' then return {0, ''} end
local code = cjson.decode(raw)
if tonumber(code.expiresAt) <= tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1])
  return {-1, ''}
end
if code.bonAccountId ~= ARGV[2] then return {-2, ''} end
local currentRaw = redis.call('GET', KEYS[2])
local current = nil
if currentRaw and currentRaw ~= '' then current = cjson.decode(currentRaw) end
if current and current.status == 'active' then return {2, ''} end
local previous = ''
if current and current.bonAccountId then previous = current.bonAccountId end
if previous ~= ARGV[6] then return {3, ''} end
local next = cjson.decode(ARGV[3])
if next.bonAccountId ~= code.bonAccountId or next.status ~= 'active' or next.bindingId ~= ARGV[5] then return {-2, ''} end
redis.call('SET', KEYS[2], ARGV[3])
redis.call('HSET', KEYS[3], ARGV[4], ARGV[5])
if previous ~= '' and previous ~= next.bonAccountId and KEYS[4] ~= KEYS[3] then
  redis.call('HDEL', KEYS[4], ARGV[4])
end
redis.call('DEL', KEYS[1])
return {1, ARGV[3]}
`.trim();

export const REVOKE_BONFIT_BIND = `
local raw = redis.call('GET', KEYS[1])
if not raw or raw == '' then return {0, ''} end
local current = cjson.decode(raw)
if ARGV[1] == 'self' then
  if current.status ~= 'active' then return {2, ''} end
elseif ARGV[1] == 'account' then
  if current.bonAccountId ~= ARGV[2] or current.bindingId ~= ARGV[3] then return {0, ''} end
  if current.status ~= 'active' then return {2, raw} end
else
  return {-1, ''}
end
current.status = 'revoked'
current.revokedAt = ARGV[4]
current.authVersion = tonumber(current.authVersion or 1) + 1
local encoded = cjson.encode(current)
redis.call('SET', KEYS[1], encoded)
return {1, encoded}
`.trim();

export const CONSUME_SITE_BIND = `
local mode = ARGV[6]
if mode == 'code' then
  local raw = redis.call('GET', KEYS[1])
  if not raw or raw == '' then return {0, ''} end
  local code = cjson.decode(raw)
  if tonumber(code.expiresAt) <= tonumber(ARGV[1]) then
    redis.call('DEL', KEYS[1])
    return {-1, ''}
  end
  if code.bonAccountId ~= ARGV[2] then return {-2, ''} end
elseif mode == 'reuse' then
  local legacyRaw = redis.call('GET', KEYS[4])
  if not legacyRaw or legacyRaw == '' then return {-3, ''} end
  local legacy = cjson.decode(legacyRaw)
  if legacy.status ~= 'active' or legacy.bonAccountId ~= ARGV[2] or legacy.bindingId ~= ARGV[7] then return {-3, ''} end
else
  return {-4, ''}
end
local currentRaw = redis.call('GET', KEYS[2])
if currentRaw and currentRaw ~= '' then
  local current = cjson.decode(currentRaw)
  if current.status == 'active' then return {2, ''} end
end
local next = cjson.decode(ARGV[3])
if next.bonAccountId ~= ARGV[2] or next.status ~= 'active' or next.bindingId ~= ARGV[5] then return {-2, ''} end
redis.call('SET', KEYS[2], ARGV[3])
redis.call('HSET', KEYS[3], ARGV[4], ARGV[5])
if mode == 'code' then redis.call('DEL', KEYS[1]) end
return {1, ARGV[3]}
`.trim();

export const UPDATE_BONLIFE_PREVIEW = `
local raw = redis.call('GET', KEYS[1])
if not raw or raw == '' then return {0, ''} end
local pttl = redis.call('PTTL', KEYS[1])
local function save(rec)
  local enc = cjson.encode(rec)
  if pttl and pttl > 0 then
    redis.call('SET', KEYS[1], enc, 'PX', pttl)
  else
    redis.call('SET', KEYS[1], enc)
  end
  return enc
end
local rec = cjson.decode(raw)
local mode = ARGV[1]
if mode == 'claim' then
  if rec.status ~= 'pending' then return {2, raw} end
  if tonumber(rec.expiresAt) <= tonumber(ARGV[2]) then
    rec.status = 'expired'
    rec.updatedAt = ARGV[3]
    return {3, save(rec)}
  end
  local braw = redis.call('GET', KEYS[2])
  if not braw or braw == '' then return {4, raw} end
  local b = cjson.decode(braw)
  if b.status ~= 'active' or b.bindingId ~= ARGV[4] or tonumber(b.authVersion or 1) ~= tonumber(ARGV[5]) then return {4, raw} end
  if rec.bindingId ~= ARGV[4] then return {4, raw} end
  rec.status = 'committing'
  rec.updatedAt = ARGV[3]
  return {1, save(rec)}
elseif mode == 'finish' then
  if rec.status ~= 'committing' then return {2, raw} end
  rec.status = ARGV[6]
  rec.updatedAt = ARGV[3]
  if ARGV[7] ~= '' then rec.result = cjson.decode(ARGV[7]) end
  return {1, save(rec)}
elseif mode == 'cancel' then
  if rec.status == 'cancelled' then return {1, raw} end
  if rec.status ~= 'pending' then return {2, raw} end
  rec.status = 'cancelled'
  rec.updatedAt = ARGV[3]
  return {1, save(rec)}
end
return {-1, ''}
`.trim();

export function isBonAccountId(value: unknown): value is string {
  return value === 'legacy' || (typeof value === 'string' && /^[a-f0-9]{32}$/.test(value));
}

export function canonicalWxUin(value: string): string | null {
  if (!/^[1-9]\d{0,19}$/.test(value)) return null;
  const uin = BigInt(value);
  if (uin <= 0n || uin > UINT64_MAX) return null;
  return uin.toString();
}

// 仅用于已验证的小工具请求或账号端撤销。普通登录和小助理仍只接受数字微信号。
export function bindingSubject(value: string): string | null {
  const parts = /^mt:([1-9]\d{0,9}):([1-9]\d{0,19})$/.exec(value);
  if (!parts) return canonicalWxUin(value);
  return Number(parts[1]) <= 0xffffffff && canonicalWxUin(parts[2]) ? value : null;
}

// 单人旧码、通用小工具码和小助理码分别存放。通用码只在第一次兑换时绑定到已验证的工具和微信。

export function bindCodeKey(code: string, miniToolUin?: string) {
  if (miniToolUin === 'approved-tool') {
    return 'auth:mt-bind-code:v2:' + createHash('sha256').update(code).digest('hex');
  }
  if (miniToolUin !== undefined) {
    if (!canonicalWxUin(miniToolUin)) throw new Error('目标微信无效');
    return 'auth:mt-bind-code:v1:' + createHash('sha256').update(miniToolUin + ':' + code).digest('hex');
  }
  return `auth:bind-code:v1:${createHash('sha256').update(code).digest('hex')}`;
}

export function wxBindKey(wxUin: string) {
  return `auth:wx-bind:v1:${wxUin}`;
}

export function accountBindKey(accountId: string) {
  return `auth:wx-bind-by-account:v1:${accountId}`;
}

// 全站码独立版本键，旧 v1/v2 码不能兑换全站授权。
export function siteBindCodeKey(code: string) {
  return 'auth:mt-bind-code:v3:' + createHash('sha256').update(code).digest('hex');
}

export function bonlifePreviewKey(id: string) {
  return `auth:bonlife-preview:v1:${id}`;
}

export async function issueSiteBindCode(bonAccountId: string, accountLabel: string, now = Date.now()) {
  if (!isBonAccountId(bonAccountId)) throw new Error('绑定账号无效');
  const expiresAt = now + BIND_CODE_TTL_SECONDS * 1000;
  for (let attempt = 0; attempt < 2; attempt++) {
    const code = randomBytes(16).toString('hex');
    const record: BindCodeRecord = { bonAccountId, expiresAt, accountLabel };
    const saved = await kv.set(siteBindCodeKey(code), record, { nx: true, ex: BIND_CODE_TTL_SECONDS });
    if (saved) return { code, expiresAt: new Date(expiresAt).toISOString() };
  }
  throw new Error('绑定码冲突');
}

export async function readSiteBindCode(code: string, now = Date.now()): Promise<BindCodeRecord | null> {
  if (!/^[a-f0-9]{32}$/.test(code)) return null;
  const record = await kv.get<BindCodeRecord>(siteBindCodeKey(code));
  if (!record || !isBonAccountId(record.bonAccountId) || !Number.isFinite(record.expiresAt)) return null;
  if (record.expiresAt <= now) {
    await kv.del(siteBindCodeKey(code));
    return null;
  }
  return record;
}

function resultCode(value: unknown): number {
  const code = Array.isArray(value) ? Number(value[0]) : Number.NaN;
  if (!Number.isInteger(code)) throw new Error('绑定存储失败');
  return code;
}

export async function issueBindCode(bonAccountId: string, now = Date.now(), miniToolUin?: string) {
  if (!isBonAccountId(bonAccountId)) throw new Error('绑定账号无效');
  const expiresAt = now + BIND_CODE_TTL_SECONDS * 1000;
  for (let attempt = 0; attempt < 2; attempt++) {
    const code = randomBytes(16).toString('hex');
    const saved = await kv.set(bindCodeKey(code, miniToolUin), { bonAccountId, expiresAt } satisfies BindCodeRecord, { nx: true, ex: BIND_CODE_TTL_SECONDS });
    if (saved) return { code, expiresAt: new Date(expiresAt).toISOString() };
  }
  throw new Error('绑定码冲突');
}

async function readCode(code: string, now: number, miniToolUin?: string): Promise<BindCodeRecord | null> {
  if (!/^[a-f0-9]{32}$/.test(code)) return null;
  const record = await kv.get<BindCodeRecord>(bindCodeKey(code, miniToolUin));
  if (!record || !isBonAccountId(record.bonAccountId) || !Number.isFinite(record.expiresAt)) return null;
  if (record.expiresAt <= now) {
    await kv.del(bindCodeKey(code, miniToolUin));
    return null;
  }
  return record;
}

export async function bindCodeAccount(code: string, now = Date.now()): Promise<string | null> {
  return (await readCode(code, now))?.bonAccountId ?? null;
}

export async function consumeBindCode(wxUin: string, code: string, now = Date.now(), scope: 'agent' | 'minitool' | 'approved-tool' = 'agent'): Promise<'bound' | 'invalid' | 'conflict'> {
  const scoped = scope === 'approved-tool';
  const uin = scoped ? bindingSubject(wxUin) : canonicalWxUin(wxUin);
  if (!uin || (scoped && !uin.startsWith('mt:'))) return 'invalid';
  const miniToolUin = scoped ? 'approved-tool' : scope === 'minitool' ? uin : undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const record = await readCode(code, now, miniToolUin);
    if (!record) return 'invalid';
    const current = await kv.get<WxBinding>(wxBindKey(uin));
    const previous = current && isBonAccountId(current.bonAccountId) ? current.bonAccountId : '';
    const binding: WxBinding = {
      bindingId: randomUUID(), bonAccountId: record.bonAccountId, status: 'active',
      boundAt: new Date(now).toISOString(), revokedAt: null,
    };
    const outcome = resultCode(await kv.eval(CONSUME_BONFIT_BIND, [
      bindCodeKey(code, miniToolUin), wxBindKey(uin), accountBindKey(record.bonAccountId),
      accountBindKey(previous || record.bonAccountId),
    ], [String(now), record.bonAccountId, JSON.stringify(binding), uin, binding.bindingId, previous]));
    if (outcome === 3) continue;
    if (outcome === 1) return 'bound';
    if (outcome === 2) return 'conflict';
    return 'invalid';
  }
  throw new Error('绑定冲突');
}

async function revoke(wxUin: string, mode: 'self' | 'account', accountId: string, bindingId: string, revokedAt: string) {
  const uin = mode === 'account' ? bindingSubject(wxUin) : canonicalWxUin(wxUin);
  if (!uin) return 0;
  return resultCode(await kv.eval(REVOKE_BONFIT_BIND, [wxBindKey(uin)], [mode, accountId, bindingId, revokedAt]));
}

export async function revokeSelfBinding(wxUin: string, now = Date.now()): Promise<'revoked' | 'missing'> {
  const code = await revoke(wxUin, 'self', '', '', new Date(now).toISOString());
  if (code === 1) return 'revoked';
  if (code === 0 || code === 2) return 'missing';
  throw new Error('绑定存储失败');
}

export async function revokeAccountBinding(bonAccountId: string, bindingId: string, now = Date.now()): Promise<'revoked' | 'missing'> {
  if (!isBonAccountId(bonAccountId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bindingId)) return 'missing';
  const index = await kv.hgetall<Record<string, string>>(accountBindKey(bonAccountId));
  const wxUin = Object.entries(index ?? {}).find(([, id]) => id === bindingId)?.[0];
  if (!wxUin) return 'missing';
  const code = await revoke(wxUin, 'account', bonAccountId, bindingId, new Date(now).toISOString());
  if (code === 1 || code === 2) return 'revoked';
  if (code === 0) return 'missing';
  throw new Error('绑定存储失败');
}

export async function listBindings(bonAccountId: string): Promise<BindingSummary[]> {
  if (!isBonAccountId(bonAccountId)) return [];
  const index = await kv.hgetall<Record<string, string>>(accountBindKey(bonAccountId));
  const entries = Object.entries(index ?? {});
  if (!entries.length) return [];
  const records = await kv.mget<Array<WxBinding | null>>(...entries.map(([uin]) => wxBindKey(uin)));
  const rows: BindingSummary[] = [];
  entries.forEach(([, bindingId], position) => {
    const record = records[position];
    if (!record || record.bonAccountId !== bonAccountId || record.bindingId !== bindingId) return;
    if (record.status !== 'active' && record.status !== 'revoked') return;
    const summary: BindingSummary = { bindingId: record.bindingId, boundAt: record.boundAt, status: record.status };
    // Site bindings expose their authorization target/scope to the web list; legacy
    // BonFit summaries stay unchanged and never expose a WeChat uin.
    if (record.tool === 'bonlife') {
      summary.tool = 'bonlife';
      if (typeof record.accountLabel === 'string' && record.accountLabel) summary.accountLabel = record.accountLabel;
      if (Array.isArray(record.modules)) summary.modules = record.modules.filter((item): item is string => typeof item === 'string');
      if (Array.isArray(record.writeModules)) summary.writeModules = record.writeModules.filter((item): item is string => typeof item === 'string');
    }
    rows.push(summary);
  });
  return rows.sort((left, right) => left.boundAt < right.boundAt ? -1 : left.boundAt > right.boundAt ? 1 : 0);
}
