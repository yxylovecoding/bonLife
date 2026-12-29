import { garmentColors as colors } from './wardrobe';
import GarmentPhoto from './GarmentPhoto';
import { categoryLabel, type Category, type ClothesItem, type WearLayer } from './types';
import { itemLabel } from './wardrobe';

export type Cut = '连衣' | '分体';
type SetOfPieces = { items: ClothesItem[]; layers: WearLayer[] };
export type CutState = { cut?: Cut; alternate?: SetOfPieces };

export function currentCut({ items, layers, cut }: SetOfPieces & CutState): Cut {
  return cut ?? ([...items, ...layers].some(piece => piece.category === '连衣裙') ? '连衣' : '分体');
}

// Switching silhouettes keeps the other outfit in the local draft. Only the visible set is submitted.
export function changeCut({ items, layers, alternate }: SetOfPieces & CutState, cut: Cut) {
  const park = (piece: WearLayer) => cut === '分体' ? piece.category === '连衣裙' : ['上衣', '下装'].includes(categoryLabel(piece.category));
  const shared = items.filter(piece => !park(piece));
  return {
    cut, alternate: { items: items.filter(park), layers: layers.filter(park) },
    items: [...shared, ...(alternate?.items ?? []).filter(piece => !shared.some(item => item.id === piece.id))],
    layers: [...layers.filter(piece => !park(piece)), ...(alternate?.layers ?? [])],
  };
}

// Picking from the whole wardrobe uses the same alternate outfit as the cut switch.
export function toggleRackItem(state: SetOfPieces & CutState, item: ClothesItem) {
  if (state.items.some(piece => piece.id === item.id)) return { items: state.items.filter(piece => piece.id !== item.id) };
  const category = categoryLabel(item.category);
  const cut = category === '连衣裙' ? '连衣' : category === '上衣' || category === '下装' ? '分体' : currentCut(state);
  const switched = cut === currentCut(state) ? undefined : changeCut(state, cut);
  const items = switched?.items ?? state.items;
  return { ...switched, items: [...items.filter(piece => piece.id !== item.id), item] };
}

type Position = [Category, 'left' | 'right', number, number, number];

