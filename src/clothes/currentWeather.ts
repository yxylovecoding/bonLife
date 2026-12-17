import type { DayPeriod, WeatherSnapshot } from './types.js';

export interface WeatherQuery { latitude: number; longitude: number; date: string; timezone: string }

export function weatherQuery({ latitude, longitude }: Pick<WeatherQuery, 'latitude' | 'longitude'>, date: string, timezone: string): WeatherQuery {
  return { latitude: Number(latitude.toFixed(3)), longitude: Number(longitude.toFixed(3)), date, timezone };
}

export function currentWeatherUrl({ latitude, longitude, date, timezone }: WeatherQuery) {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({ latitude: String(latitude), longitude: String(longitude), timezone,
    current: 'temperature_2m,apparent_temperature,precipitation,wind_speed_10m',
    hourly: 'temperature_2m',
    daily: 'temperature_2m_min,temperature_2m_max,apparent_temperature_min,precipitation_sum,wind_speed_10m_max,weather_code',
    start_date: date, end_date: date }).toString();
  return url;
}

type CurrentForecast = {
  current?: Record<string, number>; daily?: { time?: string[]; [key: string]: number[] | string[] | undefined };
  hourly?: { time?: unknown[]; temperature_2m?: unknown[] };
};

export function parseCurrentWeather(data: CurrentForecast, { latitude, longitude, date, timezone }: WeatherQuery): WeatherSnapshot {
  const current = data.current, daily = data.daily;
  const fields = [current?.temperature_2m, current?.apparent_temperature, daily?.temperature_2m_min?.[0],
    daily?.temperature_2m_max?.[0], daily?.apparent_temperature_min?.[0], daily?.precipitation_sum?.[0], daily?.wind_speed_10m_max?.[0]];
  if (!fields.every((v): v is number => typeof v === 'number' && Number.isFinite(v)) || daily?.time?.[0] !== date) {
    throw new Error('天气数据不完整');
  }
  const [temperature, apparent, min, max, apparentMin, precipitation, wind] = fields;
  const typicalHours: Record<DayPeriod, number> = { 早晨: 9, 上午: 10, 中午: 13, 下午: 16, 晚上: 20 };
  const hourlyTemperatures = new Map<number, number>();
  const temperatures = data.hourly?.temperature_2m;
  if (Array.isArray(data.hourly?.time) && Array.isArray(temperatures)) {
    data.hourly.time.forEach((time: unknown, index: number) => {
      const value = temperatures[index];
      if (typeof time !== 'string' || !time.startsWith(`${date}T`) || typeof value !== 'number' || !Number.isFinite(value)) return;
      hourlyTemperatures.set(Number(time.slice(11, 13)), value);
    });
  }
  const periodTemperatures = Object.fromEntries(Object.entries(typicalHours).flatMap(([period, hour]) => {
    const temperature = hourlyTemperatures.get(hour);
    return temperature === undefined ? [] : [[period, temperature]];
  })) as Partial<Record<DayPeriod, number>>;
  const weather: WeatherSnapshot = { date, timezone, latitude, longitude, fetchedAt: new Date().toISOString(),
    temperature, apparent, min, max, apparentMin, precipitation, wind,
    ...(typeof daily.weather_code?.[0] === 'number' ? { code: daily.weather_code[0] } : {}),
    ...(Object.keys(periodTemperatures).length ? { periodTemperatures } : {}) };
  return weather;
}
