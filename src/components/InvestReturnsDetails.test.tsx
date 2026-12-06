import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MonthlyRecord } from '../models/types';
import InvestReturnsDetails from './InvestReturnsDetails';

function record(yearMonth: string, us: number, gold: number, accumulatedProfit: number): MonthlyRecord {
  return {
    yearMonth,
    accumulatedProfit,
    investBreakdownProfit: { us, gold },
    investTotal: 0,
    income: 0,
    totalExpense: 0,
    volatileLife: 0,
    periodicLife: 0,
    consumption: 0,
    school: 0,
    homeDays: 0,
    travelDays: 0,
  };
}

describe('收益日历与品类明细', () => {
  it('年视图显示收益日历、投资以来收益与七个品类', () => {
    const html = renderToStaticMarkup(
      <InvestReturnsDetails
        records={[
          record('2025-12', 100, 20, 120),
          record('2026-01', 180, 50, 230),
        ]}
        asOfDate="2026-01-31"
      />,
    );

    expect(html).toContain('收益日历');
    expect(html).toContain('收益明细');
    expect(html).toContain('投资以来');
    expect(html).toContain('本年');
    expect(html.match(/aria-label="\d{4}年收益/g)).toHaveLength(5);
    expect(html.match(/aria-label="本年收益/g)).toHaveLength(1);
    for (const label of ['美股', '亚股', '欧股', 'A股', '长债', '美债', '黄金']) {
      expect(html).toContain(`>${label}<`);
    }
    expect(html).toContain('+¥230.00');
    expect(html).toContain('+¥180.00');
    expect(html).toContain('+¥50.00');
  });

  it('投资以来显示账本累计总额，并单列未分类收益', () => {
    const html = renderToStaticMarkup(
      <InvestReturnsDetails records={[record('2026-01', 210.72, 0, 1459.96)]} asOfDate="2026-01-31" />,
    );

    expect(html).toContain('投资以来收益 +¥1,459.96');
    expect(html).toContain('>未分类<');
    expect(html).toContain('>+¥1,249.24<');
  });

  it('没有记录时仍显示七个品类且收益留空', () => {
    const html = renderToStaticMarkup(<InvestReturnsDetails records={[]} asOfDate="2026-01-31" />);

    expect(html).toContain('收益日历');
    expect(html.match(/>—<\/div>/g)?.length).toBeGreaterThan(0);
    for (const label of ['美股', '亚股', '欧股', 'A股', '长债', '美债', '黄金']) {
      expect(html).toContain(`>${label}<`);
    }
  });
});
