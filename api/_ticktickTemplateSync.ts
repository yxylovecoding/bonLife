import { kv } from './_accountKv.js';
import { randomBytes } from 'node:crypto';
import { movingInstanceRoots, movingTaskTitle, movingTaskClosed, syncMovingInstance, type MovingTreeState } from './_ticktickMovingInstances.js';
import { readAllTickTickTasks, canonicalStageTitle, relativeStageDate, updateRoutineTaskDate, calendarDateInTimeZone, type TickTickTask, type TickTickApi } from './_ticktickTrips.js';

type Shared = { title: string; content: string; desc: string; kind: string; items: string[] };
type Pair = { ids: [string, string]; baseline?: Shared; fullText?: boolean; itemLinks?: [string, string][] };
type State = { movingTrees?: Record<string, MovingTreeState>; departureDates?: Record<string, { suffix: string; date: string }>; pairs: Record<string, Pair>; movingInstances?: Record<string, Record<string, string>> };
const kitCategories = ['🪥漱', '🧴护', '💄妆', '🛀浴', '📷相机', '🧥'];
const keys = [...kitCategories, '随身背包', '⚪小袋子', '⚫小袋子', '白色行李袋'];
const normalize = (s: string) => s.normalize('NFKC').replace(/[\uFE0E\uFE0F\s]/g, '');
const pinned = (title: string) => /📌[\uFE0E\uFE0F]?\s*$/u.test(title);
const unpin = (title: string) => title.replace(/📌[\uFE0E\uFE0F]?\s*$/u, '').trimEnd();
const prefix = (s: string) => s.match(/^[🎒🧳📦]+/u)?.[0] ?? '';
const packingTask = (title: string) => /^[📦🧳]/u.test(title);
const closing = new Map([['【', '】'], ['「', '」'], ['（', '）'], ['(', ')']]);

// Record the outermost balanced ranges, including any space before a note.
// Unfinished text stays visible as ordinary text.
function splitAnnotations(title: string) {
  const notes: { offset: number; text: string }[] = [], stack: string[] = [];
  let body = '', start = 0, cursor = 0;
  for (let i = 0; i < title.length; i++) {
    const end = closing.get(title[i]);
    if (end) {
      if (!stack.length) start = i;
      stack.push(end);
    } else if (stack.length && title[i] === stack.at(-1)) {
      stack.pop();
      if (stack.length) continue;
      while (start > cursor && /[ \t]/.test(title[start - 1])) start--;
      body += title.slice(cursor, start);
      notes.push({ offset: body.length, text: title.slice(start, i + 1) });
      cursor = i + 1;
    }
  }
  return { body: body + title.slice(cursor), notes };
}
const plain = (title: string) => splitAnnotations(title).body;

// Keep each local note beside its unchanged neighbour when the shared text is renamed.
function withLocalNotes(local: string, next: string) {
  const { body: before, notes } = splitAnnotations(local);
  if (before === next) return local;
  let result = '', cursor = 0;
  for (const { offset, text } of notes) {
    const left = before.slice(0, offset), right = before.slice(offset);
    const pos = next.endsWith(right) ? next.length - right.length : next.startsWith(left) ? offset : next.length;
    const at = Math.max(cursor, pos);
    result += next.slice(cursor, at) + text;
    cursor = at;
  }
  return result + next.slice(cursor);
}
// A local annotation can also follow the size label. Keep that whole tail verbatim.
const packingSuffix = (title: string) => title.match(/\s*(?:（(?:正装|小样)）|\((?:正装|小样)\))(?:\s*(?:【[^】]*】|「[^」]*」))*\s*$/u)?.[0] ?? '';
const withoutPackingSuffix = (title: string) => title.slice(0, title.length - packingSuffix(title).length);
const titleBody = (title: string) => withoutPackingSuffix(title).slice(prefix(title).length);
const packingSpec = (title: string) => packingSuffix(unpin(title)).match(/正装|小样/u)?.[0];
const inferredPackingSpec = (title: string) => packingSpec(title)
  ?? (prefix(title) === '🧳' ? '小样' : prefix(title) === '📦' ? '正装' : undefined);
