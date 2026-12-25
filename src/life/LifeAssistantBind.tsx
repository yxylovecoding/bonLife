import { useCallback, useEffect, useState } from 'react';
import { accountFetch } from '../utils/authClient';

const CODE = /^[a-f0-9]{32}$/;
const LEAK = /[a-f0-9]{32}/i;
const MODULE_NAMES: Record<string, string> = {
  log: 'BonLog', fit: 'BonFit', cal: 'BonCal', well: 'BonWell', done: 'DoneList',
  orche: 'Orche', bills: 'BonBills', clothes: 'BonClothes', cv: 'BonCV',
};

export interface BindingSummary {
  bindingId: string;
  boundAt: string;
  status: 'active' | 'revoked';
  tool?: 'bonlife';
  accountLabel?: string;
  modules?: string[];
  writeModules?: string[];
  writeGrant?: { applicable: boolean; authorized: boolean };
}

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

export function bindingObjectLabel(binding: BindingSummary): string {
  if (binding.tool === 'bonlife' || binding.modules?.length) {
    return binding.accountLabel ? `BonLife 小工具（${binding.accountLabel}）` : 'BonLife 小工具';
  }
  return '旧版 BonFit 小工具';
}

export function bindingScopeLabel(binding: BindingSummary): string {
  if (binding.tool === 'bonlife' || binding.modules?.length) {
    const names = (binding.modules ?? []).map(id => MODULE_NAMES[id] ?? id);
    const writes = (binding.writeModules ?? []).map(id => MODULE_NAMES[id] ?? id);
    return `模块：${names.length ? names.join('、') : '无'}；可写：${writes.length ? writes.join('、') : '无'}；其余只读`;
  }
  return binding.writeGrant?.authorized ? '运动记录可编辑，每次保存前需确认' : '仅运动记录只读';
}

export function formatBoundAt(value: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  return new Date(time).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const body = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

function errorMessage(body: Record<string, unknown> | null, fallback: string): string {
  const message = typeof body?.error === 'string' ? body.error : '';
  return message && !LEAK.test(message) ? message : fallback;
}

async function requestCode(action: 'issue-minitool' | 'issue-site', fetchImpl: typeof accountFetch): Promise<{ code: string; expiresAt: string }> {
  const response = await fetchImpl('/api/bonfit-bind', {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  const body = await readJson(response);
  const code = typeof body?.code === 'string' ? body.code : '';
  const expiresAt = typeof body?.expiresAt === 'string' ? body.expiresAt : '';
  if (!response.ok || !CODE.test(code) || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error(errorMessage(body, '绑定码暂时发不出来，请重试'));
  }
  return { code, expiresAt };
}

export async function requestBindCode(fetchImpl: typeof accountFetch = accountFetch): Promise<{ code: string; expiresAt: string }> {
  return requestCode('issue-minitool', fetchImpl);
}

export async function requestSiteBindCode(fetchImpl: typeof accountFetch = accountFetch): Promise<{ code: string; expiresAt: string }> {
  return requestCode('issue-site', fetchImpl);
}

export async function requestBindings(fetchImpl: typeof accountFetch = accountFetch, includeWrite = false): Promise<BindingSummary[]> {
  const response = await fetchImpl(includeWrite ? '/api/bonfit-bind?write=1' : '/api/bonfit-bind', { method: 'GET', cache: 'no-store' });
  const body = await readJson(response);
  if (!response.ok || !Array.isArray(body?.bindings)) {
    throw new Error(errorMessage(body, '绑定列表暂时读不到，请重试'));
  }
  return body.bindings.flatMap((item): BindingSummary[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (typeof row.bindingId !== 'string' || !row.bindingId
      || typeof row.boundAt !== 'string' || !row.boundAt
      || (row.status !== 'active' && row.status !== 'revoked')) return [];
    const summary: BindingSummary = {
      bindingId: row.bindingId, boundAt: row.boundAt, status: row.status,
    };
    if (row.tool === 'bonlife') summary.tool = 'bonlife';
    if (typeof row.accountLabel === 'string' && row.accountLabel) summary.accountLabel = row.accountLabel;
    if (Array.isArray(row.modules)) summary.modules = row.modules.filter((value): value is string => typeof value === 'string');
    if (Array.isArray(row.writeModules)) summary.writeModules = row.writeModules.filter((value): value is string => typeof value === 'string');
    if (row.writeGrant && typeof row.writeGrant === 'object' && !Array.isArray(row.writeGrant)) {
      const grant = row.writeGrant as Record<string, unknown>;
      if (typeof grant.applicable === 'boolean' && typeof grant.authorized === 'boolean') {
        summary.writeGrant = { applicable: grant.applicable, authorized: grant.authorized };
      }
    }
    return [summary];
  });
}

export async function revokeBinding(bindingId: string, fetchImpl: typeof accountFetch = accountFetch): Promise<void> {
  const response = await fetchImpl('/api/bonfit-bind', {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'revoke', bindingId }),
  });
  const body = await readJson(response);
  if (!response.ok || body?.revoked !== true) {
    throw new Error(errorMessage(body, '撤销失败，请稍后重试'));
  }
}

export async function setBindingWrite(bindingId: string, enabled: boolean, fetchImpl: typeof accountFetch = accountFetch): Promise<void> {
  const response = await fetchImpl('/api/bonfit-bind', {
    method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: enabled ? 'grant-write' : 'revoke-write', bindingId }),
  });
  const body = await readJson(response);
  if (!response.ok || (enabled ? body?.granted !== true : body?.revoked !== true)) {
    throw new Error(errorMessage(body, '编辑权限没有更新，请重试'));
  }
}

