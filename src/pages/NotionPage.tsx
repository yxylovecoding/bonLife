import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getAccountStorage } from '../utils/accountCache';

async function request(action: string, method = 'GET', body?: unknown) {
  const account = getAccountStorage().getItem('bonbills-sync-cache-v1');
  if (!account || (account !== 'legacy' && !/^[a-f0-9]{32}$/.test(account))) throw new Error('请重新登录');
  const response = await fetch(`/api/notion-readinglist?action=${action}`, { method, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Bonbills-Account': account }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败');
  return data;
}
export default function NotionPage() {
  const [status, setStatus] = useState<{ connected: boolean; readingListReady: boolean } | null>(null);
  const [token, setToken] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [binding, setBinding] = useState<{ code: string; endpoint: string; expiresAt: number } | null>(null);
  async function refresh() { setBinding(null); setToken(''); setStatus(null); try { setStatus(await request('connection')); } catch (e) { setError((e as Error).message); } }
  useEffect(() => { void refresh(); const listener = () => { if (document.visibilityState === 'visible') void refresh(); }; document.addEventListener('visibilitychange', listener); return () => document.removeEventListener('visibilitychange', listener); }, []);
  async function save() {
    setBusy(true); setError(''); setBinding(null);
    try { setStatus(await request('connection', 'PUT', { token })); setToken(''); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const button = { border: 0, borderRadius: 8, padding: '10px 14px', cursor: 'pointer', background: '#1a73e8', color: '#fff' };
  return <main style={{ padding: 20 }}>
    <Link to="/" style={{ color: '#5f6368' }}>返回</Link>
    <h1 style={{ fontSize: 24 }}>Notion</h1>
    <p role="status">{status ? status.connected ? status.readingListReady ? 'Reading List 已连接' : 'Notion 已连接，未找到兼容的 Reading List' : '未连接' : '正在读取…'}</p>
    {error && <p role="alert" style={{ color: '#c5221f' }}>{error}</p>}
    <form onSubmit={event => { event.preventDefault(); void save(); }} style={{ display: 'grid', gap: 12 }}>
      <label htmlFor="notion-key">Notion API Key</label>
      <input id="notion-key" type="password" autoComplete="off" value={token} onChange={event => setToken(event.target.value)} style={{ padding: 12, border: '1px solid #dadce0', borderRadius: 8 }} />
      <button style={button} disabled={busy || !token.trim()}>{busy ? '保存中…' : status?.connected ? '更新连接' : '连接'}</button>
    </form>
    {status?.connected && <div style={{ display: 'grid', gap: 12, marginTop: 24 }}>
      {status.readingListReady && <button style={button} disabled={busy} onClick={async () => {
        setBusy(true); setError('');
        try { setBinding(await request('bind-code', 'POST', {})); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
      }}>生成微信绑定码</button>}
      {binding && <section style={{ overflowWrap: 'anywhere' }}>
        <p>在小工具授权页填写，10 分钟内有效。</p>
        <label>MCP 地址<input readOnly value={binding.endpoint} style={{ width: '100%', boxSizing: 'border-box', padding: 10 }} /></label>
        <label>绑定码<input readOnly type="password" value={binding.code} style={{ width: '100%', boxSizing: 'border-box', padding: 10 }} /></label>
        <button style={button} onClick={() => void navigator.clipboard.writeText(binding.code).catch(() => setError('复制失败，请手动选择绑定码'))}>复制绑定码</button>
      </section>}
      <button style={{ ...button, background: '#fff', color: '#c5221f' }} disabled={busy} onClick={async () => {
        if (!window.confirm('断开当前账号的 Notion 连接？')) return;
        setBusy(true); setError(''); setBinding(null);
        try { setStatus(await request('connection', 'DELETE')); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
      }}>断开连接</button>
    </div>}
  </main>;
}
