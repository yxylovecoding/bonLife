import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ClothesRack from './ClothesRack';
import { currentCut, toggleRackItem } from './BodySelector';
import { railFor, rankRack } from './rack';
import type { Category, ClothesItem } from './types';

function piece(id: string, category: Category = '上衣'): ClothesItem {
  return { id, name: id, category, photoId: '', revision: '', color: '白', status: '可穿',
    active: true, thickness: 1, windproof: false, waterproof: false };
}

describe('模拟衣柜', () => {
  it('挂架和当前预览直接加载实拍，未处理照片也有原图，已丢弃的图片不请求', () => {
    const top = { ...piece('上衣'), photoId: 'top-photo' };
    const shoe = { ...piece('球鞋', '鞋'), photoId: 'shoe-photo' };
    const html = renderToStaticMarkup(<ClothesRack items={[top, shoe, { ...piece('旧衣'), status: '已丢弃', photoId: 'discarded-photo' }]}
      action="选这件" onChoose={() => {}} />);
    expect(html.match(/<img [^>]*src="[^"]*view=photo&amp;id=top-photo/g)).toHaveLength(2);
    expect(html).toContain('view=photo&amp;id=shoe-photo');
    expect(html).not.toContain('discarded-photo');
  });

  it('同排按最佳推荐位置排序，未推荐的保留常搭顺序，已丢弃和删除的除外', () => {
    const a = piece('a'), b = piece('b'), c = piece('c'), d = piece('d');
    const choices = [a, b, c, d, { ...piece('e'), deleted: true }, { ...piece('f'), status: '已丢弃' as const }];
    const outfits = [[c], [a], [c]].map((items, i) => ({ items, key: String(i), missing: [] }));
    const sorted = rankRack(choices, outfits, [piece('pants', '下装')], { pants: { d: 10 } });
    expect(sorted.map(entry => entry.item.id)).toEqual(['c', 'a', 'd', 'b']);
    expect(choices[0]).toBe(a);
  });

  it('连衣裙与上衣、外套同挂，裤裙同排，鞋架在最后，右侧第一件正面展示', () => {
    const top = piece('衬衫', '上装'), dress = piece('连衣裙', '连衣裙'), coat = piece('夹克', '外套');
    const pants = piece('长裤', '下装'), skirt = piece('半裙', '下装'), shoe = piece('球鞋', '鞋');
    expect(railFor(top)).toBe(railFor(dress));
    expect(railFor(coat)).toBe(railFor(top));
    expect(railFor(pants)).toBe(railFor(skirt));
    const html = renderToStaticMarkup(<ClothesRack items={[shoe, pants, dress, top, coat, skirt, piece('围巾', '配饰')]}
      action="选这件" onChoose={() => {}} />);
    expect(html.match(/class="rack-cabinet"/g)).toHaveLength(1);
    expect(html.match(/class="rack-shelf"/g)).toHaveLength(3);
    expect(html.match(/class="rack-detail"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="预览连衣裙" aria-pressed="true"');
    expect(html).toContain('aria-label="预览衬衫" aria-pressed="false"');
    expect(html.indexOf('预览衬衫')).toBeLessThan(html.indexOf('预览长裤'));
    expect(html.indexOf('预览围巾')).toBeLessThan(html.indexOf('预览球鞋'));
  });

  it('从整柜直接选连衣裙和裤装时切换款式，保留另一套及共用单品', () => {
    const top = piece('衬衫'), dress = piece('长裙', '连衣裙'), pants = piece('裤子', '下装'), shoes = piece('鞋', '鞋');
    const initial = { items: [top, shoes], layers: [] };
    const dressed = { ...initial, ...toggleRackItem(initial, dress) };
    expect(currentCut(dressed)).toBe('连衣');
    expect(dressed.items).toEqual([shoes, dress]);
    const split = { ...dressed, ...toggleRackItem(dressed, pants) };
    expect(split.items).toEqual([shoes, top, pants]);
    expect(toggleRackItem(split, dress).items).toEqual([shoes, dress]);
    expect(toggleRackItem(split, top).items).toEqual([shoes, pants]);
  });
});
