import { pairingScore } from './pairing';
import { categoryLabel, type ClothesItem, type Outfit, type PairCounts } from './types';
import { itemLabel } from './wardrobe';

export const rails = ['上衣与连衣裙', '下装', '内衣', '配饰', '鞋'] as const;

export function railFor(item: ClothesItem) {
  switch (categoryLabel(item.category)) {
    case '下装': return rails[1];
    case '内衣': case '文胸': return rails[2];
    case '配饰': return rails[3];
    case '鞋': return rails[4];
    default: return rails[0];
  }
}

// Keep the best outfit position for each piece. Items outside the recommendation
// shortlist are still available and use the existing pairing order.
export function rankRack(choices: ClothesItem[], outfits: Outfit[], selected: ClothesItem[], counts: PairCounts) {
  const positions = new Map<string, number>();
  outfits.forEach(({ items }, i) => {
    for (const item of items) if (!positions.has(item.id)) positions.set(item.id, i);
  });
  return choices.filter(item => !item.deleted && item.status !== '已丢弃')
    .map(item => ({ item, position: positions.get(item.id) ?? Infinity, score: pairingScore(item, selected, counts) }))
    .sort((a, b) => a.position - b.position || b.score - a.score || itemLabel(a.item).localeCompare(itemLabel(b.item), 'zh-CN'));
}
