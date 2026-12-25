import { createHash, randomBytes } from 'node:crypto';
import { buildTrainingRecord, readTrainingDay, resolveTrainingChange, saveTrainingDay, trainingSnapshot } from './_bonfitTraining.js';
import { trainingProjectKey, trainingDisplayName } from '../src/utils/lifeTraining.js';
import type { TrainingRecord } from '../src/utils/bonLife.js';
import type { Operation, ValidatedDraft } from './_bonLifeRecords.js';

type Snapshot = Awaited<ReturnType<typeof trainingSnapshot>>;
type Category = 'record' | 'plan';
type Row = { id: string; date: string; project: string; state?: string; minutes?: string; text?: string };
interface Edit {
  source: 'bonfit-day-v1'; resource: Category; date: string; recordId: string;
  baseRevision: string; libraryRevision: string; mutationId: string; training: TrainingRecord;
  synced: string[]; library: string[];
}
const nameOf = (s: Snapshot, key: string) => s.projects.find(p => p.key === key)?.name ?? trainingDisplayName(key);
const library = (s: Snapshot) => s.projects.map(p => JSON.stringify([p.key, p.name])).sort();
const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const rowId = (date: string, revision: string, key: string) =>
  createHash('sha256').update(JSON.stringify([date, revision, key])).digest('hex').slice(0, 32);

// The website stores a single completion flag per day. Only native projects are editable.
// Imported completions remain visible in the calendar and are never copied into the day.
function rows(s: Snapshot, date: string, resource: Category): Row[] {
  const t = s.entry?.training;
  if (!t) return [];
  const revision = s.entry!.revision;
  if (t.effort === 'rest') return resource === 'record'
    ? [{ id: rowId(date, revision, ''), date, project: '休息日', state: '休息日' }] : [];
  const result: Row[] = [];
  const lines = t.plan.split('\n');
  for (const [index, key] of (t.projects ?? []).entries()) {
    const project = nameOf(s, key);
    const id = rowId(date, revision, key);
    if (resource === 'record') result.push({ id, date, project, state: t.completed ? '已完成' : '计划中' });
    else if (!t.completed && lines[index]?.startsWith(project + ' · ')) {
      const match = /^(\d+) 分钟(?: · (.*))?$/u.exec(lines[index].slice(project.length + 3));
      if (match) result.push({ id, date, project, minutes: match[1], text: match[2] ?? '' });
    }
  }
  return result;
}

export async function readFitRows(date: string, resource: Category) {
  return rows(await trainingSnapshot(date), date, resource);
}

export async function planFitEdit(resource: Category, operation: Operation, draft: ValidatedDraft, target?: string) {
  const { date, fields } = draft;
  const s = await trainingSnapshot(date);
  const old = s.entry?.training;
  const keys = old?.projects ?? [];
  const baseRevision = s.entry?.revision ?? '';
  const before = operation === 'add' ? null : rows(s, date, resource).find(r => r.id === target);
  if (before === undefined) return null;
  const removing = operation === 'delete';
  const resting = !removing && fields.state === '休息日';
  const completed = !removing && fields.state === '已完成';
  const oldRest = old?.effort === 'rest';
  const oldLines = old?.plan ? old.plan.split('\n') : [];
  // Never rewrite a free-form web plan or drop its instructions by guessing at the mapping.
  if (!oldRest && oldLines.length && (oldLines.length !== keys.length ||
      oldLines.some((line, i) => trainingProjectKey(line.split(' · ')[0]) !== trainingProjectKey(nameOf(s, keys[i]))))) return null;
  if (resting && (fields.project !== '休息日' || keys.length || s.synced.length || oldRest)) return null;
  if (oldRest && (!removing || keys.length)) return null;
  if (before && s.synced.some(name => trainingProjectKey(name) === trainingProjectKey(before.project))) return null;
  const index = before ? keys.findIndex(k => rowId(date, baseRevision, k) === before.id) : -1;
  const next = [...keys];
  const lines = keys.map((key, i) => oldLines[i] ?? nameOf(s, key));
  let selected = '';
  if (!resting && !oldRest) {
    if (before && index < 0) return null;
    if (removing) {
      next.splice(index, 1);
      lines.splice(index, 1);
    } else {
      const name = fields.project;
      if (!name || s.synced.some(n => trainingProjectKey(n) === trainingProjectKey(name))) return null;
      const hit = s.projects.filter(p => p.name === name);
      if (hit.length !== 1) return null;
      selected = hit[0].key;
      // Never change the status of another project just to save this one.
      if (keys.length > (before ? 1 : 0) && old?.completed !== completed) return null;
      if (before && keys[index] === selected) {
        if (resource === 'plan') lines[index] = planLine(fields);
      } else {
        const resolved = resolveTrainingChange(before ? 'replace' : 'add', before?.project ?? name,
          before ? name : undefined, trainingProjectKey(before?.project ?? name), keys, s.projects, null);
        if (!('keys' in resolved) || !resolved.keys.includes(selected)) return null;
        next.splice(0, next.length, ...resolved.keys);
        lines[before ? index : keys.length] = resource === 'plan' ? planLine(fields) : name;
      }
    }
  }
  const training = buildTrainingRecord(next, s.projects, resting ? 'rest' : old?.effort === 'easy' ? 'easy' : 'normal',
    removing ? next.length > 0 && !!old?.completed : completed);
  if ('status' in training) return null;
  training.plan = resting ? '休息日' : lines.join('\n');
  if (training.plan.length > 1000 || (old && old.plan === training.plan && old.completed === training.completed &&
      old.effort === training.effort && same(keys, next))) return null;
  const mutationId = randomBytes(16).toString('hex');
  const id = rowId(date, mutationId, selected);
  const after = removing ? null : rows({ ...s, entry: { text: '', revision: mutationId, training } }, date, resource).find(r => r.id === id);
  if (after === undefined || (after && Object.entries(fields).some(([k, v]) => after[k as keyof Row] !== v))) return null;
  const edit: Edit = { source: 'bonfit-day-v1', resource, date, baseRevision, mutationId, training,
    libraryRevision: s.libraryRevision, library: library(s), synced: [...s.synced].sort(), recordId: after?.id ?? before!.id };
  return { before, after, edit };
}

function planLine(fields: Record<string, string>) {
  return fields.project + ' · ' + fields.minutes + ' 分钟' + (fields.text ? ' · ' + fields.text : '');
}

export function isFitEdit(change: Record<string, unknown>): change is Record<string, unknown> & Edit {
  return change?.source === 'bonfit-day-v1' && (change.resource === 'record' || change.resource === 'plan');
}

export async function writeFitEdit(edit: Edit) {
  const s = await trainingSnapshot(edit.date);
  if ((s.entry?.revision ?? '') !== edit.baseRevision || s.libraryRevision !== edit.libraryRevision ||
      !same(library(s), edit.library) || !same([...s.synced].sort(), edit.synced)) return false;
  const [saved] = await saveTrainingDay(edit.date, edit.baseRevision, edit.mutationId, s.entry?.text ?? '', edit.training);
  return saved;
}

export async function verifyFitEdit(edit: Edit) {
  const saved = await readTrainingDay(edit.date);
  const t = saved?.training;
  return saved?.revision === edit.mutationId && !!t && t.completed === edit.training.completed &&
    t.effort === edit.training.effort && t.plan === edit.training.plan && same(t.projects ?? [], edit.training.projects ?? []);
}
