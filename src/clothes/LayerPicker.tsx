import { hasThickness } from './warmth';
import { useState } from 'react';
import { type Category, type WearLayer, type WearRecord } from './types';
import { layerChoices, thicknessLabels } from './wardrobe';

export function RecordedLayers({ record }: { record: WearRecord }) {
  if (!record.layers?.length) return null;
  return <div className="clothes-layer-tags">{record.layers.map((layer, index) =>
    <span key={index}>{layer.name}{hasThickness(layer.name) && ` · ${thicknessLabels[layer.thickness - 1]}`}</span>)}</div>;
}

export function SelectedLayers({ layers, onChange }: { layers: WearLayer[]; onChange: (layers: WearLayer[]) => void }) {
  return <>{layers.map((layer, index) => <div key={index} className="clothes-layer-row">
    <span>{layer.name}</span>
    {hasThickness(layer.name) && <div className="clothes-view" role="group" aria-label={layer.name + '厚薄'}>
      {thicknessLabels.map((label, at) => <button type="button" key={label} aria-pressed={layer.thickness === at + 1}
        onClick={() => onChange(layers.map((value, i) => i === index && value.thickness !== at + 1
          ? { ...value, thickness: (at + 1) as WearLayer['thickness'], warmth: undefined } : value))}>{label}</button>)}
    </div>}
    <button type="button" aria-label={'移除' + layer.name} onClick={() => onChange(layers.filter((_, i) => i !== index))}>×</button>
  </div>)}</>;
}

export function LayerPicker({ category, recent, onAdd }: { category: Category; recent: WearLayer[]; onAdd: (layer: WearLayer) => void }) {
  const [name, setName] = useState('');
  const choices = layerChoices(category, recent);
  const add = () => {
    if (!name.trim()) return;
    onAdd(choices.find(layer => layer.name.toLowerCase() === name.trim().toLowerCase()) ??
      { name: name.trim(), category, thickness: 2 });
    setName('');
  };
  return <div className="clothes-layer-picker">
    <div className="clothes-layer-tags">{choices.map(layer => <button type="button" key={layer.name}
      onClick={() => onAdd(layer)}>{layer.name}</button>)}</div>
    <div className="clothes-fields clothes-picker-controls">
      <input aria-label="自定义分类" placeholder="自定义分类" value={name} maxLength={60} onChange={e => setName(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); add(); } }} />
      <button type="button" className="clothes-link" disabled={!name.trim()} onClick={add}>添加</button>
    </div>
  </div>;
}
