import { itemLabel, matchesItem } from './wardrobe';
import { useMemo, useState } from 'react';
import { photoUrl } from './client';
import { pairingScore } from './pairing';
import { categoryLabel, type ClothesItem, type PairCounts } from './types';

export default function PiecePicker({ previous, choices, selected, pairCounts, onSelect, onClose, title, photosOnly = false }: {
  previous?: ClothesItem; choices: ClothesItem[]; selected: ClothesItem[]; pairCounts: PairCounts;
  onSelect: (item: ClothesItem) => void; onClose: () => void; title?: string; photosOnly?: boolean;
}) {
  const [query, setQuery] = useState('');
  const label = title ?? (previous ? `替换${categoryLabel(previous.category)}` : '添加衣物');
  const ranked = useMemo(() => choices.filter((item) => matchesItem(item, query))
    .map((item) => ({ item, score: pairingScore(item, selected.filter((piece) => piece.id !== previous?.id), pairCounts) }))
    .sort((a, b) => b.score - a.score || itemLabel(a.item).localeCompare(itemLabel(b.item), 'zh-CN')), [choices, query, selected, previous?.id, pairCounts]);
  return <section className="clothes-replacements" aria-label={label}>
    <div className="clothes-row"><strong>{label}</strong><button type="button" onClick={onClose}>收起</button></div>
    <div className="clothes-fields clothes-picker-controls"><label className="clothes-full">搜索衣物<input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="名称、昵称或分类" /></label></div>
    <div className="clothes-grid clothes-picker-grid">{ranked.map(({ item, score }) => <button type="button" className="clothes-card" key={item.id} aria-label={`换成${itemLabel(item)}`} onClick={() => onSelect(item)}>
      <img loading="lazy" src={photoUrl(item.photoId)} alt="" />{photosOnly && item.nickname && <span className="clothes-piece-nickname">{item.nickname}</span>}{!photosOnly && <div className="clothes-card-caption"><strong>{itemLabel(item)}</strong>{score > 0 && <span>常搭</span>}</div>}
    </button>)}</div>
    {!ranked.length && <p className="clothes-muted">暂无可替换衣物</p>}
  </section>;
}
