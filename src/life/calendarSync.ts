import type { LifeAppKind } from '../utils/apps';
import type { LifeYear } from '../utils/bonLife';
import type { TrainingSource } from '../utils/lifeTraining';

export function needsPeriodSync(app: LifeAppKind, calendar: Pick<LifeYear, 'connected' | 'syncedAt'>) {
  return calendar.connected && app !== 'done' && (app !== 'fit' || !calendar.syncedAt);
}

export function needsTrainingSync(app: LifeAppKind, source: TrainingSource, force: boolean) {
  if (!source.connected) return false;
  if (force || !source.completions || !source.syncedAt) return true;
  // BonFit uses the last confirmed Orche snapshot until the next sync.
  return app !== 'fit' && Date.now() - Date.parse(source.syncedAt) > 300_000;
}
