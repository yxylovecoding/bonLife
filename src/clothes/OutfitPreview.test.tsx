import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import OutfitPreview from './OutfitPreview';
import BodySelector from './BodySelector';
import { emptyContext } from './rules';
import type { ClothesItem, WearRecord } from './types';
const item: ClothesItem = { id: 'pants', revision: 'v1', name: '黑白小狗印花长裤', category: '下装', color: '黑', thickness: 1,
  photoId: 'photo', status: '可穿', active: true, windproof: false, waterproof: false };
const record: WearRecord = { date: '2026-12-18', revision: 'one', confirmedAt: '', items: [item], context: emptyContext('2026-12-18', 'Asia/Shanghai'), weather: null,
  layers: [{ name: '羽绒内胆', category: '外套', thickness: 2 }, { name: '衬衫', category: '上衣', thickness: 2 }] };
describe('穿搭小人', () => {
  it('分类与单品混搭时显示小人及原始明细，预览不出现选衣按钮', () => {
    const html = renderToStaticMarkup(<OutfitPreview record={record} wardrobe={[item]} />);
    expect(html).toContain('穿搭小人示意'); expect(html).toContain('黑白小狗印花长裤'); expect(html).toContain('羽绒内胆');
    expect(html).not.toContain('选择下装'); expect(html).not.toContain('穿搭款式');
    expect(html).toContain('#4d464e');
  });
  it('衣物已丢弃时仍显示历史小人，照片保持点击后查看', () => {
    const html = renderToStaticMarkup(<OutfitPreview record={record} wardrobe={[{ ...item, status: '已丢弃' }]} />);
    expect(html).toContain('查看黑白小狗印花长裤的照片'); expect(html).not.toContain('view=photo');
  });
  it('选衣界面保留部位入口和连衣分体切换', () => {
    const html = renderToStaticMarkup(<BodySelector items={[item]} layers={[]} cut="分体" onCut={() => {}} onPick={() => {}} active="下装" />);
    expect(html).toContain('选择下装'); expect(html).toContain('穿搭款式'); expect(html).toContain('aria-expanded="true"');
  });
});
