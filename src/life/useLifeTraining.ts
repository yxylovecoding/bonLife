import { useCallback, useEffect, useRef, useState } from 'react';
import type { TrainingSettings, TrainingSource } from '../utils/lifeTraining';
import type { LifeAppKind } from '../utils/apps';
import { needsTrainingSync } from './calendarSync';
import { LifeError, lifeRequest } from './client';

export function useLifeTraining(year: number, active: boolean, onExpired: () => void, app: LifeAppKind) {
  const [data, setData] = useState<TrainingSource | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const initial = useRef<TrainingSource>();
  const current = data?.year === year ? data : null;
  const loadSnapshot = useCallback((source: TrainingSource, syncingPeriods: boolean) => {
    controller.current?.abort();
    setData(source); setError(''); setBusy(false);
    // A period sync can change swimming dates. Re-read those after it finishes.
    initial.current = syncingPeriods ? undefined : source;
  }, []);
  const refresh = useCallback(async (force = false, snapshot?: TrainingSource) => {
    controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setBusy(true); setError('');
    try {
      const cached = snapshot ?? await lifeRequest<TrainingSource>('GET', { view: 'training', year }, request.signal);
      if (request.signal.aborted) return;
      if (!snapshot) setData(cached);
      if (needsTrainingSync(app, cached, force)) {
        const result = await lifeRequest<TrainingSource & { swimmingError?: string }>('POST', { action: 'sync-training', year }, request.signal);
        if (!request.signal.aborted) {
          setData(result);
          if (result.swimmingError) setError(result.swimmingError);
        }
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof LifeError && cause.status === 401) onExpired();
      else setError(cause instanceof Error ? cause.message : '运动计划读取失败，请重试');
    } finally { if (!request.signal.aborted) setBusy(false); }
  }, [year, onExpired, app]);
  useEffect(() => {
    if (!active) return;
    const snapshot = initial.current;
    initial.current = undefined;
    if (snapshot?.year !== year) void refresh();
    else if (needsTrainingSync(app, snapshot, false)) void refresh(false, snapshot);
    return () => controller.current?.abort();
  }, [active, app, refresh, year]);
  const updateSettings = (settings: TrainingSettings) => setData((previous) => previous ? { ...previous, settings } : previous);
  return { current, busy, error, refresh, updateSettings, loadSnapshot };
}
