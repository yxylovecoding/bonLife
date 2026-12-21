import { useEffect, useState } from 'react';
import { accountFetch } from '../utils/authClient';

const CODE = /^[a-f0-9]{32}$/;
const LEAK = /[a-f0-9]{32}/i;

export function bindCodeMinutes(expiresAt: string, now = Date.now()): number {
  const remaining = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  return Math.ceil(remaining / 60_000);
}

export function bindCodeStatus(code: string, expiresAt: string, now = Date.now(), site = false): string {
  const minutes = bindCodeMinutes(expiresAt, now);
  const timing = minutes > 0 ? `${minutes} 分钟内有效，只能使用一次` : '绑定码已过期，请重新生成';
  const target = site
    ? `打开 BonLife 小工具，点「连接账号」，粘贴 ${code} 后确认绑定。全站码用于连接 BonLife 各模块，请勿把码发到聊天里。`
    : `打开你要授权的微信小工具，点「连接账号」，粘贴 ${code} 后确认绑定。请勿把码发到聊天里。`;
  return `${timing}。${target}`;
}

async function requestCode(action: 'issue-minitool' | 'issue-site', fetchImpl: typeof accountFetch): Promise<{ code: string; expiresAt: string }> {
  const response = await fetchImpl('/api/bonfit-bind', {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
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

export async function requestBindCode(fetchImpl: typeof accountFetch = accountFetch): Promise<{ code: string; expiresAt: string }> {
  return requestCode('issue-minitool', fetchImpl);
}

export async function requestSiteBindCode(fetchImpl: typeof accountFetch = accountFetch): Promise<{ code: string; expiresAt: string }> {
  return requestCode('issue-site', fetchImpl);
}

export interface WriteBinding {
  bindingId: string;
  boundAt: string;
  status: string;
  writeGrant?: { applicable: boolean; authorized: boolean; scope: string };
}

export async function listWriteBindings(fetchImpl: typeof accountFetch = accountFetch): Promise<WriteBinding[]> {
  const response = await fetchImpl('/api/bonfit-bind?write=1', { method: 'GET', cache: 'no-store' });
  const body = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  }) as { bindings?: unknown; error?: unknown } | null;
  if (!response.ok || !Array.isArray(body?.bindings)) {
    const message = typeof body?.error === 'string' ? body.error : '';
    throw new Error(message && !LEAK.test(message) ? message : '暂时读不到小工具授权，请稍后重试');
  }
  return body.bindings as WriteBinding[];
}

export async function setWriteGrant(bindingId: string, granted: boolean, fetchImpl: typeof accountFetch = accountFetch): Promise<void> {
  const response = await fetchImpl('/api/bonfit-bind', {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: granted ? 'grant-write' : 'revoke-write', bindingId }),
  });
  const body = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  }) as { error?: unknown } | null;
  if (!response.ok) {
    const message = typeof body?.error === 'string' ? body.error : '';
    throw new Error(message && !LEAK.test(message) ? message : '授权状态暂时改不了，请稍后重试');
  }
}

export default function LifeAssistantBind() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [issued, setIssued] = useState<{ code: string; expiresAt: string; site: boolean } | null>(null);
  const [copyLabel, setCopyLabel] = useState('复制绑定码');
  const [writeBindings, setWriteBindings] = useState<WriteBinding[]>([]);
  const [writeBusy, setWriteBusy] = useState('');
  const [writeError, setWriteError] = useState('');
  useEffect(() => {
    let active = true;
    void listWriteBindings().then(rows => { if (active) setWriteBindings(rows); }).catch(() => {});
    return () => { active = false; };
  }, []);
  async function toggleWrite(binding: WriteBinding) {
    if (writeBusy) return;
    setWriteBusy(binding.bindingId); setWriteError('');
    try {
      await setWriteGrant(binding.bindingId, !binding.writeGrant?.authorized);
      const rows = await listWriteBindings();
      setWriteBindings(rows);
    } catch (cause) {
      setWriteError(cause instanceof Error && !LEAK.test(cause.message) ? cause.message : '授权状态暂时改不了，请稍后重试');
    } finally { setWriteBusy(''); }
  }
  async function copyCode() {
    if (!issued || !bindCodeMinutes(issued.expiresAt)) { setCopyLabel('请重新生成绑定码'); return; }
    try {
      await navigator.clipboard.writeText(issued.code);
      setCopyLabel('已复制');
    } catch { setCopyLabel('请长按或选中绑定码复制'); }
  }
  async function issue(site: boolean) {
    if (busy) return;
    setBusy(true);
    setCopyLabel('复制绑定码'); setError('');
    try {
      const next = site ? await requestSiteBindCode() : await requestBindCode();
      setIssued({ ...next, site });
    } catch (cause) {
      setIssued(null);
      setError(cause instanceof Error && !LEAK.test(cause.message) ? cause.message : '绑定码暂时发不出来，请重试');
    } finally { setBusy(false); }
  }
  const status = issued ? bindCodeStatus(issued.code, issued.expiresAt, Date.now(), issued.site) : '';
  const codeAt = issued ? status.indexOf(issued.code) : -1;
  const editable = writeBindings.filter(item => item.status === 'active' && item.writeGrant?.applicable);
  return <section className="life-assistant-bind" aria-label="连接微信 BonLife 小工具">
    <div className="life-training-actions">
      <button type="button" disabled={busy} onClick={() => void issue(true)}>{busy ? '生成中…' : '生成 BonLife 全站绑定码'}</button>
      <button type="button" disabled={busy} onClick={() => void issue(false)}>{busy ? '生成中…' : issued ? '重新生成绑定码' : '生成绑定码'}</button>
    </div>
    {issued && codeAt >= 0
      ? <p role="status">{status.slice(0, codeAt)}<code>{issued.code}</code>{status.slice(codeAt + issued.code.length)}</p>
      : <p>生成 10 分钟内有效的一次性绑定码。全站码用于 BonLife 小工具连接各模块；「生成绑定码」只用于微信 BonFit 小工具，默认只能查看运动记录，经明确授权后可增删改运动项目。请勿把码发到聊天里。</p>}
    {issued && <button type="button" disabled={busy} onClick={() => void copyCode()}>{copyLabel}</button>}
    {error && <p role="alert" className="life-error">{error}</p>}
    {editable.length > 0 && <div className="life-assistant-write">
      <p>运动日编辑授权：默认仅查看运动记录；开通后可在 BonFit 小工具中预览，并在你点确认后保存。</p>
      <ul>
        {editable.map(item => <li key={item.bindingId}>
          <span>{item.boundAt ? `绑定于 ${item.boundAt.slice(0, 10)} · ` : ''}{item.writeGrant?.authorized ? '已允许编辑运动项目' : '仅可查看'}</span>
          <button type="button" disabled={Boolean(writeBusy)} onClick={() => void toggleWrite(item)}>
            {writeBusy === item.bindingId ? '处理中…' : item.writeGrant?.authorized ? '撤销编辑授权' : '允许编辑运动项目'}
          </button>
        </li>)}
      </ul>
      {writeError && <p role="alert" className="life-error">{writeError}</p>}
    </div>}
  </section>;
}
