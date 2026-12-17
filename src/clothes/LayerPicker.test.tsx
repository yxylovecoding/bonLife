import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SelectedLayers } from './LayerPicker';
import { layerChoices, layerKey, layerValue } from './wardrobe';
import { environmentWarmth } from './warmth';
import type { WearLayer } from './types';

describe('分类厚薄与冲锋衣分层', () => {
  it('指定分类不再显示厚薄，羽绒服保留三档并分别学习', () => {
    for (const name of ['防晒外套', '瑜伽裤', '牛仔裤', '外壳', '绒内胆', '羽绒内胆', '羽绒服']) {
      const layer: WearLayer = { name, category: name.endsWith('裤') ? '下装' : '外套', thickness: 1 };
      const html = renderToStaticMarkup(<SelectedLayers layers={[layer]} onChange={() => {}} />);
      expect(html.includes('role="group"')).toBe(name === '羽绒服');
      expect(layerKey(layer) === layerKey({ ...layer, thickness: 3 })).toBe(name !== '羽绒服');
      expect(layerValue({ ...layer, thickness: 3 }, {}) > layerValue(layer, {})).toBe(name === '羽绒服');
    }
  });
  it('外套选项用外壳和两种内胆替代冲锋衣，外壳可叠加任一内胆', () => {
    const choices = layerChoices('外套', [{ name: '冲锋衣', category: '外套', thickness: 3 }]);
    expect(choices.some(layer => layer.name === '冲锋衣')).toBe(false);
    const shell = choices.find(layer => layer.name === '外壳')!;
    for (const name of ['绒内胆', '羽绒内胆']) {
      const liner = choices.find(layer => layer.name === name)!;
      const html = renderToStaticMarkup(<SelectedLayers layers={[shell, liner]} onChange={() => {}} />);
      expect(html).toContain('移除外壳'); expect(html).toContain('移除' + name);
      expect(environmentWarmth([shell, liner]).outdoor.upper).toBe(layerValue(shell, {}) + layerValue(liner, {}));
    }
  });
});
