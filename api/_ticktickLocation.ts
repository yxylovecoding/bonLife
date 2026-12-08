import { validDate } from '../src/utils/internship.js';
import { cityLabel, readSceneCity } from '../src/utils/sceneCities.js';
import type { LivingKind, SceneCity } from '../src/models/types.js';
import type { TickTickTask } from './_ticktickTrips.js';

const cityName = (name: string) => name.normalize('NFKC').trim().toLowerCase().split('·')[0].trim().replace(/市$/, '');
const tagName = (name: string) => name.normalize('NFKC').trim().toLowerCase();
const labels = (task: TickTickTask) => (task.tags ?? []).map(tag => tag.normalize('NFKC').trim());
interface LocationCalendar {
  tagMap?: Record<string, unknown>;
  workingMap?: Record<string, boolean>;
  livingKindMap?: Record<string, LivingKind>;
  cityMap?: Record<string, SceneCity | null>;
  locationCities?: SceneCity[];
  dayOverrides?: Record<string, { city?: SceneCity }>;
  locationTags?: string[];
  bonCalLocations?: Record<string, { error?: string }>;
}
const calendar = (state: unknown) => (state ?? {}) as LocationCalendar;
const sceneTags = new Set(['寄', '居', '旅', '休', '班']);
interface LocationDay { scene: unknown; city: string; working?: boolean; livingKind?: LivingKind; unavailable: boolean }
interface LocationIndex { members?: Set<string>; known: Set<string>; scenes: Set<string>; dates: string[]; days: Map<string, LocationDay> }
const indexes = new WeakMap<object, LocationIndex>();
function buildIndex(state: unknown): LocationIndex {
  const value = calendar(state);
  const explicit = value.locationTags?.map(tagName);
  const known = new Set(explicit ?? ['北京', '广州', '上海', '天津', '重庆', '香港', '澳门',
    ...(value.locationCities ?? []).map(cityLabel), ...Object.values(value.cityMap ?? {}).map(cityLabel),
    ...Object.values(value.dayOverrides ?? {}).map(day => cityLabel(day.city))].map(cityName));
  const scenes = new Set(explicit ? explicit.filter(tag => sceneTags.has(tag)) : [...sceneTags, '寓']);
  for (const tag of scenes) known.delete(tag);
  known.delete('日子');
  const dates = [...new Set([...Object.keys(value.tagMap ?? {}), ...Object.keys(value.cityMap ?? {}),
    ...Object.keys(value.dayOverrides ?? {}), ...Object.keys(value.workingMap ?? {}), ...Object.keys(value.livingKindMap ?? {}),
    ...Object.keys(value.bonCalLocations ?? {})])].filter(validDate).sort();
  const days = new Map(dates.map(date => {
    const city = readSceneCity(value.dayOverrides?.[date]?.city) ?? readSceneCity(value.cityMap?.[date]);
    return [date, { scene: value.tagMap?.[date], city: city ? cityName(cityLabel(city)) : '', working: value.workingMap?.[date],
      livingKind: value.livingKindMap?.[date], unavailable: Boolean(value.bonCalLocations?.[date]?.error) }];
  }));
  return { members: explicit ? new Set(explicit) : undefined, known, scenes, dates, days };
}
// Every run supplies an immutable calendar/tag snapshot. Cache only by that
// object's lifetime; no account data or previous run is used as a fallback.
function indexFor(state: unknown): LocationIndex {
  if (!state || typeof state !== 'object') return buildIndex(state);
  let index = indexes.get(state);
  if (!index) { index = buildIndex(state); indexes.set(state, index); }
  return index;
}
function constraints(task: TickTickTask, index: LocationIndex) {
  const tags = labels(task).map(index.members ? tagName : cityName).filter(tag => !index.members || index.members.has(tag));
  return { scenes: tags.filter(tag => index.scenes.has(tag)),
    cities: tags.filter(tag => index.known.has(tag)).map(tag => tag.replace(/市$/, '')) };
}