export default function BodySelector({ items, layers, cut, active, onCut, onPick, readOnly = false, photoItems = [] }: SetOfPieces & {
  cut: Cut; active?: Category | null; onCut?: (cut: Cut) => void; onPick?: (category: Category) => void; readOnly?: boolean; photoItems?: ClothesItem[];
}) {
  const dress = cut === '连衣';
  const core = dress ? '连衣裙' : '上衣';
  const pieces = (role: Category): (ClothesItem | WearLayer)[] => [...items, ...layers].filter(piece => categoryLabel(piece.category) === role);
  function fill(role: Category, selected: string) {
    const piece = photoItems.filter(item => categoryLabel(item.category) === role).at(-1) ?? pieces(role).at(-1);
    if (!piece) return active === role ? '#f7cfdf' : '#faf4f6';
    return (piece as ClothesItem).color ? colors[(piece as ClothesItem).color] : selected;
  }
  const name = (role: Category) => { const piece = photoItems.filter(item => categoryLabel(item.category) === role).at(-1) ?? pieces(role).sort((a, b) => Number(/衬衫|长袖|毛衣|卫衣/.test(a.name)) - Number(/衬衫|长袖|毛衣|卫衣/.test(b.name))).at(-1); return piece ? [(piece as ClothesItem).subtype, piece.name].filter(Boolean).join(' ') : ''; };
  const skirt = /裙/.test(name('下装')), shortBottom = /短裤|短裙/.test(name('下装'));
  const longSleeves = /长袖|衬衫|毛衣|卫衣|内胆|夹克|外套|冲锋衣|开衫|风衣/.test(name(core)) && !/无袖|吊带|背心|马甲|短袖/.test(name(core));
  const vest = /马甲|背心/.test(name('外套'));
  const puffer = /羽绒|棉服|内胆|马甲|冲锋衣|外壳/.test(name('外套'));
  const longCoat = /长款|长风衣/.test(name('外套'));
  const photo = (role: Category) => photoItems.filter(item => categoryLabel(item.category) === role).at(-1);
  const shoePhoto = photo('鞋');
  const previewHeight = shoePhoto ? 340 : 324;
  const positions: Position[] = [
    ['配饰', 'left', 32, 135, 29], ['外套', 'right', 56, 178, 73],
    [core, 'left', 96, 133, 88], ['文胸', 'right', 122, 162, 90],
    ['内衣', 'left', 158, 139, 133], ['鞋', 'left', 291, 129, 308],
  ];
  if (!dress || pieces('下装').length) positions.push(['下装', 'right', 211, 168, 192]);
  if (dress && pieces('上衣').length) positions.push(['上衣', 'left', 217, 125, 106]);
  const skin = '#f8e5df', ink = '#b98c9c';
  const top = fill(core, '#e8e5e9'), bottoms = fill('下装', '#e0dde5');
  const hasCoat = !!pieces('外套').length;
  const strappy = /吊带|背心/.test(name(core));
  const hit = (role: Category) => readOnly ? {} : ({ onClick: () => onPick?.(role), style: { cursor: 'pointer' } });
  return <>
    {!readOnly && <div className="clothes-cut" role="group" aria-label="穿搭款式">
      {(['连衣', '分体'] as const).map(value => <button type="button" key={value} aria-pressed={cut === value} onClick={() => value !== cut && onCut?.(value)}>{value}</button>)}
    </div>}
    <div className={readOnly ? "clothes-body clothes-body-preview" : "clothes-body"}>
      <svg viewBox={readOnly ? `90 0 120 ${previewHeight}` : `0 0 300 ${previewHeight}`} role={readOnly ? "img" : undefined} aria-label={readOnly ? "穿搭小人示意" : undefined} aria-hidden={readOnly ? undefined : true} fill="none" stroke={ink} strokeWidth="1.15" strokeLinejoin="round" strokeLinecap="round">
        <ellipse cx="150" cy={shoePhoto ? 333 : 314} rx="48" ry="5" fill="#f6e7ee" stroke="none" />
        <g {...hit('配饰')}>
          <path fill="#70525f" stroke="#70525f" d="M135 30Q131 15 143 12C143 -1 164 1 160 14Q171 21 165 36L157 44H142Z"/>
          <path fill={skin} d="M143 41L142 55H158L157 41Z"/>
          <path data-avatar-body="torso" fill={skin} d="M142 54L130 60 150 82 170 60 158 54Z"/>
          <path fill={skin} d="M136 29Q142 29 146 20Q151 29 164 29C164 39 158 49 150 49S136 39 136 29Z"/>
          <path d="M144 34h1m10 0h1m-8 8q2 1 4 0" stroke="#986d78" />
          {pieces('配饰').some(p => /帽/.test(p.name)) && <path d="M132 25Q133 7 150 7T168 25L171 30H129Z" fill={fill('配饰', '#cf94a9')}/>}
        </g>
        <g data-avatar-body="arms" fill={skin} {...hit('外套')}>
          <path d="M130 61Q119 59 116 81L107 122 97 161 105 163 120 125 134 86Z"/>
          <path d="M170 61Q181 59 184 81L193 122 203 161 195 163 180 125 166 86Z"/>
        </g>
        <g fill={skin}>
          <path d="M97 161Q91 170 95 181L100 183 102 170 106 174 105 163Z"/>
          <path d="M203 161Q209 170 205 181L200 183 198 170 194 174 195 163Z"/>
        </g>
        <path data-avatar-body="legs" fill={skin} d="M122 142L126 212Q124 237 134 300H144L150 166 156 300H166Q176 237 174 212L178 142Z"/>
        <GarmentPhoto region="lower" item={dress ? undefined : photo('下装')} box={skirt ? [112, 119, 76, shortBottom ? 65 : 145] : [102, 120, 96, shortBottom ? 66 : 176]}><g {...hit(dress ? core : '下装')}>
          {dress ? <g fill={top}>
            <path d="M130 116Q113 151 104 230Q150 240 196 230Q187 151 170 116Z"/>
            <path opacity=".6" d="M142 139L132 226M158 139L168 226M150 145V220"/>
          </g> : <g fill={bottoms}>
            <path d={skirt ? `M130 118H170L190 ${shortBottom ? 183 : 264}Q150 ${shortBottom ? 193 : 274} 110 ${shortBottom ? 183 : 264}Z` : shortBottom ? "M130 118H170L178 181H154L150 149 146 181H122Z" : "M130 116Q118 138 122 171L131 293H145L150 163 155 293H169L178 171Q182 138 170 116Z"}/>
            <path d="M127 126Q150 130 173 126M146 130L147 146M137 134Q133 144 124 144M163 134Q167 144 176 144" opacity=".7"/>
          </g>}
        </g>
        </GarmentPhoto>
        <GarmentPhoto region={dress ? "dress" : "upper"} item={photo(core)} box={dress ? [104, 55, 92, 178] : longSleeves ? [96, 55, 108, 108] : [111, 55, 78, 66]}><g {...hit(core)} fill={top}>
          <path d={strappy ? 'M135 57L139 55Q150 83 161 55L165 57 173 85Q167 105 171 119Q150 123 129 119Q133 105 127 85Z'
            : longSleeves ? 'M139 55Q150 70 161 55L178 62 205 158 194 162 172 91 171 119Q150 123 129 119L128 91 106 162 95 158 122 62Z'
            : 'M139 55Q150 70 161 55L177 62Q184 64 189 90L176 94 172 84Q167 106 171 119Q150 123 129 119Q133 106 128 84L124 94 111 90Q116 64 123 62Z'}/>
          {!strappy && <path d="M136 57Q150 76 164 57M134 114Q150 117 166 114" opacity=".65"/>}
        </g>
        </GarmentPhoto>
        <GarmentPhoto region="upper" item={photo('外套')} box={vest ? [123, 55, 54, 91] : [94, 55, 112, longCoat ? 180 : 109]}><g {...hit('外套')} fill={hasCoat ? fill('外套', '#d7d2db') : 'transparent'} stroke={hasCoat ? ink : 'none'}>
          {puffer ? <>
            <path d={vest ? 'M137 55Q150 67 163 55L174 62 170 88 177 145Q150 151 123 145L130 88 126 62Z' : 'M137 55Q150 67 163 55L179 62 206 157 194 161 174 98 179 152Q150 160 121 152L126 98 106 161 94 157 121 62Z'} />
            <path d="M150 64V146M129 88H171M126 105H174M125 123H175M124 140H176" opacity=".55"/>
          </> : <>
          <path d="M137 55L121 61Q114 67 109 101L94 157 106 161 124 102 119 148 140 147 141 94Z"/>
          <path d="M163 55L179 61Q186 67 191 101L206 157 194 161 176 102 181 148 160 147 159 94Z"/>
          </>}
          {hasCoat && !puffer && <path d="M137 55L127 72 135 75 131 80 141 99M163 55L173 72 165 75 169 80 159 99M124 127L135 130M176 127L165 130"/>}
        </g>
        </GarmentPhoto>
        <GarmentPhoto region="feet" item={shoePhoto} box={[112, 294, 76, 36]}><g data-avatar-placeholder-feet={!pieces('鞋').length} fill={fill('鞋', '#d7b5c5')} {...hit('鞋')}>
          <path d="M133 296Q138 299 145 297L146 313H119Q117 309 124 306Z"/>
          <path d="M167 296Q162 299 155 297L154 313H181Q183 309 176 306Z"/>
          <path d="M121 310H145M155 310H179"/>
        </g>
        </GarmentPhoto>
        {!readOnly && positions.map(([role, side, y, x, end]) => <g key={role} {...hit(role)}>
          <path d={'M' + (side === 'left' ? 79 : 221) + ' ' + y + 'H' + (side === 'left' ? 91 : 209) + 'L' + x + ' ' + end}
            stroke={role === active ? '#9b4c6b' : '#d4b4c1'} strokeDasharray="2 3"/>
          <circle cx={x} cy={end} r="11" fill="transparent" stroke="none"/>
          <circle cx={x} cy={end} r="3.5" fill={pieces(role).length || active === role ? '#a55275' : 'white'} />
        </g>)}
      </svg>
      {!readOnly && positions.map(([role, side, y]) => {
        const names = pieces(role).map(piece => 'id' in piece ? itemLabel(piece) : piece.name);
        return <button key={role} type="button" className="clothes-body-part" aria-expanded={active === role}
          aria-label={'选择' + role} data-filled={!!names.length} title={names.join('、') || role} onClick={() => onPick?.(role)}
          style={{ [side]: 0, top: y / 324 * 100 + '%' }}>
          <span>{role}{names.length > 1 ? ' ×' + names.length : ''}</span>
          {!!names.length && <strong>{names.join('＋')}</strong>}
        </button>;
      })}
    </div>
  </>;
}
