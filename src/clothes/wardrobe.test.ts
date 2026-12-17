import { describe, expect, it } from 'vitest';
import { cityChoices, cityId, filterWardrobe, itemLabel, matchesItem, layerChoices, layerKey, recentLayers } from './wardrobe';
import { calibrateWardrobe } from './thermalLearning';
import { environmentWarmth, itemWarmth } from './warmth';
import { emptyContext } from './rules';
import type { ClothesItem, WearLayer, WearRecord } from './types';

const gz = { name: '广州', latitude: 23.12, longitude: 113.26, source: 'calendar' as const };
const bj = { ...gz, name: '北京', latitude: 39.9, longitude: 116.4 };
const pants: ClothesItem = { id: 'one', revision: 'a', name: '黑色下装', nickname: 'lulu瑜伽裤', category: '下装', subtype: '瑜伽裤',
  color: '黑', thickness: 2, status: '可穿', active: true, windproof: false, waterproof: false, photoId: 'photo', storageCity: gz };
const other = { ...pants, id: 'two', storageCity: bj };
const layer: WearLayer = { category: '下装', name: '瑜伽裤', thickness: 2 };
const date = '2026-12-17';
function record(id: string, patch: Partial<WearRecord> = {}): WearRecord {
  return { id, revision: id, date, confirmedAt: id, context: emptyContext(date, 'Asia/Shanghai'), weather: null,
    items: [], layers: [layer], indoor: '很热', indoorTemperature: 20, ...patch };
}

describe('衣物地点和名称', () => {
  it('当前城市含未标地点，按指定城市、未标地点和全部分别筛选', () => {
    const unknown = { ...pants, id: 'three', storageCity: undefined };
    const items = [pants, other, unknown];
    expect(filterWardrobe(items, { ...gz, name: '广州市 · 广东 · 中国' })).toEqual([pants, unknown]);
    expect(filterWardrobe(items, bj)).toEqual([other, unknown]);
    expect(filterWardrobe(items, gz, cityId(bj))).toEqual([other]);
    expect(filterWardrobe(items, gz, 'unset')).toEqual([unknown]);
    expect(filterWardrobe(items, null)).toEqual(items);
    expect(filterWardrobe(items, gz, 'all')).toEqual(items);
  });
  it('存放城市首选今天所在城市，列出整个衣柜的城市，并保留新搜索的选择', () => {
    const cz = { ...gz, name: '常州', latitude: 31.8, longitude: 119.97 };
    const items: ClothesItem[] = [other, { ...other, storageCity: { ...bj, name: '北京市 · 中国' } },
      { ...pants, storageCity: cz, status: '已丢弃' }, { ...pants, deleted: true }];
    expect(cityChoices(items, gz)).toEqual([gz, bj]);
    expect(cityChoices(items, bj)).toEqual([bj]);
    expect(cityChoices(items, null)).toEqual([bj]);
    expect(cityChoices(items, gz, cz)).toEqual([gz, bj, cz]);
    expect(cityChoices([{ ...other, status: '收起' }], gz)).toEqual([gz, bj]);
  });
  it('昵称、名称和分类均可搜索', () => {
    expect(itemLabel(pants)).toBe('lulu瑜伽裤');
    expect(itemLabel({ ...pants, nickname: '' })).toBe('黑色下装');
    for (const query of [' LULU ', '黑色', '瑜伽']) expect(matchesItem(pants, query)).toBe(true);
    expect(matchesItem(pants, '牛仔')).toBe(false);
  });
});

describe('分类与单品保暖', () => {
  it('同类同厚薄先共享，一次有效体感后单品不再随分类变化', () => {
    const first = record('a');
    const inherited = calibrateWardrobe([pants, other], [first], date);
    expect(inherited.layerWarmth[layerKey(layer)]).toBe(4);
    expect(inherited.items.map(itemWarmth)).toEqual([4, 4]);
    const mixed = record('b', { items: [{ ...pants, warmth: 4 }], layers: [{ category: '上衣', name: '吊带', thickness: 1 }], indoor: '很冷', indoorTemperature: 22 });
    const once = calibrateWardrobe([pants, other], [first, mixed], date);
    expect(once.items.map(itemWarmth)).toEqual([3, 3]);
    const more = [record('c'), record('d')];
    const after = calibrateWardrobe([pants, other, { ...other, id: 'three', thickness: 1 }, { ...other, id: 'four', warmth: 7 }], [first, mixed, ...more], date);
    expect(after.items.map(itemWarmth)).toEqual([3, 5, 1.5, 7]);
    expect(calibrateWardrobe([pants], [first, ...more], date).items.map(itemWarmth)).toEqual([6]);
    expect(mixed.items[0].warmth).toBe(4);
  });
  it('仅搭配、运动或缺温度不会让单品脱离分类', () => {
    const entries = [record('a', { kind: 'styled' }), record('b', { purpose: '运动' }), record('c', { indoorTemperature: null })]
      .map(r => ({ ...r, items: [pants], layers: [] }));
    expect(calibrateWardrobe([pants], [...entries, record('d')], date).items.map(itemWarmth)).toEqual([4]);
  });
  it('分类外套室内可脱，最近厚薄与自定义分类可复用', () => {
    const coat: WearLayer = { category: '外套', name: '轻量防晒外套', thickness: 1, warmth: 2 };
    const top: WearLayer = { category: '上衣', name: '吊带', thickness: 1 };
    const totals = environmentWarmth([layer, top, coat]);
    expect(totals.indoor.upper).toBe(.5);
    expect(totals.outdoor.upper).toBe(2.5);
    const recent = recentLayers([record('e', { layers: [coat] }), record('a', { layers: [{ ...coat, thickness: 3 }] })], [pants]);
    expect(layerChoices('外套', recent)[0]).toEqual({ category: '外套', name: coat.name, thickness: 1 });
    expect(layerChoices('下装', recent).filter(value => value.name === layer.name)).toEqual([layer]);
  });
});
