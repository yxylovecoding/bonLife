import { kv } from './_accountKv.js';
import { currentWeatherUrl, parseCurrentWeather, weatherQuery } from '../src/clothes/currentWeather.js';
import { upstream, WeatherRequestError, weatherFailureDetails } from './_weatherClient.js';
export { upstream } from './_weatherClient.js';
import { createHash } from 'node:crypto';
import { readBonCalEvents } from './_bonCal/service.js';
import { deviceDate } from '../src/clothes/rules.js';
import { nextCalendarDate } from '../src/utils/outlookCalendar.js';
import type { ClothesCalendar, ClothesLocation, WeatherSnapshot } from '../src/clothes/types.js';

export const ITEMS_KEY = 'bonclothes:items:v1';
export const CONTEXTS_KEY = 'bonclothes:contexts:v1';
export const WEAR_KEY = 'bonclothes:wear:v1';
export const photoKey = (id: string) => `bonclothes:photo:v1:${id}`;
export const receiptKey = (id: string) => `bonclothes:mutation:v1:${id}`;
export const signature = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// One atomic transaction covers revision checks, immutable photo storage, item snapshots and retry receipts.
export const SAVE_CLOTHES = `
local receipt = redis.call('GET', KEYS[2])
if receipt then
  local previous = cjson.decode(receipt)
  if previous.signature ~= ARGV[7] then return {-3, ''} end
  return {1, cjson.encode(previous.value)}
end
local raw = redis.call('HGET', KEYS[1], ARGV[1])
local revision = ''
if raw then revision = cjson.decode(raw).revision end
if revision ~= ARGV[2] then return {0, raw or ''} end
for _, check in ipairs(cjson.decode(ARGV[6])) do
  local item = redis.call('HGET', KEYS[3], check.id)
  if not item then return {-2, ''} end
  item = cjson.decode(item)
  if item.deleted or (item.status ~= '可穿' and item.status ~= '待洗') or item.revision ~= check.revision then return {-2, ''} end
end
if KEYS[4] ~= '' then
  if ARGV[5] ~= '' then redis.call('SET', KEYS[4], ARGV[5], 'NX')
  elseif redis.call('EXISTS', KEYS[4]) == 0 then return {-1, ''} end
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[4])
redis.call('SET', KEYS[2], cjson.encode({signature=ARGV[7], value=cjson.decode(ARGV[4])}), 'EX', 2592000)
return {1, ARGV[4]}
`;

export async function searchCities(query: string): Promise<ClothesLocation[]> {
  const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
  url.search = new URLSearchParams({ name: query, count: '10', language: 'zh', format: 'json' }).toString();
  let result = await upstream(url) as { results?: { name: string; admin1?: string; country?: string; latitude: number; longitude: number; timezone?: string }[] };
  // Some Chinese cities are indexed only by their full municipal name.
  if (!result.results?.length && /^[\u4e00-\u9fff]{2,8}$/.test(query) && !query.endsWith('市')) {
    url.searchParams.set('name', `${query}市`);
    result = await upstream(url);
  }
  return (result.results ?? []).filter((city) => Number.isFinite(city.latitude) && Number.isFinite(city.longitude))
    .map((city) => ({ name: [...new Set([city.name, city.admin1, city.country].filter(Boolean))].join(' · '),
      latitude: city.latitude, longitude: city.longitude, timezone: city.timezone, source: 'manual' as const }));
}
let weatherRetryAt = 0;
export async function readWeather(location: ClothesLocation, date: string, timezone: string) {
  const query = weatherQuery(location, date, timezone);
  const { latitude, longitude } = query;
  const key = `bonclothes:weather:v1:${latitude}:${longitude}:${date}:${timezone}`;
  const saved = await kv.get<WeatherSnapshot>(key);
  if (date < deviceDate(new Date(), timezone)) return { weather: saved, stale: false };
  if (saved && Date.now() - Date.parse(saved.fetchedAt) < 30 * 60 * 1000) return { weather: saved, stale: false };
  try {
    if (Date.now() < weatherRetryAt) return { weather: saved, stale: true, error: '天气更新失败' };
    const data = await upstream(currentWeatherUrl(query));
    const weather = parseCurrentWeather(data, query);
    // Keep the observed day's weather for later reviews; never relabel live weather as a past day.
    try { await kv.set(key, weather); }
    catch { console.warn('[clothes-weather-failure]', { stage: 'cache-write' }); }
    return { weather, stale: false };
  } catch (error) {
    if (error instanceof WeatherRequestError && error.status === 429) weatherRetryAt = Date.now() + 10 * 60000;
    console.warn('[clothes-weather-failure]', JSON.stringify({ stage: 'request', ...weatherFailureDetails(error) }));
    return { weather: saved, stale: true, error: '天气更新失败' };
  }
}
export async function readClothesCalendar(date: string, timezone: string): Promise<ClothesCalendar> {
  const archiveKey = `bonclothes:calendar-history:v1:${date}:${timezone}`;
  const saved = await kv.get<ClothesCalendar>(archiveKey);
  if (date < deviceDate(new Date(), timezone) && saved) return saved;
  try {
    const result = await readBonCalEvents(date, nextCalendarDate(date), timezone, ['玩', '课']);
    const value = { ...result, events: result.events.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title)) };
    if (date <= deviceDate(new Date(), timezone) && result.connected) await kv.set(archiveKey, value);
    return value;
  } catch { throw new Error('日历更新失败'); }
}
