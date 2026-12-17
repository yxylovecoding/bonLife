import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClothesError, clothesRequest } from './client';
import { loadWeather, fillWeather } from './weatherLoader';
import { emptyContext } from './rules';
import { parseCurrentWeather, weatherQuery } from './currentWeather';

vi.mock('./client', () => ({
  clothesRequest: vi.fn(),
  ClothesError: class extends Error { constructor(message: string, public status: number) { super(message); } },
}));
const date = '2026-12-17', timezone = 'Asia/Shanghai';
const location = { latitude: 23.12912, longitude: 113.2641, name: '广州', source: 'calendar' as const };
const context = { ...emptyContext(date, timezone), location };
const data = {
  current: { temperature_2m: 20, apparent_temperature: 21 },
  hourly: { time: [date + 'T10:00', date + 'T16:00'], temperature_2m: [19, 23] },
  daily: { time: [date], temperature_2m_min: [12], temperature_2m_max: [24], apparent_temperature_min: [10],
    precipitation_sum: [2], wind_speed_10m_max: [17], weather_code: [61] },
};
const query = weatherQuery(location, date, timezone);
const weather = parseCurrentWeather(data, query);
const missing = { weather: null, stale: true, error: '天气更新失败' };

describe('穿搭天气联动', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T03:30:00Z'));
    vi.mocked(clothesRequest).mockReset().mockResolvedValue(missing);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it('页面和编辑共用同一请求，服务端不可用时只查询公开天气字段并缓存半小时', async () => {
    const direct = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(data));
    vi.stubGlobal('fetch', direct);
    const [today, draft] = await Promise.all([loadWeather(location, date, timezone), loadWeather(location, date, timezone)]);
    expect(today).toEqual(draft);
    expect(today).toMatchObject({ stale: false, weather: { date, temperature: 20, periodTemperatures: { 上午: 19, 下午: 23 } } });
    await loadWeather(location, date, timezone);
    expect(clothesRequest).toHaveBeenCalledTimes(1);
    expect(direct).toHaveBeenCalledTimes(1);
    const [url, init] = direct.mock.calls[0];
    expect(url.origin).toBe('https://api.open-meteo.com');
    expect(url.searchParams.get('latitude')).toBe('23.129');
    expect(url.searchParams.has('name')).toBe(false);
    expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(init.headers).toBeUndefined();
    vi.setSystemTime(new Date('2026-12-17T04:01:00Z'));
    vi.mocked(clothesRequest).mockResolvedValue({ weather, stale: false });
    await loadWeather(location, date, timezone);
    expect(clothesRequest).toHaveBeenCalledTimes(2);
    expect(direct).toHaveBeenCalledTimes(1);
  });
  it('登录失效、过去和未来的日期不发起当天实况请求', async () => {
    const direct = vi.fn();
    vi.stubGlobal('fetch', direct);
    vi.mocked(clothesRequest).mockRejectedValueOnce(new ClothesError('登录已过期', 401));
    await expect(loadWeather({ ...location, latitude: 40 }, date, timezone)).rejects.toMatchObject({ status: 401 });
    await loadWeather(location, '2026-12-16', timezone);
    await loadWeather(location, '2026-12-18', timezone);
    expect(direct).not.toHaveBeenCalled();
  });
  it('错误日期、服务拒绝或字段缺失时保留旧快照', async () => {
    const old = { ...missing, weather: { ...weather, latitude: 41 } };
    vi.mocked(clothesRequest).mockResolvedValue(old);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ...data, daily: { ...data.daily, time: ['2026-12-18'] } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 })).mockResolvedValueOnce(Response.json({})));
    for (let i = 0; i < 3; i++) expect(await loadWeather({ ...location, latitude: 41 }, date, timezone)).toEqual(old);
  });
  it('天气晚到只补同一地点同一天缺失的温度，不改已有观察、手填天气或原记录', () => {
    const entry = { indoor: null, outdoor: '舒适' as const, indoorTemperature: null, outdoorTemperature: null };
    const draft = { context, weather: null, feelings: { 上午: entry, 下午: { ...entry, outdoorTemperature: 18 }, 晚上: entry } };
    const updated = fillWeather(draft, weather);
    expect(updated.weather).toEqual(weather);
    expect(updated.feelings.上午.outdoorTemperature).toBe(19);
    expect(updated.feelings.下午.outdoorTemperature).toBe(18);
    expect(updated.feelings.晚上.outdoorTemperature).toBeNull();
    expect(draft.feelings.上午.outdoorTemperature).toBeNull();
    expect(fillWeather(draft, { ...weather, latitude: 40 })).toBe(draft);
    expect(fillWeather(draft, { ...weather, date: '2026-12-16' })).toBe(draft);
    expect(fillWeather({ ...draft, context: { ...context, manualWeather: { temperature: 19, rain: true } } }, weather).weather).toBeNull();
    expect(fillWeather(updated, { ...weather, temperature: 99 })).toBe(updated);
  });
});
