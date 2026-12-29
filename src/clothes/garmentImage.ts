// Only a preview copy is changed. The wardrobe's original photo stays untouched.
export function prepareGarment(data: Uint8ClampedArray, width: number, height: number) {
  const pixels = data.slice(), size = width * height;
  const transparent = Array.from({ length: size }, (_, i) => pixels[i * 4 + 3]).some(alpha => alpha < 240);
  if (!transparent) {
    const seen = new Uint8Array(size), queue = new Int32Array(size);
    let end = 0;
    const add = (i: number) => {
      if (seen[i]) return;
      seen[i] = 1;
      const at = i * 4, r = pixels[at], g = pixels[at + 1], b = pixels[at + 2];
      if (Math.min(r, g, b) >= 245 && Math.max(r, g, b) - Math.min(r, g, b) <= 8) queue[end++] = i;
    };
    for (let x = 0; x < width; x++) { add(x); add((height - 1) * width + x); }
    for (let y = 0; y < height; y++) { add(y * width); add(y * width + width - 1); }
    for (let head = 0; head < end; head++) {
      const i = queue[head], x = i % width;
      if (x) add(i - 1); if (x + 1 < width) add(i + 1);
      if (i >= width) add(i - width); if (i + width < size) add(i + width);
    }
    // Ambiguous white-on-white photos keep their original pixels.
    if (end < size * .88) for (let i = 0; i < end; i++) pixels[queue[i] * 4 + 3] = 0;
  }
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (pixels[(y * width + x) * 4 + 3] > 16) {
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  if (right < left || bottom < top) return null;
  return { pixels, left, top, width: right - left + 1, height: bottom - top + 1 };
}

// A failed or unsupported canvas must not prevent the original photo from displaying.
export function garmentPreview(image: HTMLImageElement): string | null {
  try {
    const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext('2d'); if (!ctx) return null;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = prepareGarment(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
    if (!result) return null;
    ctx.putImageData(new ImageData(result.pixels, canvas.width, canvas.height), 0, 0);
    const cropped = document.createElement('canvas'); cropped.width = result.width; cropped.height = result.height;
    const crop = cropped.getContext('2d'); if (!crop) return null;
    crop.drawImage(canvas, result.left, result.top, result.width, result.height, 0, 0, result.width, result.height);
    const url = cropped.toDataURL('image/png');
    return url.startsWith('data:image/png') ? url : null;
  } catch {
    return null;
  }
}
