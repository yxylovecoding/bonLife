import BodySelector, { currentCut } from './BodySelector';
import { RecordedLayers } from './LayerPicker';
import ItemPhoto from './ItemPhoto';
import { itemLabel } from './wardrobe';
import type { ClothesItem, WearRecord } from './types';

export default function OutfitPreview({ record, wardrobe }: { record: WearRecord; wardrobe: ClothesItem[] }) {
  const layers = record.layers ?? [];
  return <div className="clothes-outfit-preview">
    <BodySelector items={record.items} layers={layers} cut={currentCut({ items: record.items, layers })} readOnly photoItems={record.items.filter(item => (wardrobe.find(current => current.id === item.id) ?? item).status !== '已丢弃' && !(wardrobe.find(current => current.id === item.id) ?? item).deleted)} />
    <div className="clothes-outfit-garments">
      <RecordedLayers record={record} />
      <div className="clothes-history-pieces">{record.items.map(item => <figure key={item.id}>
        <ItemPhoto item={item} current={wardrobe.find(piece => piece.id === item.id)} />
        <figcaption>{itemLabel(wardrobe.find(piece => piece.id === item.id) ?? item)}</figcaption>
      </figure>)}</div>
    </div>
  </div>;
}
