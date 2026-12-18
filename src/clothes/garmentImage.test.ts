import { describe, expect, it } from 'vitest';
import { prepareGarment } from './garmentImage';
function pixels(width: number, height: number, background = 255) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([background, background, background, 255], i * 4);
  return data;
}
describe('衣物照片拼贴', () => {
  it('裁去透明空白，保留白衣及原始照片', () => {
    const data = new Uint8ClampedArray(4 * 4 * 4);
    data.set([255, 255, 255, 255], (1 * 4 + 2) * 4);
    const result = prepareGarment(data, 4, 4)!;
    expect([result.left, result.top, result.width, result.height]).toEqual([2, 1, 1, 1]);
    expect(result.pixels[(1 * 4 + 2) * 4 + 3]).toBe(255);
    expect(data[(1 * 4 + 2) * 4 + 3]).toBe(255);
  });
  it('只去除边缘连通的白底，不误删衣服内的白色图案', () => {
    const data = pixels(8, 8);
    for (let y = 2; y < 6; y++) for (let x = 2; x < 6; x++) data.set([20, 20, 20, 255], (y * 8 + x) * 4);
    data.set([255, 255, 255, 255], (3 * 8 + 3) * 4);
    const result = prepareGarment(data, 8, 8)!;
    expect([result.left, result.top, result.width, result.height]).toEqual([2, 2, 4, 4]);
    expect(result.pixels[(3 * 8 + 3) * 4 + 3]).toBe(255);
    expect(result.pixels[3]).toBe(0); expect(data[3]).toBe(255);
  });
  it('白衣与背景难以区分时保留原图，空图回退', () => {
    const data = pixels(8, 8); data.set([200, 200, 200, 255], 20);
    expect(prepareGarment(data, 8, 8)?.width).toBe(8);
    expect(prepareGarment(new Uint8ClampedArray(16), 2, 2)).toBeNull();
  });
});
