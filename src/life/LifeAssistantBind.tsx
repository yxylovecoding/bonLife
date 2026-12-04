import { useState } from 'react';
import { accountFetch } from '../utils/authClient';

const CODE = /^[a-f0-9]{32}$/;
const LEAK = /[a-f0-9]{32}/i;

export function bindCodeMinutes(expiresAt: string, now = Date.now()): number {
  const remaining = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  return Math.ceil(remaining / 60_000);
}

export function bindCodeStatus(code: string, expiresAt: string, now = Date.now()): string {
  const minutes = bindCodeMinutes(expiresAt, now);
  const timing = minutes > 0 ? `${minutes} 分钟内有效，只能使用一次` : '绑定码已过期，请重新生成';
  return `${timing}。对小助理说：绑定 BonFit，后面跟上绑定码 ${code}。绑定后使用正式账号的数据，游客记录不会自动带过去。`;
}

export async function requestBindCode(fetchImpl: typeof accountFetch = accountFetch): Promise<{ code: string; expiresAt: string }> {
  const response = await fetchImpl('/api/bonfit-bind', {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'issue' }),
  });
  const body = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  }) as { code?: unknown; expiresAt?: unknown; error?: unknown } | null;
  const code = typeof body?.code === 'string' ? body.code : '';
  const expiresAt = typeof body?.expiresAt === 'string' ? body.expiresAt : '';
  if (!response.ok || !CODE.test(code) || !Number.isFinite(Date.parse(expiresAt))) {
    const message = typeof body?.error === 'string' ? body.error : '';
    throw new Error(message && !LEAK.test(message) ? message : '绑定码暂时发不出来，请重试');
  }
  return { code, expiresAt };
}

export default function LifeAssistantBind() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [issued, setIssued] = useState<{ code: string; expiresAt: string } | null>(null);
  async function issue() {
    if (busy) return;
    setBusy(true); setError('');
    try { setIssued(await requestBindCode()); }
    catch (cause) {
      setIssued(null);
      setError(cause instanceof Error && !LEAK.test(cause.message) ? cause.message : '绑定码暂时发不出来，请重试');
    } finally { setBusy(false); }
  }
  const status = issued ? bindCodeStatus(issued.code, issued.expiresAt) : '';
  const codeAt = issued ? status.indexOf(issued.code) : -1;
  return <section className="life-assistant-bind" aria-label="连接小助理">
    <button type="button" disabled={busy} onClick={() => void issue()}>{busy ? '生成中…' : issued ? '重新生成绑定码' : '生成绑定码'}</button>
    {issued && codeAt >= 0
      ? <p role="status">{status.slice(0, codeAt)}<code>{issued.code}</code>{status.slice(codeAt + issued.code.length)}</p>
      : <p>登录后可生成一个 10 分钟、一次性的绑定码，发给小助理完成绑定。密码只留在这个网页。</p>}
    {error && <p role="alert" className="life-error">{error}</p>}
  </section>;
}
