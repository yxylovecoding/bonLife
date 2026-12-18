import { useEffect, useRef, useState, type ReactNode } from 'react';
import { photoUrl } from './client';
import { itemLabel } from './wardrobe';
import { prepareGarment } from './garmentImage';
import type { ClothesItem } from './types';

export default function GarmentPhoto({ item, box, children, region, coverArms = false }: { coverArms?: boolean; region?: 'upper' | 'lower' | 'dress' | 'feet'; item?: ClothesItem; box: [number, number, number, number]; children: ReactNode }) {
  const [ready, setReady] = useState<{ key: string; url: string } | null>(null);
  const ref = useRef<SVGGElement>(null);
  const source = item?.photoId ? photoUrl(item.photoId) : '';
  useEffect(() => {
    if (!source) return;
    let cancelled = false, started = false;
    const image = new Image();
    const load = () => {
      if (started) return;
      started = true;
      image.onload = () => {
        if (cancelled) return;
        try {
          const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
          const ctx = canvas.getContext('2d'); if (!ctx) return;
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          const result = prepareGarment(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
          if (!result) return;
          ctx.putImageData(new ImageData(result.pixels, canvas.width, canvas.height), 0, 0);
          const cropped = document.createElement('canvas'); cropped.width = result.width; cropped.height = result.height;
          const crop = cropped.getContext('2d'); if (!crop) return;
          crop.drawImage(canvas, result.left, result.top, result.width, result.height, 0, 0, result.width, result.height);
          setReady({ key: source, url: cropped.toDataURL('image/png') });
        } catch { /* Keep the cartoon if the image is unavailable. */ }
      };
      image.src = source;
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); load(); }
    }, { rootMargin: '200px' });
    if (observer && ref.current) observer.observe(ref.current); else load();
    return () => { cancelled = true; observer?.disconnect(); image.onload = null; image.removeAttribute('src'); };
  }, [source]);
  const showingPhoto = Boolean(source && ready?.key === source && item);
  return <g ref={ref} data-garment-region={region} data-photo-ready={showingPhoto} data-photo-cover-arms={showingPhoto && coverArms}>{showingPhoto && item && ready
    ? <image data-photo-id={item.photoId} href={ready.url} x={box[0]} y={box[1]} width={box[2]} height={box[3]} preserveAspectRatio="xMidYMin meet" aria-label={itemLabel(item) + '实物拼贴'} />
    : children}</g>;
}
