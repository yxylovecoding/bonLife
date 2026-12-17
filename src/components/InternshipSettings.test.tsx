import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { InternshipPeriod, InternshipProfile } from '../models/types';
import { BEIJING, DEFAULT_INTERNSHIP_RULES, GUANGZHOU } from '../utils/internship';
import { PeriodProfileSelect } from './InternshipSettings';

const saved: InternshipPeriod = {
  id: 'gz', profileId: 'tencent', profileName: '腾讯', revision: 3,
  startDate: '2026-11-06', endDate: '2027-02-03', city: GUANGZHOU, schoolCity: BEIJING,
  rules: { ...DEFAULT_INTERNSHIP_RULES, salary: 200, housingKind: 'attendance', housingAmount: 100 },
};
const current: InternshipProfile = {
  id: 'tencent', name: '腾讯', revision: 4,
  rules: { ...saved.rules, housingKind: 'monthly', housingAmount: 2000, housingProration: 'attendance' },
};

describe('已保存实习段的公司模式', () => {
  it('完整实习段可选新版，打开时仍选中原版且不写回', () => {
    const onChange = vi.fn();
    const html = renderToStaticMarkup(<PeriodProfileSelect period={saved} saved={saved} profiles={[current]} onChange={onChange} />);
    expect(html.match(/<select[^>]*>/)?.[0]).not.toContain('disabled');
    expect(html).toContain('value="tencent:3" selected="">腾讯实习 · v3');
    expect(html).toContain('value="tencent:4">腾讯实习 · v4');
    expect(onChange).not.toHaveBeenCalled();
  });
  it('保存前能重新选择原快照，未填工资的草稿不能替换已生效模式', () => {
    const editing = { ...saved, revision: current.revision, rules: current.rules };
    const draft = { ...current, id: 'draft', rules: { ...current.rules, salary: null } };
    const html = renderToStaticMarkup(<PeriodProfileSelect period={editing} saved={saved} profiles={[current, draft]} onChange={vi.fn()} />);
    expect(html).toContain('value="tencent:3">腾讯实习 · v3');
    expect(html).toContain('value="tencent:4" selected="">腾讯实习 · v4');
    expect(html).toMatch(/<option[^>]*disabled[^>]*>腾讯实习 · v4 · 草稿/);
  });
});
