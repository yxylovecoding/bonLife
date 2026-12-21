import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { VercelRequest } from '@vercel/node';
import { canonicalWxUin } from './_bonfitBind.js';

export interface BonfitAgentCaller {
  wxUin: string;
}

export type BonfitAgentAuth =
  | { status: 'ok'; wxUin: string; readOnly?: true; miniTool?: true }
  | { status: 'unconfigured' }
  | { status: 'rejected' };

const HEADER = 'x-bonfit-identity';
const PREFIX = 'bonfit-agent-identity:v1\n';
const SKEW_SECONDS = 120;
const MIN_SECRET_LENGTH = 32;

function identitySecret() {
  const secret = process.env.BONFIT_AGENT_IDENTITY_SECRET?.trim() ?? '';
  return secret.length >= MIN_SECRET_LENGTH ? secret : '';
}

function canonicalJson(value: unknown): string | null {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : null;
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const encoded = canonicalJson(item);
      if (encoded === null) return null;
      parts.push(encoded);
    }
    return `[${parts.join(',')}]`;
  }
  if (!value || typeof value !== 'object') return null;
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const encoded = canonicalJson((value as Record<string, unknown>)[key]);
    if (encoded === null) return null;
    parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${parts.join(',')}}`;
}

function bodyBytes(body: unknown): Buffer | null {
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const encoded = canonicalJson(body);
  return encoded === null ? null : Buffer.from(encoded, 'utf8');
}

function mac(secret: string, payload: Buffer) {
  return createHmac('sha256', secret).update(PREFIX).update(payload).digest();
}

function sameBytes(left: Buffer, right: Buffer) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function headerValue(value: string | string[] | undefined) {
  return typeof value === 'string' ? value.trim() : '';
}

export function signBonfitIdentity(secret: string, wxUin: string, body: unknown, issuedAtSeconds: number): string | null {
  const key = secret.trim();
  const uin = canonicalWxUin(wxUin);
  const bytes = bodyBytes(body);
  if (key.length < MIN_SECRET_LENGTH || !uin || !bytes || !Number.isSafeInteger(issuedAtSeconds)) return null;
  const payload = Buffer.from(canonicalJson({
    b: createHash('sha256').update(bytes).digest('hex'),
    t: issuedAtSeconds,
    u: uin,
  })!, 'utf8');
  return `v1.${payload.toString('base64url')}.${mac(key, payload).toString('base64url')}`;
}

function verifyToken(secret: string, token: string, body: Buffer, nowSeconds: number): string | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || token.length > 512) return null;
  let payload: Buffer;
  let signature: Buffer;
  try {
    payload = Buffer.from(parts[1], 'base64url');
    signature = Buffer.from(parts[2], 'base64url');
  } catch {
    return null;
  }
  if (!payload.length || payload.length > 256 || signature.length !== 32 || !sameBytes(mac(secret, payload), signature)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).sort().join() !== 'b,t,u') return null;
  const again = canonicalJson(record);
  if (!again || !sameBytes(payload, Buffer.from(again, 'utf8'))) return null;
  if (typeof record.u !== 'string' || typeof record.b !== 'string' || !Number.isSafeInteger(record.t)) return null;
  if (Math.abs(nowSeconds - (record.t as number)) > SKEW_SECONDS) return null;
  const digest = createHash('sha256').update(body).digest('hex');
  if (!sameBytes(Buffer.from(record.b, 'utf8'), Buffer.from(digest, 'utf8'))) return null;
  const uin = canonicalWxUin(record.u);
  return uin === record.u ? uin : null;
}

// 仅微信 OpenAPI 持有通用小工具签名密钥，禁止复用个人读密钥或小助理的写密钥。
export function miniToolSecret() {
  const value = process.env.BONFIT_MINITOOL_SECRET?.trim() ?? '';
  return /^bfmt1_[a-f0-9]{64}$/.test(value) && value !== identitySecret() ? value : '';
}

// wx_uin 只来自验票后签下的服务身份。请求体、查询参数和 Cookie 不参与。
export async function authenticateBonfitAgent(req: VercelRequest, nowSeconds = Math.floor(Date.now() / 1000)): Promise<BonfitAgentAuth> {
  const secret = identitySecret();
  const reader = process.env.BONFIT_READONLY_SECRET?.trim() ?? '';
  const readerUin = canonicalWxUin(process.env.BONFIT_READONLY_WX_UIN?.trim() ?? '');
  const scoped = readerUin && /^bfro1_[a-f0-9]{64}$/.test(reader);
  if (secret && (secret === reader || secret.startsWith('bfro1_'))) return { status: 'unconfigured' };
  const tool = miniToolSecret();
  if (secret.startsWith('bfmt1_')) return { status: 'unconfigured' };
  if (!secret && !scoped && !tool) return { status: 'unconfigured' };
  const bytes = bodyBytes(req.body);
  const token = headerValue(req.headers[HEADER]);
  if (!bytes || !token) return { status: 'rejected' };
  const toolUin = tool && verifyToken(tool, token, bytes, nowSeconds);
  if (toolUin) return { status: 'ok', wxUin: toolUin, readOnly: true, miniTool: true };
  const wxUin = secret && verifyToken(secret, token, bytes, nowSeconds);
  if (wxUin) return { status: 'ok', wxUin };
  if (scoped && readerUin && verifyToken(reader, token, bytes, nowSeconds) === readerUin) {
    return { status: 'ok', wxUin: readerUin, readOnly: true };
  }
  return { status: 'rejected' };
}