export function taskCityTags(task: TickTickTask, state: unknown): string[] {
  return constraints(task, indexFor(state)).cities;
}

export function taskSceneTags(task: TickTickTask, state: unknown): string[] {
  return constraints(task, indexFor(state)).scenes;
}

export function hasTaskLocation(task: TickTickTask, state: unknown): boolean {
  const { scenes, cities } = constraints(task, indexFor(state));
  return scenes.length > 0 || cities.length > 0;
}

export function taskLocationUnavailable(task: TickTickTask, state: unknown, date: string): boolean {
  const index = indexFor(state);
  return matchLocation(index, date, constraints(task, index)) === undefined;
}

export function taskLocationAllowed(task: TickTickTask, state: unknown, date: string): boolean {
  const index = indexFor(state);
  return matchLocation(index, date, constraints(task, index)) === true;
}

function matchesScene(day: LocationDay | undefined, scenes: string[]): boolean | undefined {
  if (!scenes.length) return true;
  if ((scenes.includes('寄') && day?.scene === 'home') || (scenes.includes('旅') && day?.scene === 'travel')) return true;

  const residential = scenes.includes('居') || scenes.includes('寓');
  if (residential && day?.scene !== 'school' && day?.scene !== 'intern') return false;

  const work = scenes.includes('班'), rest = scenes.includes('休');
  if (!work && !rest) return residential;
  const matchesWork = work ? day?.working : false;
  const matchesRest = rest ? day?.livingKind !== undefined && day.livingKind === 'rest' : false;
  if (matchesWork === true || matchesRest) return true;
  // Attendance narrows 居 only. 寄 and 旅 stay eligible without attendance data.
  return matchesWork === undefined || (rest && day?.livingKind === undefined) ? undefined : false;
}
function matchLocation(index: LocationIndex, date: string, { scenes, cities }: ReturnType<typeof constraints>): boolean | undefined {
  if (!scenes.length && !cities.length) return true;
  if (!validDate(date)) return false;
  const day = index.days.get(date);
  if (cities.length && !day?.unavailable && (!day?.city || !cities.includes(day.city))) return false;
  const scene = matchesScene(day, scenes);
  if (cities.length && day?.unavailable && scene !== false) return undefined;
  return scene;
}

const calendarWeekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

export type LocationDateSeek = { date: string } | { blocked: true } | { none: true };

export function seekTaskLocationDate(task: TickTickTask, state: unknown, from: string, weekdays?: readonly number[] | null): LocationDateSeek {
  return findDate(task, indexFor(state), from, weekdays);
}

export function nextTaskLocationDate(task: TickTickTask, state: unknown, from: string, weekdays?: readonly number[] | null): string | null {
  const found = seekTaskLocationDate(task, state, from, weekdays);
  return 'date' in found ? found.date : null;
}
function findDate(task: TickTickTask, index: LocationIndex, from: string, weekdays?: readonly number[] | null): LocationDateSeek {
  const alternatives = constraints(task, index);
  if (!alternatives.scenes.length && !alternatives.cities.length) return { date: from };
  // A fixed weekday is not a candidate on any other day, even when that day
  // is unconfirmed. Only a matching weekday can stop the search.
  const allowed = weekdays?.length ? new Set(weekdays) : null;
  let low = 0, high = index.dates.length;
  while (low < high) { const middle = (low + high) >>> 1; if (index.dates[middle] < from) low = middle + 1; else high = middle; }
  for (let i = low; i < index.dates.length; i++) {
    const date = index.dates[i];
    if (allowed && !allowed.has(calendarWeekday(date))) continue;
    const match = matchLocation(index, date, alternatives);
    if (match === true) return { date };
    // This date could match once the missing data is confirmed. Keep the pending date.
    if (match === undefined) return { blocked: true };
  }
  return { none: true };
}
export function createTaskLocationDateFinder(state: unknown) {
  const index = buildIndex(state);
  return (task: TickTickTask, from: string, weekdays?: readonly number[] | null) => {
    const found = findDate(task, index, from, weekdays);
    return 'date' in found ? found.date : null;
  };
}