const specialContainerKey = (key: string) => key === '白色行李袋' || key.startsWith('白色行李袋:');
const kitKey = (key: string) => key.startsWith('kits:');
const itemBody = (title: string) => plain(title).trim() || title;
const stageKey = (key: string) => key.startsWith('stage:');
const privateItem = (title: string, packing: boolean) => pinned(title) || (packing && !plain(title).trim());
function orderedItems(task: TickTickTask) {
  const items = [...(task.items ?? [])];
  return packingTask(task.title) && items.every(i => i.sortOrder != null) ? items.sort((a, b) => a.sortOrder! - b.sortOrder!) : items;
}
const sharedItems = (task: TickTickTask, packing: boolean) => orderedItems(task).filter(i => !privateItem(i.title, packing));
const sharedFor = (task: TickTickTask, key: string, packing: boolean): Shared => {
  const items = sharedItems(task, packing).map(i => packing ? plain(i.title) : i.title);
  if (stageKey(key)) return { title: '', content: '', desc: '', kind: 'CHECKLIST', items };
  const body = titleBody(task.title);
  // The box and suitcase belong to different stages. Their instructions stay local.
  if (kitKey(key)) return { title: plain(body), content: '', desc: '', kind: 'CHECKLIST', items };
  return { title: specialContainerKey(key) ? '' : packing ? plain(body) : body,
    content: task.content ?? '', desc: task.desc ?? '', kind: task.kind ?? 'TEXT', items };
};

