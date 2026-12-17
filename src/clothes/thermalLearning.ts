import { calibrationFeelings } from './feelings.js';
import { itemLayer, layerKey, defaultItemWarmth } from './wardrobe.js';
import { wearId, type ClothesItem, type Sensation, type WearRecord } from './types.js';
import { COMFORT_TEMPERATURE, estimateWarmth, type WarmthPiece, isOutdoorCoat, itemRegions, itemWarmth } from './warmth.js';

const sensations: Record<Sensation, number> = { 很冷: -4, 偏冷: -2, 舒适: 0, 偏热: 2, 很热: 4 };

type Observation = WarmthPiece & { key?: string; prior?: number };
function learner() {
  const base = new Map<string, number>(), values = new Map<string, number>(), counts = new Map<string, number>();
  function observe(worn: Observation[], target: number) {
    const updated = new Set<string>();
    for (const { key, prior } of worn) if (key && prior != null && !base.has(key)) {
      base.set(key, prior);
      values.set(key, prior);
    }
    const before = new Map(worn.flatMap(piece => piece.key ? [[piece.key, values.get(piece.key)] as const] : []));
    // Whole-body feedback only calibrates torso layers, not individual accessories.
    for (const region of ['upper', 'lower'] as const) {
      const pieces = worn.filter(piece => itemRegions(piece).includes(region));
      const adjustable = pieces.filter(piece => piece.key && base.has(piece.key));
      if (!adjustable.length) continue;
      const total = pieces.reduce((sum, piece) => sum + (before.get(piece.key ?? '') ?? itemWarmth(piece)), 0);
      const error = Math.max(-4, Math.min(4, target - total));
      const weight = adjustable.reduce((sum, piece) => sum + Math.max(.5, base.get(piece.key!)!), 0);
      for (const piece of adjustable) {
        const key = piece.key!, prior = base.get(key)!;
        const rate = .25 / itemRegions(piece).filter(part => part === 'upper' || part === 'lower').length;
        const next = values.get(key)! + error * rate * Math.max(.5, prior) / weight;
        values.set(key, Math.max(0, prior - 3, Math.min(40, prior + 3, next)));
        updated.add(key);
      }
    }
    for (const key of updated) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  function result(key: string, minimum = 1) {
    return (counts.get(key) ?? 0) >= minimum ? Math.round(values.get(key)! * 2) / 2 : undefined;
  }
  return { observe, result, counts };
}

export function calibrateWardrobe(items: ClothesItem[], records: WearRecord[], today: string) {
  const individual = learner(), classes = learner(), current = new Map(items.map(item => [item.id, item]));
  const history = [...new Map(records.map(record => [wearId(record), record])).values()]
    .filter(record => record.kind !== 'styled' && record.date <= today && record.purpose !== '运动' && !record.context?.active)
    .sort((a, b) => a.date.localeCompare(b.date) || a.confirmedAt.localeCompare(b.confirmedAt) || wearId(a).localeCompare(wearId(b)));
  for (const record of history) for (const entry of calibrationFeelings(record)) {
    for (const environment of ['indoor', 'outdoor'] as const) {
      const sensation = entry[environment], temperature = entry[`${environment}Temperature`];
      if (!sensation || temperature == null || !Number.isFinite(temperature) || (record.purpose === '睡觉' && environment === 'outdoor')) continue;
      const included = (piece: WarmthPiece) => environment !== 'indoor' || record.indoorCoat || !isOutdoorCoat(piece);
      const worn = record.items.filter(included), layers = (record.layers ?? []).filter(included);
      const target = Math.max(0, COMFORT_TEMPERATURE + sensations[sensation] - temperature);
      // Replay individual observations from the first snapshot, never from today's class estimate.
      individual.observe([...layers, ...worn.map(piece => {
        const item = current.get(piece.id);
        if (!item) return piece;
        const prior = item.warmth ?? (item.subtype ? itemWarmth(piece) : estimateWarmth(item));
        return { ...piece, key: item.id, prior };
      })], target);
      const categorized = [...layers, ...worn.filter(piece => piece.subtype).map(itemLayer)];
      classes.observe([...worn.filter(piece => !piece.subtype),
        ...categorized.map(layer => ({ ...layer, key: layerKey(layer), prior: estimateWarmth(layer) }))], target);
    }
  }
  const layerWarmth = Object.fromEntries([...classes.counts.keys()].map(key => [key, classes.result(key)!]));
  return { layerWarmth, items: items.map(item => {
    const personal = individual.result(item.id, item.subtype ? 1 : 2);
    const inherited = item.subtype && item.warmth === undefined ? defaultItemWarmth(item, layerWarmth) : undefined;
    return { ...item, learnedWarmth: personal ?? inherited };
  }) };
}

export function calibratedItems(items: ClothesItem[], records: WearRecord[], today: string): ClothesItem[] {
  return calibrateWardrobe(items, records, today).items;
}
