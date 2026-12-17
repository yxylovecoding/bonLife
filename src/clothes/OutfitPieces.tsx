import { itemLabel } from './wardrobe';
import { photoUrl } from './client';
import { categoryLabel, type Category, type ClothesItem } from './types';

export default function OutfitPieces({ items, onReplace, fixed = [], onUnpin, onRemove, onAddLayer, photosOnly = false }: {
  items: ClothesItem[]; onReplace: (item: ClothesItem) => void; fixed?: ClothesItem[];
  onUnpin?: (item: ClothesItem) => void; onRemove?: (item: ClothesItem) => void;
  onAddLayer?: (category: Category) => void; photosOnly?: boolean;
}) {
  return <div className="clothes-grid clothes-outfit-grid">{items.map((item, index) => <article className="clothes-card" key={item.id}>
    <button type="button" className="clothes-piece-photo" aria-label={`替换${itemLabel(item)}`} onClick={() => onReplace(item)}><img loading="lazy" src={photoUrl(item.photoId)} alt={itemLabel(item)} /></button>
    {photosOnly && item.nickname && <span className="clothes-piece-nickname">{item.nickname}</span>}
    <div className={`clothes-card-caption${photosOnly ? ' clothes-piece-actions' : ''}`}>{!photosOnly && <div><strong>{itemLabel(item)}</strong><span>{categoryLabel(item.category)}</span></div>}
      {onAddLayer && items.findIndex((piece) => categoryLabel(piece.category) === categoryLabel(item.category)) === index
        && <button type="button" className="clothes-layer-add" aria-label={`叠穿${categoryLabel(item.category)}`} title={`叠穿${categoryLabel(item.category)}`} onClick={() => onAddLayer(item.category)}>＋</button>}
      {fixed.some((piece) => piece.id === item.id) && onUnpin && <button type="button" className="clothes-pinned" aria-label={`取消固定${itemLabel(item)}`} onClick={() => onUnpin(item)}>已选 ×</button>}
      {onRemove && <button type="button" className={photosOnly ? 'clothes-piece-remove' : undefined} aria-label={`移除${itemLabel(item)}`} title={`移除${itemLabel(item)}`} onClick={() => onRemove(item)}>{photosOnly ? '×' : '移除'}</button>}
    </div>
  </article>)}</div>;
}
