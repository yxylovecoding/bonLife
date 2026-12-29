import { itemLabel, matchesItem } from './wardrobe';
import { useMemo, useState } from 'react';
import { photoUrl } from './client';
import { rankRack } from './rack';
import { PickerView } from './ClothesRack';
import { categoryLabel, type ClothesItem, type Outfit, type PairCounts } from './types';

export default function PiecePicker({ previous, choices, candidates, selected, pairCounts, onSelect, onClose, title, photosOnly = false }: {
  candidates: Outfit[]; previous?: ClothesItem; choices: ClothesItem[]; selected: ClothesItem[]; pairCounts: PairCounts;
  onSelect: (item: ClothesItem) => void; onClose: () => void; title?: string; photosOnly?: boolean;
}) {
  const [query, setQuery] = useState('');
  const label = title ?? (previous ? `替换${categoryLabel(previous.category)}` : '添加衣物');
  const ranked = useMemo(() => rankRack(choices.filter(item => matchesItem(item, query)), candidates,
    selected.filter(piece => piece.id !== previous?.id), pairCounts), [choices, candidates, query, selected, previous?.id, pairCounts]);
  return <section className="clothes-replacements" aria-label={label}>
    <div className="clothes-row"><strong>{label}</strong><button type="button" onClick={onClose}>收起</button></div>
    <div className="clothes-fields clothes-picker-controls"><label className="clothes-full">搜索衣物<input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="名称、昵称或分类" /></label></div>
    {ranked.length > 0 && <PickerView key={query} items={ranked.map(entry => entry.item)} action={previous ? '换成' : '添加'} onChoose={onSelect}>
      <div className="clothes-grid clothes-picker-grid">{ranked.map(({ item, score }) => <button type="button" className="clothes-card" key={item.id} aria-label={`换成${itemLabel(item)}`} onClick={() => onSelect(item)}>
        <img loading="lazy" src={photoUrl(item.photoId)} alt="" />{photosOnly && item.nickname && <span className="clothes-piece-nickname">{item.nickname}</span>}{!photosOnly && <div className="clothes-card-caption"><strong>{itemLabel(item)}</strong>{score > 0 && <span>常搭</span>}</div>}
      </button>)}</div>
    </PickerView>}
    {!ranked.length && <p className="clothes-muted">暂无可替换衣物</p>}
  </section>;
}
