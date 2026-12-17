import { clothesRequest, ClothesError } from './client';
import { currentWeatherUrl, parseCurrentWeather, weatherQuery, type WeatherQuery } from './currentWeather';
import { outdoorTemperatureForPeriod } from './feelings';
import { deviceDate } from './rules';
import { DAY_PERIODS, type ClothesDayContext, type WeatherSnapshot, type WearFeelings } from './types';
import { accountRequestHeaders } from '../utils/authClient';

export interface WeatherResult { weather: WeatherSnapshot | null; stale: boolean; error?: string }
const pending = new Map<string, Promise<WeatherResult>>();
const recent = new Map<string, WeatherSnapshot>();

async function load(query: WeatherQuery): Promise<WeatherResult> {
  const today = query.date === deviceDate(new Date(), query.timezone);
  let result: WeatherResult;
  try {
    result = await clothesRequest<WeatherResult>('GET', { view: 'weather', ...query });
  } catch (error) {
    if (!today || (error instanceof ClothesError && error.status < 500)) throw error;
    result = { weather: null, stale: true, error: '天气更新失败' };
  }
  if (!today || (result.weather && !result.stale)) return result;
  try {
    // Public forecast only. Never forward the BonClothes session or request headers.
    const response = await fetch(currentWeatherUrl(query), { credentials: 'omit', referrerPolicy: 'no-referrer',
      redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (!response.ok) return result;
    const weather = parseCurrentWeather(await response.json(), query);
    return { weather, stale: false };
  } catch { return result; }
}

// A dialog opened while Today is still loading joins the same request.
export function loadWeather(location: NonNullable<ClothesDayContext['location']>, date: string, timezone: string) {
  const query = weatherQuery(location, date, timezone);
  const key = JSON.stringify([accountRequestHeaders()['X-BonBills-Account'], query]);
  for (const [id, snapshot] of recent) {
    const age = Date.now() - Date.parse(snapshot.fetchedAt);
    if (!(age >= 0 && age < 30 * 60000)) recent.delete(id);
  }
  const cached = recent.get(key);
  if (cached) return Promise.resolve<WeatherResult>({ weather: cached, stale: false });
  const existing = pending.get(key);
  if (existing) return existing;
  const request = load(query).then(result => {
    if (!result.stale && result.weather) recent.set(key, result.weather);
    return result;
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

export function matchesDay(context: Pick<ClothesDayContext, 'location' | 'date' | 'timezone'>, weather: WeatherSnapshot | null): weather is WeatherSnapshot {
  const city = context.location;
  return !!(weather && city && context.date === weather.date && context.timezone === weather.timezone
    && Math.abs(weather.latitude - city.latitude) < .001 && Math.abs(weather.longitude - city.longitude) < .001);
}

export function fillWeather<T extends { context: ClothesDayContext; weather: WeatherSnapshot | null; feelings?: WearFeelings; purpose?: string }>(
  record: T, weather: WeatherSnapshot | null,
): T {
  if (record.weather || record.context.manualWeather || !matchesDay(record.context, weather)) return record;
  const feelings = { ...record.feelings };
  if (record.purpose !== '睡觉') for (const period of DAY_PERIODS) {
    const existing = feelings[period];
    if (existing && existing.outdoorTemperature == null) {
      const temperature = outdoorTemperatureForPeriod(record.context, weather, period, null);
      if (temperature != null) feelings[period] = { ...existing, outdoorTemperature: temperature };
    }
  }
  return { ...record, weather, ...(record.feelings ? { feelings } : {}) };
}