export function stageChecklistPairs(tasks: TickTickTask[], rootId: string, saved: State): Record<string, Pair> {
  const moving = tasks.filter(task => /^搬家模[板版]$/.test(task.title.trim()));
  if (moving.length !== 1) throw new Error('搬家模板缺失或重名');
  const sides = [rootId, moving[0].id].map(id => tasks.filter(task => task.parentId === id));
  const result: Record<string, Pair> = {};
  for (const name of new Set(sides[0].map(task => canonicalStageTitle(task.title)))) {
    const matches = sides.map(side => side.filter(task => canonicalStageTitle(task.title) === name));
    if (matches.some(side => side.length === 0) || matches.some(side => side.some(task => pinned(task.title)))) continue;
    if (matches.some(side => side.length !== 1)) throw new Error(`模板阶段“${name}”有多个匹配`);
    const key = `stage:${name}`, ids: [string, string] = [matches[0][0].id, matches[1][0].id];
    const old = saved.pairs[key];
    result[key] = { ids, ...(old && JSON.stringify(old.ids) === JSON.stringify(ids) ? { baseline: old.baseline } : {}) };
  }
  return result;
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const version = (t: TickTickTask) => JSON.stringify(t);
const modified = (t: TickTickTask) => Date.parse((t as TickTickTask & { modifiedTime?: string }).modifiedTime ?? '');

export function movingDepartureDate(title: string, today: string): string | null {
  const match = /搬家-.+-(?:(\d{4})[.-])?(\d{1,2})[.](\d{1,2})$/.exec(title.trim());
  if (!match || !match[3]) return null;
  const date = `${match[1] || today.slice(0, 4)}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  if (!Number.isFinite(Date.parse(date)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date)
    throw new Error(`搬家标题日期无效：${title}`);
  return date;
}

export function templatePairs(tasks: TickTickTask[], rootId: string, saved: State): Record<string, Pair> {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const moving = tasks.filter(t => /^搬家模[板版]$/.test(t.title.trim()));
  if (!byId.has(rootId) || moving.length !== 1) throw new Error('模板同步：出门或搬家模板缺失／重名');
  const roots = [rootId, moving[0].id];
  const children = roots.map(root => tasks.filter(t => t.parentId && byId.get(t.parentId)?.parentId === root));
  return Object.fromEntries([...keys, '🧼洗'].flatMap(key => {
    const old = saved.pairs[key];
    const previous = Object.entries(saved.pairs).filter(([name]) => name === key || name.startsWith(`${key}:`));
    const matchesCategory = (task: TickTickTask, side: number) => {
      if (previous.some(([, pair]) => pair.ids[side] === task.id)) return true;
      const raw = withoutPackingSuffix(unpin(task.title));
      const title = normalize(packingTask(raw) ? plain(raw) : raw);
      if (key !== '白色行李袋') return title.includes(key);
      return side === 0 ? title === '🧳' && /【[⚪🤍]】/u.test(normalize(raw)) : /^(?:📦|🧳)$/u.test(title);
    };
    const candidates = children.map((list, side) => list.filter(task => matchesCategory(task, side)));
    if (key === '🧼洗' && candidates.some(list => !list.length)) return [];
    // Keep the split even when both labels are gone or one kit is temporarily absent.
    const split = key === '🧼洗' || previous.some(([name]) => name !== key) || candidates.some(list =>
      list.some(task => packingSpec(task.title)) ||
      new Set(list.filter(task => packingTask(task.title)).map(task => prefix(task.title))).size > 1);
    if (split) {
      return ['正装', '小样'].flatMap(spec => {
        const matches = candidates.map(list => list.filter(task => inferredPackingSpec(task.title) === spec));
        if (matches.some(list => list.some(task => pinned(task.title)))) return [];
        if (matches.some(list => list.length > 1)) throw new Error(`模板同步：${key}（${spec}）有多个匹配`);
        if (matches.some(list => list.length === 0)) return [];
        const name = `${key}:${spec}`, ids: [string, string] = [matches[0][0].id, matches[1][0].id];
        const prior = saved.pairs[name] ?? old;
        return [[name, paired(ids, prior, matches[1][0], matches[0][0])]];
      });
    }
    if (candidates.some(list => list.some(task => pinned(task.title)))) {
      // A private legacy category may exist on only one side; do not require its counterpart.
      return [];
    }
    const ids = children.map((list, side) => {
      if (old && list.some(t => t.id === old.ids[side])) return old.ids[side];
      const matches = candidates[side];
      if (matches.length !== 1) throw new Error(`模板同步：${key} 缺失或有多个匹配`);
      return matches[0].id;
    }) as [string, string];
    return [[key, paired(ids, old, byId.get(ids[1])!, byId.get(ids[0])!)]];
  }));
}

// These links have their own baselines. Never reuse a travel link or match an instance.
function movingKitPairs(tasks: TickTickTask[], saved: State): Record<string, Pair> {
  const root = tasks.find(t => /^搬家模[板版]$/.test(t.title.trim()))!;
  const stages = new Set(tasks.filter(t => t.parentId === root.id).map(t => t.id));
  const kits = tasks.filter(t => t.parentId && stages.has(t.parentId) && packingTask(t.title));
  const result: Record<string, Pair> = {};
  for (const category of [...kitCategories, '🧼洗', '爱好', '白色行李袋']) {
    const key = 'kits:' + category, prior = saved.pairs[key];
    const sides = ['🧳', '📦'].map((icon, side) => kits.filter(t => {
      if (prefix(t.title) !== icon) return false;
      if (prior?.ids[side] === t.id) return true;
      const body = normalize(plain(titleBody(unpin(t.title))));
      return category === '白色行李袋' ? !body : body.startsWith(category);
    }));
    if (sides.some(list => !list.length || list.some(t => pinned(t.title)))) continue;
    if (sides.some(list => list.length > 1)) throw new Error(`搬家模板：${category}有多个匹配`);
    const ids: Pair['ids'] = [sides[0][0].id, sides[1][0].id];
    result[key] = prior && equal(prior.ids, ids) ? prior : { ids };
  }
  return result;
}

function paired(ids: Pair['ids'], prior: Pair | undefined, moving: TickTickTask, travel: TickTickTask): Pair {
  // A stripped baseline cannot identify an edit inside a note.
  if (prefix(moving.title) === '🧳' && prefix(travel.title) === '🧳')
    return prior?.fullText && equal(prior.ids, ids) ? prior : { ids, fullText: true };

  if (!prior?.baseline || !equal(prior.ids, ids)) return { ids };
  // Normalize pre-existing baselines too, so local-only edits cannot win a conflict.
  const packing = packingTask(moving.title);
  const title = withoutPackingSuffix(prior.baseline.title);
  const items = prior.baseline.items.filter(item => !privateItem(item, packing));
  return { ...prior, baseline: { ...prior.baseline, title: packing ? plain(title) : title, items: packing ? items.map(plain) : items } };
}

async function writeShared(api: TickTickApi, task: TickTickTask, value: Shared, key: string,
  packing = false, linkedIds: (string | undefined)[] = []) {
  const current = await api.getTask(task.projectId, task.id);
  if (!current || version(current) !== version(task)) throw new Error('待办在同步期间发生修改，请重试');
  const remaining = sharedItems(task, packing);
  const reserved = new Set(linkedIds.filter(Boolean));
  const items = value.items.map((title, index) => {
    let found = linkedIds[index] ? remaining.findIndex(i => i.id === linkedIds[index]) : -1;
    if (found < 0) found = remaining.findIndex(i => !reserved.has(i.id) && (packing ? plain(i.title) : i.title) === title);
    if (found < 0 && !packing && !stageKey(key) && prefix(task.title) === '🧳')
      found = remaining.findIndex(i => !reserved.has(i.id) && itemBody(i.title) === itemBody(title));
    const item = found >= 0 ? remaining.splice(found, 1)[0] : { id: randomBytes(12).toString('hex'), status: 0 };
    return { ...item, title: packing && 'title' in item ? withLocalNotes(item.title, title) : title, sortOrder: index };
  });
  orderedItems(task).forEach((item, index) => {
    if (privateItem(item.title, packing)) items.splice(Math.min(index, items.length), 0, { ...item, sortOrder: index });
  });
  items.forEach((item, index) => { item.sortOrder = index; });
  const payload: Record<string, unknown> = { id: task.id, projectId: task.projectId };
  for (const field of ['title', 'content', 'desc', 'kind', 'items', 'parentId', 'isAllDay', 'startDate', 'dueDate', 'timeZone', 'reminders', 'tags', 'repeatFlag', 'repeatFrom', 'priority', 'sortOrder'] as const)
    if (task[field] !== undefined) payload[field] = task[field];
  if (stageKey(key)) Object.assign(payload, { items, ...(items.length ? { kind: 'CHECKLIST' } : {}) });
  else {
    const title = packing ? withLocalNotes(titleBody(task.title), value.title) : value.title;
    const fields = kitKey(key) ? (items.length ? { kind: 'CHECKLIST' } : {})
      : { content: value.content, desc: value.desc, kind: value.kind };
    Object.assign(payload, { ...fields, items,
      title: specialContainerKey(key) ? task.title : prefix(task.title) + title + packingSuffix(task.title) });
  }
  await api.updateTask(task.id, payload);
  const verified = await api.getTask(task.projectId, task.id);
  if (!verified || !equal(sharedFor(verified, key, packing), value) || verified.title !== payload.title
    || !equal((verified.items ?? []).map(item => item.title), items.map(item => item.title))
    || verified.parentId !== task.parentId
    || stageKey(key) && ['title', 'content', 'desc'].some(field => verified[field as keyof TickTickTask] !== task[field as keyof TickTickTask]))
    throw new Error('模板同步回读校验失败');
  return verified;
}

// Caller holds the shared TickTick write lock. Only template text is shared;
// stage dates, parent links, tags, progress and each container prefix stay local.
export async function syncTickTickTemplates(api: TickTickApi, rootId: string, connectionId: string,
  options: { mode?: 'content' | 'dates'; packingOnly?: boolean; deferState?: (save: () => Promise<unknown>) => void; resolveIds?: (value: unknown) => unknown;
    completedTasks?: TickTickTask[]; requireCompletionHistory?: boolean } = {}) {
  const pendingSnapshots = new Map<string, unknown>();
  const save = async (key: string, value: unknown) => {
    const snapshot = structuredClone(value);
    if (options.deferState) {
      const registered = pendingSnapshots.has(key);
      pendingSnapshots.set(key, snapshot);
      if (registered) return;
      options.deferState(async () => {
        const snapshot = options.resolveIds ? options.resolveIds(pendingSnapshots.get(key)) : pendingSnapshots.get(key);
        if (key === storageKey) {
          const latest = await kv.get<State>(key), next = snapshot as State;
          return kv.set(key, options.mode === 'dates' ? { ...latest, pairs: latest?.pairs ?? {}, departureDates: next.departureDates }
            : { ...next, departureDates: latest?.departureDates ?? next.departureDates });
        }
        const latest = await kv.get<Record<string, unknown>>(key), next = snapshot as Record<string, unknown>;
        return kv.set(key, options.mode === 'dates' ? { ...latest, rootId, syncedAt: next.syncedAt, dateUpdated: next.dateUpdated, managedTaskIds: next.managedTaskIds, schedules: next.schedules }
          : { ...latest, ...next, dateUpdated: latest?.dateUpdated ?? 0, managedTaskIds: latest?.managedTaskIds ?? [], schedules: latest?.schedules ?? [] });
      });
    } else await kv.set(key, snapshot);
  };
  const storageKey = `ticktick:template-pairs:v1:${connectionId}:${rootId}`;
  const saved = await kv.get<State>(storageKey) ?? { pairs: {} };
  const tasks = await readAllTickTickTasks(api, [0, 2]);
  const templates = options.mode === 'dates' ? {} : templatePairs(tasks, rootId, saved);
  const pairs = options.packingOnly ? Object.fromEntries(Object.entries(templates).filter(([, pair]) => pair.fullText))
    : { ...templates, ...(options.mode === 'dates' ? {} : stageChecklistPairs(tasks, rootId, saved)) };
  const kits = options.mode === 'dates' ? {} : movingKitPairs(tasks, saved);
  const byId = new Map(tasks.map(t => [t.id, t]));
  let updated = 0;
  const conflicts: string[] = [];
  const changedKits = new Set<string>();
  // Resolve travel edits first. Feed a box edit back to travel in this same draft.
  function* passes() {
    yield* Object.entries(pairs);
    yield* Object.entries(kits);
    for (const entry of Object.entries(pairs)) if (changedKits.has(entry[1].ids[1])) yield entry;
  }
  for (const [key, pair] of passes()) {
    const pairTasks = await Promise.all(pair.ids.map(id => api.getTask(byId.get(id)!.projectId, id)));
    if (pairTasks.some(t => !t)) throw new Error('模板任务已变化，请重试');
    if (pairTasks.some(task => pinned(task.title))) throw new Error('模板专属标记在同步期间发生变化，请重试');
    const packing = !pair.fullText && !stageKey(key) && packingTask(pairTasks[1].title);
    const linked = packing || pair.fullText;
    const before = pairTasks.slice();
    const values = pairTasks.map(t => sharedFor(t, key, packing));
    let source = 0;
    if ((stageKey(key) || kitKey(key) || pair.fullText) && !pair.baseline) {
      // Bootstrap by union, preserving duplicate counts and local notes.
      if (pair.fullText && modified(pairTasks[1]) > modified(pairTasks[0])) source = 1;
      const items = [...values[source].items];
      const identity = (title: string) => pair.fullText ? itemBody(title) : title;
      const counts = new Map<string, number>();
      for (const title of items) counts.set(identity(title), (counts.get(identity(title)) ?? 0) + 1);
      for (const title of values[1 - source].items) {
        const count = counts.get(identity(title)) ?? 0;
        if (count) counts.set(identity(title), count - 1);
        else items.push(title);
      }
      const value = { ...values[source], items };
      for (let side = 0; side < 2; side++) if (!equal(values[side], value)) {
        pairTasks[side] = await writeShared(api, pairTasks[side], value, key, packing); updated++;
      }
      values[source] = value;
    } else if (!equal(values[0], values[1])) {
      const changed = values.map(v => !pair.baseline || !equal(v, pair.baseline));
      if (changed[0] !== changed[1]) source = changed[0] ? 0 : 1;
      else {
        const times = pairTasks.map(modified);
        if (!times.every(Number.isFinite) || times[0] === times[1]) {
          if (pair.baseline) { conflicts.push(key); continue; }
          source = 0; // bon approved travel as the initial fallback on 2026-11-01.
        } else source = times[0] > times[1] ? 0 : 1;
      }
      const target = 1 - source, task = pairTasks[target], value = values[source];
      const fresh = await api.getTask(task.projectId, task.id);
      const sourceFresh = await api.getTask(pairTasks[source].projectId, pairTasks[source].id);
      if (version(fresh) !== version(task) || version(sourceFresh) !== version(pairTasks[source])) throw new Error('模板在同步期间发生修改，请重试');
      const links = new Map(pair.itemLinks?.map(ids => [ids[source], ids[target]]));
      const linkedIds = linked ? sharedItems(pairTasks[source], packing).map(item => item.id && links.get(item.id)) : [];
      pairTasks[target] = await writeShared(api, task, value, key, packing, linkedIds);
      updated++;
    }
    pairTasks.forEach((task, side) => {
      if (task === before[side]) return;
      if (kitKey(key)) changedKits.add(task.id);
      Object.assign(byId.get(task.id)!, task);
    });
    if (linked) {
      const [travel, moving] = pairTasks.map(t => sharedItems(t, packing));
      pair.itemLinks = travel.flatMap((item, index) => {
        const other = moving[index]?.id;
        return item.id && other ? [[item.id, other] as [string, string]] : [];
      });
    }
    pair.baseline = values[source];
    saved.pairs[key] = pair;
    await save(storageKey, saved);
  }
  if (conflicts.length) throw new Error(`模板内容有冲突且没有可比较的修改时间：${conflicts.join('、')}；需指定首次来源`);
  // Moving instances follow the resolved templates one way. They never feed
  // trip-specific text back into the reusable templates.
  let instanceUpdated = 0, instanceMatched = 0, dateUpdated = 0;
  const managedTaskIds: string[] = [];
  const schedules: { title: string; departureDate: string; stages: { title: string; date: string; tasks: number }[] }[] = [];
  saved.departureDates ??= {};
  saved.movingInstances ??= {};
  const movingRoots = options.packingOnly ? [] : movingInstanceRoots(tasks);
  if (movingRoots.length && options.mode !== 'dates' && options.requireCompletionHistory && !options.completedTasks)
    throw new Error('搬家完成记录未确认，暂停补建');
  const instanceSync = [];
  saved.movingTrees ??= {};
  const movingTemplate = tasks.find(task => /^搬家模[板版]$/.test(task.title.trim()));
  for (const root of options.mode === 'dates' ? [] : movingRoots) {
    if (!movingTemplate) throw new Error('搬家模板缺失');
    const tree = saved.movingTrees[root.id] ??= { name: root.title, taskIds: {}, itemIds: {} };
    // A specification migration replaces the active category pair, but legacy
    // instance IDs still belong to its original moving-template task.
    const legacyTaskIds = Object.fromEntries(Object.entries(saved.movingInstances[root.id] ?? {})
      .flatMap(([key, id]) => {
        const pair = saved.pairs[key] ?? pairs[key];
        return pair ? [[pair.ids[1], id]] : [];
      }));
    const parsed = movingDepartureDate(root.title, calendarDateInTimeZone(new Date().toISOString())!);
    const previous = saved.departureDates[root.id];
    const departureDate = previous?.suffix === root.title.trim().split('-').at(-1) ? previous.date : parsed;
    const result = await syncMovingInstance({ api, tasks, templateRoot: movingTemplate, root, state: tree,
      legacyTaskIds, departureDate, completedTasks: options.completedTasks, persist: () => save(storageKey, saved) });
    instanceSync.push(result); instanceMatched += result.matched; instanceUpdated += result.updated;
  }
  // Apply dates after text synchronization, using fresh tasks to retain new content.
  for (const root of options.mode === 'content' ? [] : movingRoots) {
    if (movingTaskClosed(root, tasks)) continue;
    const today = calendarDateInTimeZone(new Date().toISOString())!;
    const parsed = movingDepartureDate(root.title, today);
    if (!parsed) continue;
    const suffix = root.title.trim().split('-').at(-1)!;
    const previous = saved.departureDates[root.id];
    const departureDate = previous?.suffix === suffix ? previous.date : parsed;
    const stages = tasks.filter(t => t.parentId === root.id && !movingTaskClosed(t, tasks));
    const planned = stages.map(stage => {
      const date = relativeStageDate(movingTaskTitle(stage.title), departureDate);
      const descendants = [stage];
      const visited = new Set([stage.id]);
      for (let i = 0; i < descendants.length; i++) {
        for (const child of tasks.filter(t => t.parentId === descendants[i].id)) {
          if (visited.has(child.id)) throw new Error('搬家子任务存在循环关联');
          visited.add(child.id); descendants.push(child);
        }
      }
      return { stage, date, descendants };
    });
    const freshRoot = await api.getTask(root.projectId, root.id);
    if (!freshRoot || freshRoot.title !== root.title) throw new Error('搬家标题日期已变化，请重试');
    saved.departureDates[root.id] = { suffix, date: departureDate };
    await save(storageKey, saved);
    managedTaskIds.push(root.id);
    for (const { date, descendants } of planned) for (const task of descendants) {
      if (movingTaskClosed(task, tasks)) continue;
      const fresh = await api.getTask(task.projectId, task.id);
      if (!fresh || fresh.parentId !== task.parentId) throw new Error('搬家子任务层级已变化，请重试');
      if (await updateRoutineTaskDate(api, fresh, date, true, true)) dateUpdated++;
      managedTaskIds.push(task.id);
    }
    schedules.push({ title: root.title, departureDate, stages: planned.map(p => ({ title: p.stage.title, date: p.date, tasks: p.descendants.length })) });
  }
  const stageChecklists = Object.entries(pairs).filter(([key]) => stageKey(key)).map(([key, pair]) => ({ stage: key.slice(6), items: pair.baseline?.items ?? [] }));
  const result = { instanceSync, instanceCreated: instanceSync.reduce((sum, instance) => sum + instance.created, 0), stageChecklists, matched: Object.keys(pairs).length + Object.keys(kits).length, updated, movingInstances: movingRoots.length, instanceMatched, instanceUpdated, dateUpdated, managedTaskIds, schedules };
  if (!options.packingOnly) await save('ticktick:template-sync-status:v1', { ...result, rootId, syncedAt: new Date().toISOString(),
    instanceTitles: movingRoots.map(root => root.title) });
  return result;
}
