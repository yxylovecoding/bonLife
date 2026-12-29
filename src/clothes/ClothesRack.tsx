import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { photoUrl } from './client';
import { garmentPreview } from './garmentImage';
import { categoryLabel, type ClothesItem } from './types';
import { garmentColors, itemLabel } from './wardrobe';
import { rails, railFor } from './rack';
import './rack.css';

function HangingPiece({ item }: { item: ClothesItem }) {
  const source = item.photoId && !item.deleted && item.status !== '已丢弃' ? photoUrl(item.photoId) : '';
  const [preview, setPreview] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!failed || attempt) return;
    const retry = window.setTimeout(() => { setAttempt(1); setFailed(false); }, 800);
    return () => window.clearTimeout(retry);
  }, [failed, attempt]);
  const category = categoryLabel(item.category);
  const shoe = category === '鞋', pants = category === '下装', dress = category === '连衣裙';
  const clip = pants || category === '配饰';
  const shape = shoe ? 'M24 32Q45 43 68 18L96 38Q110 53 142 57Q165 60 158 78H20Z'
    : pants ? (/裙/.test(item.name) ? 'M52 37H128L151 170Q90 185 29 170Z' : 'M49 37H131L139 208H99L90 85 81 208H41Z')
    : category === '配饰' ? 'M51 36H129L117 154 84 150 74 120 57 138Z'
    : category === '文胸' ? 'M51 34H58L62 60Q83 51 90 79Q97 51 118 60L122 34H129L144 93Q111 107 90 93Q69 107 36 93Z'
    : 'M71 26Q90 48 109 26L145 43 171 102 146 115 128 79' + (dress ? 'L158 202Q90 220 22 202' : 'L132 160Q90 167 48 160') + 'L52 79 34 115 9 102 35 43Z';
  return <span className="rack-visual">
    <svg viewBox={shoe ? '0 0 180 90' : '0 0 180 218'} aria-hidden="true">
      {!shoe && <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M82 10C82 -2 99 -2 99 8Q99 13 90 18V26" stroke="#88684a" strokeWidth="3"/>
        <path d="M83 9C83 0 98 -2 98 8" stroke="#fff3ce" strokeWidth="1.5"/>
        <path d="M90 23L29 45Q22 50 31 50H149Q158 50 151 45Z" stroke="#9f6036" strokeWidth="4"/>
        <path d="M25 47L85 23Q90 21 95 23L155 47" stroke="#d89d63" strokeWidth="7"/>
        <path d="M25 44L85 20Q90 18 95 20L155 44" stroke="#f7cf95" strokeWidth="2"/>
      </g>}
      {(!source || failed) && <>
        <path d={shape} fill={garmentColors[item.color]} stroke="#624638" strokeOpacity=".22" strokeWidth="1.5"/>
        {category === '外套' && <path d="M90 37V163M66 28L90 66 114 28" fill="none" stroke="#684532" strokeOpacity=".35" strokeWidth="2"/>}
      </>}
    </svg>
    {source && !failed && <img className={shoe ? 'rack-footwear' : clip ? 'rack-clipped' : 'rack-hanging'}
      alt="" draggable={false} src={preview || source}
      onLoad={event => {
        if (preview === null) setPreview(garmentPreview(event.currentTarget) ?? '');
      }}
      onError={() => {
        if (preview) setPreview('');
        else setFailed(true);
      }} />}
    {clip && <svg className="rack-clips" viewBox="0 0 180 218" aria-hidden="true">
      <path d="M50 36H60V53H50ZM120 36H130V53H120Z" fill="#c09563" stroke="#96693e"/>
    </svg>}
  </span>;
}

interface RackProps {
  items: ClothesItem[];
  selected?: ClothesItem[];
  action: string;
  onChoose: (item: ClothesItem) => void;
}

