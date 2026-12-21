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
  return `${timing}。打开你要授权的微信小工具，点「连接账号」，粘贴 ${code} 后确认绑定。请勿把码发到聊天里。`;
}

export async function requestBindCode(fetchImpl: typeof accountFetch = accountFetch): Promise<{ code: string; expiresAt: string }> {
  const response = await fetchImpl('/api/bonfit-bind', {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'issue-minitool' }),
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
  const [copyLabel, setCopyLabel] = useState('复制绑定码');
  async function copyCode() {
    if (!issued || !bindCodeMinutes(issued.expiresAt)) { setCopyLabel('请重新生成绑定码'); return; }
    try {
      await navigator.clipboard.writeText(issued.code);
      setCopyLabel('已复制');
    } catch { setCopyLabel('请长按或选中绑定码复制'); }
  }
  async function issue() {
    if (busy) return;
    setBusy(true);
    setCopyLabel('复制绑定码'); setError('');
    try { setIssued(await requestBindCode()); }
    catch (cause) {
      setIssued(null);
      setError(cause instanceof Error && !LEAK.test(cause.message) ? cause.message : '绑定码暂时发不出来，请重试');
    } finally { setBusy(false); }
  }
  const status = issued ? bindCodeStatus(issued.code, issued.expiresAt) : '';
  const codeAt = issued ? status.indexOf(issued.code) : -1;
  return <section className="life-assistant-bind" aria-label="连接微信 BonFit 小工具">
    <button type="button" disabled={busy} onClick={() => void issue()}>{busy ? '生成中…' : issued ? '重新生成绑定码' : '生成绑定码'}</button>
    {issued && codeAt >= 0
      ? <p role="status">{status.slice(0, codeAt)}<code>{issued.code}</code>{status.slice(codeAt + issued.code.length)}</p>
      : <p>生成 10 分钟内有效的一次性绑定码，只粘贴到你信任、已接入 BonFit 的微信小工具。每个小工具单独授权，只能查看运动记录。</p>}
    {issued && <button type="button" disabled={busy} onClick={() => void copyCode()}>{copyLabel}</button>}
    {error && <p role="alert" className="life-error">{error}</p>}
  </section>;
}
