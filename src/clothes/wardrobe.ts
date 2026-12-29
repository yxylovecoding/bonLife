import { sameCity } from '../boncal/daily.js';
import { cityLabel } from '../utils/sceneCities.js';
import { categoryLabel, type CATEGORIES } from './types.js';
import { estimateWarmth, hasThickness } from './warmth.js';
import type { ClothesItem, ClothesLocation, WearLayer, WearRecord } from './types.js';

export const garmentColors: Record<ClothesItem['color'], string> = {
  黑: '#4d464e', 白: '#fffdf9', 灰: '#aca8b3', 米: '#efe0cc', 棕: '#b48b77', 蓝: '#93b0cd',
  绿: '#94b7aa', 红: '#c2666b', 粉: '#edb7ca', 紫: '#baa3cf', 黄: '#ecd18f', 橙: '#edac87', 多色: '#af98a9',
};

export const itemLabel = (item: ClothesItem) => item.nickname?.trim() || item.name;
export function matchesItem(item: ClothesItem, query: string) {
  const needle = query.trim().toLowerCase();
  return item.name.toLowerCase().includes(needle) || itemLabel(item).toLowerCase().includes(needle) || categoryLabel(item.category).includes(needle) || (item.subtype ?? '').toLowerCase().includes(needle);
}

export function cityId(city: ClothesLocation) {
  return [city.name, city.latitude, city.longitude].join(':');
}
export function storageCities(items: ClothesItem[]) {
  const cities: ClothesLocation[] = [];
  for (const { storageCity } of items) {
    if (storageCity && !cities.some(city => sameCity(city, storageCity))) cities.push(storageCity);
  }
  return cities.sort((a, b) => cityLabel(a).localeCompare(cityLabel(b), 'zh-CN'));
}

export function cityChoices(items: ClothesItem[], current?: ClothesLocation | null, selected?: ClothesLocation | null) {
  const stored = storageCities(items.filter(item => !item.deleted && item.status !== '已丢弃'));
  const first = current?.name === '当前位置' ? stored.find(city => sameCity(city, current)) : current;
  const choices = first ? [first, ...stored.filter(city => !sameCity(city, first))] : stored;
  if (selected && !choices.some(city => sameCity(city, selected))) choices.push(selected);
  return choices;
}

export function filterWardrobe(items: ClothesItem[], city?: ClothesLocation | null, scope = 'local') {
  if (scope === 'all') return items;
  if (scope === 'unset') return items.filter(item => !item.storageCity);
  if (scope === 'local') return !city ? items : items.filter(item => !item.storageCity || sameCity(item.storageCity, city));
  const selected = items.find(item => item.storageCity && cityId(item.storageCity) === scope)?.storageCity;
  return selected ? items.filter(item => sameCity(item.storageCity, selected)) : items;
}

export const thicknessLabels = ['薄', '适中', '厚'] as const;
export function itemLayer(item: ClothesItem): WearLayer {
  return { name: item.subtype || categoryLabel(item.category), category: categoryLabel(item.category), thickness: item.thickness, ...(item.indoor !== undefined ? { indoor: item.indoor } : {}) };
}
export function layerKey(layer: WearLayer) {
  return [categoryLabel(layer.category), layer.name.trim().toLowerCase(), hasThickness(layer.name) ? layer.thickness : 2].join(':');
}
export function defaultItemWarmth(item: ClothesItem, values: Record<string, number>) {
  return (item.subtype ? values[layerKey(itemLayer(item))] : undefined) ?? estimateWarmth(item);
}
export function layerValue(layer: WearLayer, values: Record<string, number>) {
  return values[layerKey(layer)] ?? estimateWarmth(layer);
}
export function recentLayers(records: WearRecord[], items: ClothesItem[] = []): WearLayer[] {
  // The read route supplies newest dates and confirmations first, before pagination.
  const values = new Map<string, WearLayer>();
  for (const { name, category, thickness } of [
    ...records.flatMap(r => [...(r.layers ?? [])].reverse().concat(r.items.filter(i => i.subtype).map(itemLayer))),
    ...items.filter(i => i.subtype && !i.deleted).map(itemLayer),
  ]) {
    const key = category + ':' + name.toLowerCase();
    if (!values.has(key)) values.set(key, { name, category, thickness });
  }
  return [...values.values()];
}

const common: Record<typeof CATEGORIES[number], string[]> = {
  文胸: ['文胸', '运动文胸'], 内衣: ['保暖内衣', '秋裤'],
  上衣: ['吊带', '背心', '短袖', '长袖', '衬衫', '卫衣', '毛衣'],
  下装: ['瑜伽裤', '牛仔裤', '运动裤', '短裤', '半身裙'],
  外套: ['防晒外套', '针织开衫', '风衣', '绒内胆', '外壳', '羽绒内胆', '羽绒服'],
  连衣裙: ['吊带裙', '短袖裙', '长袖裙'], 鞋: ['凉鞋', '运动鞋', '靴子'],
  配饰: ['帽子', '围巾', '袜子', '手套'],
};
export function layerChoices(category: WearLayer['category'], recent: WearLayer[]): WearLayer[] {
  const group = categoryLabel(category);
  const choices = recent.filter(layer => layer.category === group && layer.name !== '冲锋衣').map(layer =>
    hasThickness(layer.name) ? layer : { ...layer, thickness: layer.name === '防晒外套' ? 1 as const : 2 as const });
  for (const name of common[group]) if (!choices.some(layer => layer.name === name)) {
    const thickness = ['吊带', '背心', '短袖', '短裤', '防晒外套', '吊带裙', '凉鞋'].includes(name) ? 1
      : ['羽绒服', '毛衣'].includes(name) ? 3 : 2;
    choices.push({ category: group, name, thickness });
  }
  return choices;
}
