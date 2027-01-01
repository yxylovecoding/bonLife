import { describe, expect, it } from 'vitest';
import { annualReturnDifference, annualReturnTotal, parseAnnualReturnRows, upsertAnnualReturnSource, validateAnnualReturnInput } from './annualReturnSources';

const input = (source = '来源甲', year = 2023) => validateAnnualReturnInput({
  year, source, expectedTotal: 0.3, rows: [{ name: '基金甲', category: '股', profit: 0.1 }, { name: '基金乙', category: '债', profit: 0.2 }],
}, 2025);

describe('年度来源对账', () => {
  it('金额以分核对并保留零收益行', () => {
    const rows = parseAnnualReturnRows('基金甲\t股\t0.10\n基金乙\t债\t+0.20\n基金丙\t债\t0.00');
    const valid = validateAnnualReturnInput({ year: 2023, source: ' 来源甲 ', expectedTotal: 0.3, rows }, 2025);
    expect(valid.source).toBe('来源甲');
    expect(annualReturnTotal(valid.rows)).toBe(0.3);
    expect(valid.rows).toHaveLength(3);
    expect(valid.rows.at(-1)?.profit).toBe(0);
  });

  it('拒绝未结束年度、重复标的、格式错误、不合法金额与总额不符', () => {
    expect(() => validateAnnualReturnInput({ ...input(), year: 2025 }, 2025)).toThrow('已结束');
    expect(() => validateAnnualReturnInput({ ...input(), expectedTotal: 0.5 }, 2025)).toThrow('不一致');
    expect(() => validateAnnualReturnInput({ ...input(), expectedTotal: 0.333 }, 2025)).toThrow('两位小数');
    expect(() => validateAnnualReturnInput({ ...input(), rows: [{ name: '基金甲', category: '股', profit: 0.1 }, { name: '基金甲', category: '债', profit: 0.2 }] }, 2025)).toThrow('重复');
    expect(() => parseAnnualReturnRows('基金甲\t股\tNaN')).toThrow('第1行');
    expect(() => parseAnnualReturnRows('基金甲\t股\t1.234')).toThrow('第1行');
  });

  it('同一年同一来源重复导入不改变记录，更正不会影响其他年份或其他来源', () => {
    const saved = upsertAnnualReturnSource([], input(), 'first');
    expect(upsertAnnualReturnSource(saved, input(), 'later')).toBe(saved);
    const withOtherYear = upsertAnnualReturnSource(saved, input('来源甲', 2024), 'second');
    const withOtherSource = upsertAnnualReturnSource(withOtherYear, input('来源乙'), 'third');
    const corrected = validateAnnualReturnInput({ ...input(), rows: [{ name: '基金甲', category: '股', profit: -0.8 }], expectedTotal: -0.8 }, 2025);
    const result = upsertAnnualReturnSource(withOtherSource, corrected, 'fourth');
    expect(result).toHaveLength(3);
    expect(result.find(src => src.source === '来源甲' && src.year === 2023)?.expectedTotal).toBe(-0.8);
    expect(result.find(src => src.source === '来源甲' && src.year === 2024)?.expectedTotal).toBe(0.3);
    expect(result.find(src => src.source === '来源乙')?.expectedTotal).toBe(0.3);
    expect(annualReturnDifference(1.5, result.filter(src => src.year === 2023))).toBe(2);
    expect(annualReturnDifference(null, result)).toBeNull();
    expect(annualReturnDifference(2, [])).toBeNull();
  });
});