export default function LifeAssistantBind() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [issued, setIssued] = useState<{ code: string; expiresAt: string; site: boolean } | null>(null);
  const [copyLabel, setCopyLabel] = useState('复制绑定码');
  const [bindings, setBindings] = useState<BindingSummary[]>([]);
  const [bindingsLoading, setBindingsLoading] = useState(true);
  const [bindingsError, setBindingsError] = useState('');
  const [pendingRevoke, setPendingRevoke] = useState<string | null>(null);
  const [updatingWrite, setUpdatingWrite] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);

  const loadBindings = useCallback(async () => {
    setBindingsLoading(true);
    setBindingsError('');
    try {
      setBindings(await requestBindings(accountFetch, true));
    } catch (cause) {
      setBindingsError(cause instanceof Error && !LEAK.test(cause.message) ? cause.message : '绑定列表暂时读不到，请重试');
    } finally {
      setBindingsLoading(false);
    }
  }, []);

  useEffect(() => { void loadBindings(); }, [loadBindings]);

  async function changeWrite(bindingId: string, enabled: boolean) {
    setUpdatingWrite(bindingId);
    setBindingsError('');
    try {
      await setBindingWrite(bindingId, enabled);
      await loadBindings();
    } catch (cause) {
      setBindingsError(cause instanceof Error && !LEAK.test(cause.message) ? cause.message : '编辑权限没有更新，请重试');
    } finally {
      setUpdatingWrite(null);
    }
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
  async function confirmRevoke(bindingId: string) {
    if (revoking) return;
    setRevoking(bindingId);
    setBindingsError('');
    try {
      await revokeBinding(bindingId);
      setPendingRevoke(null);
      await loadBindings();
    } catch (cause) {
      setBindingsError(cause instanceof Error && !LEAK.test(cause.message) ? cause.message : '撤销失败，请稍后重试');
    } finally {
      setRevoking(null);
    }
  }

  const status = issued ? bindCodeStatus(issued.code, issued.expiresAt, Date.now(), issued.site) : '';
  const codeAt = issued ? status.indexOf(issued.code) : -1;
  return <section className="life-assistant-bind" aria-label="连接微信 BonLife 小工具">
    <div className="life-training-actions">
      <button type="button" disabled={busy} onClick={() => void issue(true)}>{busy ? '生成中…' : '生成 BonLife 全站绑定码'}</button>
      <button type="button" disabled={busy} onClick={() => void issue(false)}>{busy ? '生成中…' : issued ? '重新生成绑定码' : '生成绑定码'}</button>
    </div>
    {issued && codeAt >= 0
      ? <p role="status">{status.slice(0, codeAt)}<code>{issued.code}</code>{status.slice(codeAt + issued.code.length)}</p>
      : <p>生成 10 分钟内有效的一次性绑定码。全站码用于 BonLife 小工具连接各模块；「生成绑定码」只用于微信 BonFit 小工具，只能查看运动记录。请勿把码发到聊天里。</p>}
    {issued && <button type="button" disabled={busy} onClick={() => void copyCode()}>{copyLabel}</button>}
    {error && <p role="alert" className="life-error">{error}</p>}
    <div className="life-binding-panel">
      <div className="life-binding-heading">
        <strong>已授权的微信绑定</strong>
        <button type="button" disabled={bindingsLoading} aria-busy={bindingsLoading} onClick={() => void loadBindings()}>刷新绑定列表</button>
      </div>
      {bindingsLoading && bindings.length === 0
        ? <p role="status">读取绑定列表…</p>
        : bindings.length === 0
          ? <p>还没有微信小工具绑定。</p>
          : <ul className="life-binding-list" aria-label="微信绑定列表">
            {bindings.map(binding => {
              const active = binding.status === 'active';
              const selected = pendingRevoke === binding.bindingId;
              const shortId = binding.bindingId.slice(0, 8);
              return <li key={binding.bindingId} className="life-binding-item" data-binding-id={binding.bindingId} data-binding-status={binding.status}>
                <div><strong>授权对象：</strong>{bindingObjectLabel(binding)}</div>
                <div><strong>范围：</strong>{bindingScopeLabel(binding)}</div>
                <div><strong>绑定时间：</strong>{formatBoundAt(binding.boundAt)} · 编号 {shortId} · {active ? '已生效' : '已撤销'}</div>
                {active && binding.writeGrant?.applicable && <div>
                  <p>允许编辑后，小工具仍会先展示每次修改，点确认才保存。</p>
                  <button type="button" disabled={Boolean(updatingWrite) || Boolean(revoking) || Boolean(pendingRevoke)} onClick={() => void changeWrite(binding.bindingId, !binding.writeGrant?.authorized)}>
                    {updatingWrite === binding.bindingId ? '更新中…' : binding.writeGrant.authorized ? '停止小工具编辑运动' : '允许小工具编辑运动'}
                  </button>
                </div>}
                {active && (selected
                  ? <div className="life-binding-confirm" role="group" aria-label={`确认撤销绑定 ${shortId}`}>
                    <span>撤销后该微信将无法继续访问 BonLife 数据。</span>
                    <button type="button" disabled={revoking === binding.bindingId} aria-label={`确认撤销绑定 ${shortId}`} onClick={() => void confirmRevoke(binding.bindingId)}>{revoking === binding.bindingId ? '撤销中…' : '确认撤销'}</button>
                    <button type="button" disabled={revoking === binding.bindingId} aria-label={`取消撤销绑定 ${shortId}`} onClick={() => setPendingRevoke(null)}>取消</button>
                  </div>
                  : <button type="button" disabled={Boolean(revoking) || Boolean(pendingRevoke)} aria-label={`撤销绑定 ${shortId}`} onClick={() => setPendingRevoke(binding.bindingId)}>撤销</button>)}
              </li>;
            })}
          </ul>}
      {bindingsError && <p role="alert" className="life-error">{bindingsError}</p>}
    </div>
  </section>;
}
