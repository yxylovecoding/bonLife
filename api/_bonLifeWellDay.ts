// TEA-14557 健康首页日汇总（well/day）只读查询支撑（健康首页日汇总 R1，军师 01a2a4b0 第 1 项；
// 首审修正：护理推算第四参对齐 LifeCalendar.tsx:87 的 { ...skinHistory, ...entries } 合并——
// 仅传上年历史会漏掉本年已保存皮肤记录（当天不填也应有个人方案），或让旧方案越过新记录）：
// 按绑定账号复用网页 _bonLifeRoute.ts 年视图同源 kv 读取——年记录（entriesKey(year)）、化妆合并
// （hydrateMakeupEntries）、上年皮肤历史（entriesKey(year-1) 的 skin: 字段）、设置（LIFE_SETTINGS_KEY）
// 与经期快照（readPeriodDays，经 _bonLife.ts 账号隔离 kv）。日汇总组装与网页 LifeWellCalendar.tsx 同源：
// wellCalendarDay（皮肤/眼睛/身体/情绪摘要与当日个人方案）、makeupSummary（日级化妆，天然去重——
// wellDay 已把条目级化妆提升到日级）、visibleCycleDay（经期区分记录与预计，过去预测不回填）。
// 只返回所选日；不新建表、不触发同步、不用心情填充整日。任一来源读取失败向上传播为错误，
// 绝不以空记录冒充 complete（缺源不得显示空日）。
import { kv as accountKv } from './_accountKv.js';
import { LIFE_SETTINGS_KEY, entriesKey, readPeriodDays } from './_bonLife.js';
import { wellCalendarDay } from '../src/utils/lifeWellCalendar.js';
import { hydrateMakeupEntries, makeupSummary } from '../src/utils/lifeMakeup.js';
import { CYCLE_GUIDANCE, visibleCycleDay } from '../src/utils/lifeCycle.js';
import { DEFAULT_CYCLE, type CycleSettings, type LifeEntries } from '../src/utils/bonLife.js';
import { DEFAULT_SKIN_SETTINGS, currentSkinSettings, type SkinSettings } from '../src/utils/lifeSkin.js';

export interface WellDayRecord { id: string; date: string; title: string; summary: string }
export interface WellDayResult { completeness: 'complete'; records: WellDayRecord[]; updatedAt: string }

export async function readWellDaySummary(date: string, now: string): Promise<WellDayResult> {
  const year = Number(date.slice(0, 4));
  const [entries, previousEntries, settings, periodDays] = await Promise.all([
    accountKv.hgetall<LifeEntries>(entriesKey(year)),
    year > 1900 ? accountKv.hgetall<LifeEntries>(entriesKey(year - 1)) : Promise.resolve(null),
    accountKv.hgetall<{ cycle?: CycleSettings; skin?: SkinSettings }>(LIFE_SETTINGS_KEY),
    readPeriodDays(year),
  ]);
  const hydrated = hydrateMakeupEntries(entries ?? {});
  const skinHistory = Object.fromEntries(Object.entries(previousEntries ?? {})
    .filter(([key]) => key.startsWith(`skin:${year - 1}-`)));
  const cycle = settings?.cycle ?? DEFAULT_CYCLE;
  const skinSettings = currentSkinSettings(settings?.skin ?? DEFAULT_SKIN_SETTINGS);
  // 与 LifeCalendar.tsx:87 同形：皮肤历史（上年）在前、本年已合并化妆的记录在后，本年覆盖上年。
  const skinEntries = { ...skinHistory, ...hydrated };
  const day = wellCalendarDay(date, now, hydrated, skinEntries, skinSettings);
  const phase = visibleCycleDay(date, cycle, periodDays, now);
  const records: WellDayRecord[] = [];
  if (phase) {
    records.push({ id: `cycle:${date}`, date, title: '经期',
      summary: `${phase.estimated ? '预计·' : ''}${CYCLE_GUIDANCE[phase.phase].label}` });
  }
  const makeup = makeupSummary(day.makeup);
  if (makeup.length) {
    records.push({ id: `makeup:${date}`, date, title: '化妆', summary: makeup.join(' · ') });
  }
  for (const item of day.summaries) {
    records.push({ id: `${item.kind}:${date}`, date, title: item.label,
      summary: item.kind === 'skin' && day.suggested ? `个人方案·${item.text}` : item.text });
  }
  return { completeness: 'complete', records, updatedAt: new Date().toISOString() };
}