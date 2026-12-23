import { readBonCalViewReadOnly } from './_bonCal/repository.js';
import { readCalendarLocations } from './_bonCal/locations.js';
import { dateRange, resolveCalendarState, shiftDay } from '../src/boncal/daily.js';
import { calendarEventOverlaps, type OutlookDayEvent } from '../src/boncal/events.js';
import { readDailyWeather } from './_dailyWeather.js';
import { dailyWeatherLabel } from '../src/utils/weather.js';
import type { WeatherSnapshot } from '../src/clothes/types.js';

export interface BonLifeCalendarAgenda { id: string; title: string; time: string | null }
export interface BonLifeCalendarRecord {
  date: string; scene: string | null; cities: string[]; agenda: BonLifeCalendarAgenda[]; recorded: boolean;
}
export interface BonLifeWeatherRecord {
  date: string; city: string; summary: string; stale?: boolean; updatedAt?: number;
}
export interface BonLifeCalendarResult {
  completeness: 'complete' | 'partial'; records: BonLifeCalendarRecord[]; updatedAt: string;
}
export interface BonLifeWeatherResult {
  completeness: 'complete' | 'partial'; records: BonLifeWeatherRecord[]; updatedAt: string;
}

function localTime(value: string): string | null {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(time));
}

function eventKey(event: OutlookDayEvent): string {
  return JSON.stringify([event.sourceName, event.uid, event.recurrenceId, event.startDate, event.endDate, event.title]);
}

function agendaId(event: OutlookDayEvent, index: number): string {
  if (event.uid) return `${event.uid}${event.recurrenceId ? `:${event.recurrenceId}` : ''}`;
  return `${event.sourceName ?? event.calendar}:${event.startDate}:${index}`;
}

function agendaFor(events: OutlookDayEvent[], date: string): BonLifeCalendarAgenda[] {
  const next = shiftDay(date, 1);
  const seen = new Set<string>();
  return events.filter(event => calendarEventOverlaps(event, date, next)).map((event, index) => {
    let id = agendaId(event, index);
    if (seen.has(id)) id = `${id}:${index}`;
    seen.add(id);
    return { id, title: event.title, time: event.allDay ? null : localTime(event.startDate) };
  });
}

function coversRange(snapshots: Array<{ startDate: string; endDate: string }>, start: string, endExclusive: string): boolean {
  let cursor = start;
  for (const snapshot of [...snapshots].sort((left, right) => left.startDate.localeCompare(right.startDate))) {
    if (snapshot.endDate <= cursor) continue;
    if (snapshot.startDate > cursor) return false;
    if (snapshot.endDate > cursor) cursor = snapshot.endDate;
    if (cursor >= endExclusive) return true;
  }
  return false;
}

export async function readBonLifeCalendarMonth(start: string, end: string): Promise<BonLifeCalendarResult> {
  const view = await readBonCalViewReadOnly();
  const calendar = resolveCalendarState({ config: view.config }, view.calendar);
  const locations = await readCalendarLocations(start, end, calendar, view, { readOnly: true });
  const endExclusive = shiftDay(end, 1);
  const connectionId = view.connection?.id;
  const status = view.status;
  const syncSucceeded = Boolean(connectionId && status?.connectionId === connectionId && !status.error && status.syncedAt);
  const saved = view.snapshots;
  const matching = saved && saved.connectionId === connectionId && Array.isArray(saved.snapshots) ? saved.snapshots : [];
  const snapshots = matching.filter(snapshot => snapshot.startDate < endExclusive && snapshot.endDate > start);
  const covered = coversRange(matching, start, endExclusive);
  const events = [...new Map(snapshots.flatMap(snapshot => snapshot.events ?? [])
    .filter(event => calendarEventOverlaps(event, start, endExclusive))
    .map(event => [eventKey(event), event])).values()];
  const planDays = new Set(Object.values(view.plans ?? {}).flatMap(plan => Object.keys(plan?.days ?? {})));
  const records: BonLifeCalendarRecord[] = dateRange(start, end).map(date => {
    const day = locations[date];
    return {
      date,
      scene: day?.scene ?? null,
      cities: [...new Set((day?.locations ?? []).map(location => location.name).filter(Boolean))],
      agenda: agendaFor(events, date),
      recorded: Boolean(view.contexts?.[date] || planDays.has(date)),
    };
  });
  const incomplete = Object.values(locations).some(day => Boolean(day.error) || (day.unresolved?.length ?? 0) > 0)
    || !syncSucceeded || !covered;
  return { completeness: incomplete ? 'partial' : 'complete', records, updatedAt: new Date().toISOString() };
}

function weatherUpdatedAt(weather: WeatherSnapshot): number | undefined {
  const value = Date.parse(weather.fetchedAt);
  return Number.isFinite(value) ? value : undefined;
}

export async function readBonLifeCalendarWeather(date: string): Promise<BonLifeWeatherResult> {
  const view = await readBonCalViewReadOnly();
  const calendar = resolveCalendarState({ config: view.config }, view.calendar);
  const locations = await readCalendarLocations(date, date, calendar, view, { readOnly: true });
  const day = locations[date];
  const entries = day?.locations ?? [];
  const results = await Promise.all(entries.map(async location => {
    try {
      const forecast = await readDailyWeather(location, date, date, location.timezone ?? 'Asia/Shanghai', { readOnly: true });
      return { location, weather: forecast.days[date] ?? null, stale: forecast.stale, error: forecast.error };
    } catch {
      return { location, weather: null, stale: true, error: '天气更新失败' };
    }
  }));
  const seenCities = new Set<string>();
  const records: BonLifeWeatherRecord[] = [];
  for (const result of results) {
    if (!result.weather || seenCities.has(result.location.name)) continue;
    seenCities.add(result.location.name);
    const updatedAt = weatherUpdatedAt(result.weather);
    records.push({
      date, city: result.location.name, summary: dailyWeatherLabel(result.weather),
      ...(result.stale ? { stale: true } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  }
  const incomplete = entries.length === 0 || Boolean(day?.error) || (day?.unresolved?.length ?? 0) > 0
    || results.some(result => !result.weather || result.stale || Boolean(result.error));
  return { completeness: incomplete ? 'partial' : 'complete', records, updatedAt: new Date().toISOString() };
}