// Fixed hit areas keep a turning garment from covering the next hover target.
const rows = [[74], [74, 31], [74, 43, 19], [74, 46, 29, 12], [74, 46, 33, 21, 9], [74, 47, 36, 26, 16, 7]];
function Rail({ name, items, selected, onChoose, preview, onPreview, size }: Omit<RackProps, 'action'> & {
  name: string; preview: ClothesItem; onPreview: (item: ClothesItem) => void; size: number;
}) {
  const [page, setPage] = useState(0);
  const pointer = useRef('');
  const touch = useRef<[number, number] | null>(null);
  const lastPage = Math.ceil(items.length / size) - 1;
  const first = Math.min(page, lastPage) * size;
  const visible = items.slice(first, first + size);
  const slots = rows[visible.length - 1];
  const current = visible.find(item => item.id === preview.id) ?? visible[0];
  const shoe = name === '鞋';
  const picked = (item: ClothesItem) => selected?.some(piece => piece.id === item.id);
  function move(direction: number) {
    const next = Math.max(0, Math.min(lastPage, first / size + direction));
    setPage(next);
    onPreview(items[next * size]);
  }
  return <section className={'rack-row' + (shoe ? ' rack-shoes' : '')} aria-label={name}>
    <div className="rack-stage" onTouchCancel={() => { touch.current = null; }} onTouchStart={event => {
      const point = event.touches[0];
      touch.current = [point.clientX, point.clientY];
    }} onTouchEnd={event => {
      if (!touch.current) return;
      const point = event.changedTouches[0];
      const dx = point.clientX - touch.current[0], dy = point.clientY - touch.current[1];
      if (Math.abs(dx) > 35 && Math.abs(dx) > Math.abs(dy)) move(Math.sign(dx));
      touch.current = null;
    }}>
      {visible.map((item, i) => {
        const x = slots[i], front = current.id === item.id;
        const left = i === slots.length - 1 ? Math.max(0, x - 22) : (x + slots[i + 1]) / 2;
        return <button type="button" key={item.id} className="rack-slot" aria-label={'预览' + itemLabel(item)}
          aria-pressed={front} onPointerEnter={e => { if (e.pointerType === 'mouse') onPreview(item); }}
          onPointerDown={e => { pointer.current = e.pointerType; }}
          onClick={event => {
            onPreview(item);
            if (!event.detail || pointer.current === 'mouse') onChoose(item);
          }} onFocus={() => onPreview(item)}
          style={{ '--x': x, '--depth': i, '--left': left, left: left + '%',
            right: (i === 0 ? 0 : 100 - (slots[i - 1] + x) / 2) + '%' } as CSSProperties}>
          <span className="rack-piece"><HangingPiece key={item.photoId} item={item} /></span>
          {picked(item) && <b aria-label="已选">✓</b>}
        </button>;
      })}
    </div>
    <div className="rack-heading">
      {lastPage > 0 && <button type="button" aria-label={name + '向左翻'} disabled={first + size >= items.length} onClick={() => move(1)}>‹</button>}
      <small>{name} · {lastPage > 0 ? `${first / size + 1}/${lastPage + 1}` : items.length + '件'}</small>
      {lastPage > 0 && <button type="button" aria-label={name + '向右翻'} disabled={!first} onClick={() => move(-1)}>›</button>}
    </div>
  </section>;
}

export default function ClothesRack({ items, action, onChoose, selected }: RackProps) {
  const [focus, setFocus] = useState('');
  const groups = rails.map(name => ({ name, pieces: items.filter(item => railFor(item) === name) }));
  const shelves = [groups.slice(0, 2), groups.slice(2, 4), groups.slice(4)]
    .map(shelf => shelf.filter(group => group.pieces.length)).filter(shelf => shelf.length);
  if (!shelves.length) return null;
  const current = items.find(item => item.id === focus) ?? shelves[0][0].pieces[0];
  const choose = selected?.some(piece => piece.id === current.id) ? '取下' : action;
  return <div className="clothes-rack" aria-label="模拟衣柜" role="group">
    <div className="rack-cabinet">
      {shelves.map(shelf => <div className="rack-shelf" key={shelf[0].name}>
        {shelf.map(({ name, pieces }) => <Rail key={name} items={pieces} name={name} size={shelf.length > 1 ? 4 : rows.length}
          selected={selected} onChoose={onChoose} preview={current} onPreview={item => setFocus(item.id)} />)}
      </div>)}
    </div>
    <div className="rack-detail">
      <div className="rack-sample"><HangingPiece key={current.photoId} item={current} /></div>
      <strong aria-live="polite">{itemLabel(current)}</strong>
      <button type="button" onClick={() => onChoose(current)} aria-label={choose + itemLabel(current)}>{choose}</button>
    </div>
  </div>;
}

export function PickerView({ children, ...props }: RackProps & { children: ReactNode }) {
  const [rack, setRack] = useState(true);
  return <>
    <div className="clothes-view rack-view">
      <button type="button" aria-pressed={rack} onClick={() => setRack(true)}>模拟衣柜</button>
      <button type="button" aria-pressed={!rack} onClick={() => setRack(false)}>网格</button>
    </div>
    {rack ? <ClothesRack {...props} /> : children}
  </>;
}
