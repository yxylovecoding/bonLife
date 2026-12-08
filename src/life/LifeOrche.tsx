import { useState } from 'react';
import InstallApp from '../components/InstallApp';
import { APP_LINKS } from '../utils/apps';
import { requestSession } from '../utils/authClient';
import LifeOrcheDetails from './LifeOrcheDetails';
import { useOrchestrate } from './useOrchestrate';

export default function LifeOrche({ owner, jobId, onExpired }: {
  owner: boolean; jobId?: string; onExpired: () => void;
}) {
  const orche = useOrchestrate(onExpired, { loginJobId: jobId, initiallyOpen: owner });
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState('');
  const active = orche.progress?.state === 'queued' || orche.progress?.state === 'running' || orche.progress?.state === 'retrying';

  async function logout() {
    setLoggingOut(true);
    setError('');
    try {
      await requestSession({ method: 'DELETE' });
      try { localStorage.setItem('bonlife-logout-at', String(Date.now())); } catch { /* Current page still logs out. */ }
      onExpired();
    } catch { setError('退出失败，请重试'); }
    finally { setLoggingOut(false); }
  }

  return <main className="life-shell">
    <header className="life-header">
      <div className="life-header-brand">
        <h1><span className="life-brand-dot" />Orche</h1>
        {owner && <div className="life-orche-actions">
          <button type="button" disabled={orche.replanning || active} aria-controls="life-orche-details"
            onClick={() => void orche.triggerReplan()}>{orche.replanning ? '提交中…' : 'Orche'}</button>
        </div>}
      </div>
      <div className="life-header-actions">
        <a className="life-hub-link" href={APP_LINKS.log.url}>BonLog</a>
        <InstallApp app="orche" />
        <button onClick={() => void logout()} disabled={loggingOut}>{loggingOut ? '退出中…' : '退出'}</button>
      </div>
    </header>
    {error && <p className="life-error" role="alert">{error}</p>}
    {orche.replanError && <p className="life-error" role="alert">{orche.replanError}</p>}
    {owner ? <LifeOrcheDetails {...orche} />
      : <p className="life-empty-state" role="status">当前账号无法运行 Orche</p>}
  </main>;
}
