import { wornIndoors } from './warmth';
import { itemLabel } from './wardrobe';
import { feelingEntries } from './feelings';
import { matchesDay } from './weatherLoader';
import type { WearRecord, WeatherSnapshot } from './types';
import { dailyWeatherLabel, weatherSymbol } from '../utils/weather';
import { cityLabel } from '../utils/sceneCities';

export default function WearDetails({ record, dayWeather = null }: { record: WearRecord; dayWeather?: WeatherSnapshot | null }) {
  const { context } = record;
  const weather = record.weather ?? (matchesDay(context, dayWeather) ? dayWeather : null);
  const actualWeather = context.manualWeather;
  return <div className="clothes-record-details">
    {record.notes && <p className="clothes-muted" style={{ whiteSpace: 'pre-wrap' }}>{record.notes}</p>}
    <p className="clothes-muted" aria-label="当天地点与天气">{[cityLabel(context.location),
      actualWeather ? `${actualWeather.rain ? '🌧️ 有雨' : '无雨'} · ${actualWeather.temperature}℃` : weather ? `${record.weather ? '' : '当日 '}${weatherSymbol(weather.code)?.icon ?? ''} ${dailyWeatherLabel(weather)}`.trim() : '天气未记录'].filter(Boolean).join(' · ')}</p>
    <p className="clothes-muted" aria-label="当天场景">{[context.scene ?? '场景未记录', context.active ? '运动／多走路' : context.active === false ? '日常活动' : null].filter(Boolean).join(' · ')}</p>
    {[...record.items, ...(record.layers ?? [])].some(piece => piece.indoor !== undefined) && <p className="clothes-muted">室内穿着 · {[...record.items.map(item => ({ ...item, name: itemLabel(item) })), ...(record.layers ?? [])].filter(piece => wornIndoors(piece, record.indoorCoat)).map(piece => piece.name).join('、') || '未选衣物'}</p>}
    {record.kind !== 'styled' && record.indoorTemperature !== undefined && <p className="clothes-muted">室内：{record.indoor ?? '未记录'}{record.indoorTemperature != null && `（${record.indoorTemperature}℃）`}</p>}
    {record.kind !== 'styled' && (feelingEntries(record).length ? feelingEntries(record).map((entry) => <p className="clothes-muted" key={entry.period}>
      {entry.period}{entry.indoor && <> · 室内：{entry.indoor}{entry.indoorTemperature != null && `（${entry.indoorTemperature}℃）`}</>}
      {record.purpose !== '睡觉' && <> · 室外：{entry.outdoor ?? '未记录'}{entry.outdoorTemperature != null && `（${entry.outdoorTemperature}℃）`} · 骑车：{entry.cycling ?? '未记录'}</>}
    </p>) : record.indoorTemperature === undefined ? <p className="clothes-muted">体感未记录</p> : null)}
  </div>;
}
