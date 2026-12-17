import { useMemo, useState } from 'react';
import { cityId, filterWardrobe, storageCities } from './wardrobe';
import { cityLabel } from '../utils/sceneCities';
import type { ClothesItem, ClothesLocation } from './types';

export function useWardrobe(items: ClothesItem[], city: ClothesLocation | null | undefined, date: string, browse = false) {
  const key = date + ':' + (city ? cityId(city) : '');
  const [choice, choose] = useState({ key, scope: 'local' });
  const cities = useMemo(() => storageCities(items), [items]);
  const scope = choice.key === key && (['all', 'local', 'unset'].includes(choice.scope) || cities.some(c => cityId(c) === choice.scope))
    ? choice.scope : 'local';
  const filtered = useMemo(() => filterWardrobe(items, city, scope), [items, city, scope]);
  const control = (browse || (city && cities.length > 0)) && <select className="clothes-city-filter" aria-label="衣物地点"
    value={!city && scope === 'local' ? 'all' : scope} onChange={e => choose({ key, scope: e.target.value })}>
    {city && <option value="local">{cityLabel(city)}＋未标地点</option>}
    <option value="all">全部地点</option>
    {browse && cities.map(c => <option key={cityId(c)} value={cityId(c)}>{cityLabel(c)}</option>)}
    {browse && <option value="unset">未标地点</option>}
  </select>;
  return { filtered, control, scopeKey: key + ':' + scope };
}
