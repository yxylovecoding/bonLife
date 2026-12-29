import { useEffect, useRef, useState, type ReactNode } from 'react';
import { photoUrl } from './client';
import { itemLabel } from './wardrobe';
import { garmentPreview } from './garmentImage';
import type { ClothesItem } from './types';

export default function GarmentPhoto({ item, box, children, region }: { region?: 'upper' | 'lower' | 'dress' | 'feet'; item?: ClothesItem; box: [number, number, number, number]; children: ReactNode }) {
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
        setReady({ key: source, url: garmentPreview(image) ?? source });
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
  return <g ref={ref} data-garment-region={region} data-photo-ready={showingPhoto}>{showingPhoto && item && ready
    ? <image data-photo-id={item.photoId} href={ready.url} x={box[0]} y={box[1]} width={box[2]} height={box[3]} preserveAspectRatio="xMidYMin meet" aria-label={itemLabel(item) + '实物拼贴'} />
    : children}</g>;
}
