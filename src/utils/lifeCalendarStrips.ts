import { SKIN_STATES } from './lifeSkin.js';
import { SYMPTOM_AREAS, SYMPTOM_STATES, symptomObservations } from './lifeSymptoms.js';
import type { LifeEntry, LifeKind, TrainingRecord } from './bonLife.js';

export interface CalendarStripItem { key: string; label: string; resolved?: boolean }

// Server-safe subset of the calendar strip computation shared with the web view.
export function lifeCalendarStripItems(kind: LifeKind, entry?: LifeEntry, training?: TrainingRecord, trainingNames = new Map<string, string>()): CalendarStripItem[] {
  if (kind === 'skin') return [
    ...(entry?.skin?.status ? [{ key: `skin:${entry.skin.status}`, label: SKIN_STATES[entry.skin.status],
      ...(entry.skin.status === 'acne' && entry.skin.acneProgress === 'resolved' ? { resolved: true, label: '痤疮 · 消失' } : {}) }] : []),
    ...(entry?.skin?.acneMarks ? [{ key: 'skin:acneMarks', label: '痘印' }] : []),
  ];
  if (kind === 'eyes' || kind === 'discomfort') return Object.entries(symptomObservations(kind, entry?.[kind])).map(([key, item]) => ({
    key, label: `${kind === 'discomfort' ? `${SYMPTOM_AREAS[item.area]} · ` : ''}${item.name} · ${SYMPTOM_STATES[item.status]}`,
    ...(item.status === 'resolved' ? { resolved: true } : {}),
  }));
  if (kind === 'training') return (training?.projects ?? []).map(key => ({ key: `training:${key}`, label: trainingNames.get(key) ?? key }));
  return [];
}
