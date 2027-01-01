// Annual statements can reconcile the ledger without inventing monthly transactions.
export const ANNUAL_RETURN_SOURCES_KEY = 'annual-return-sources' as const;
export const ANNUAL_RETURN_SOURCES_URL = '/api/sync?annualReturns=1';
export interface AnnualReturnRow {
  name: string;
  category: string;
  profit: number;
}
export interface AnnualReturnInput {
  year: number;
  source: string;
  expectedTotal: number;
  rows: AnnualReturnRow[];
}
export interface AnnualReturnSource extends AnnualReturnInput {
  savedAt: string;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('年度收益明细格式无效');
  return value as Record<string, unknown>;
}

function cleanText(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string') throw new Error(label + '不能为空');
  const result = value.trim().normalize('NFC');
  if (!result || result.length > limit || /[\x00-\x1f\x7f]/.test(result)) throw new Error(label + '无效');
  return result;
}

function moneyCents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000_000) {
    throw new Error('金额无效');
  }
  const cents = Math.round(value * 100);
  if (Math.abs(value * 100 - cents) > 0.00001) throw new Error('金额最多两位小数');
  return cents;
}

export function annualReturnTotal(rows: AnnualReturnRow[]): number {
  return rows.reduce((total, row) => total + moneyCents(row.profit), 0) / 100;
}

export function validateAnnualReturnInput(value: unknown, currentYear: number): AnnualReturnInput {
  const raw = asObject(value);
  if (typeof raw.year !== 'number' || !Number.isInteger(raw.year) || raw.year < 1900 || raw.year >= currentYear) {
    throw new Error('请选择已结束的年度');
  }
  const source = cleanText(raw.source, '来源', 80);
  const expectedTotal = moneyCents(raw.expectedTotal) / 100;
  if (!Array.isArray(raw.rows) || raw.rows.length === 0 || raw.rows.length > 500) throw new Error('请输入1至500条明细');
  const seen = new Set<string>();
  const rows = raw.rows.map((row) => {
    const r = asObject(row);
    const name = cleanText(r.name, '标的名称', 180);
    const category = cleanText(r.category, '品类', 60);
    const key = name.normalize('NFKC').toLowerCase();
    if (seen.has(key)) throw new Error('同一来源中标的重复：' + name);
    seen.add(key);
    return { name, category, profit: moneyCents(r.profit) / 100 };
  }).sort((a, b) => b.profit - a.profit || a.name.localeCompare(b.name, 'zh-CN'));
  if (moneyCents(annualReturnTotal(rows)) !== moneyCents(expectedTotal)) {
    throw new Error('明细合计与来源年度总收益不一致');
  }
  return { year: raw.year, source, expectedTotal, rows };
}

// Tab-separated input, one independent fund or other item per row.
export function parseAnnualReturnRows(input: string): AnnualReturnRow[] {
  const lines = input.trim().split(/\r?\n/).filter(line => line.trim());
  return lines.map((line, i) => {
    const fields = line.split('\t');
    if (fields.length !== 3 || !/^[+-]?\d+(?:\.\d{1,2})?$/.test(fields[2].trim())) {
      throw new Error('第' + (i + 1) + '行应为：标的名称、品类、人民币收益（制表符分隔）');
    }
    return { name: fields[0].trim(), category: fields[1].trim(), profit: Number(fields[2].trim()) };
  });
}

function sourceKey(input: Pick<AnnualReturnInput, 'year' | 'source'>): string {
  return JSON.stringify([input.year, input.source.normalize('NFKC').toLowerCase()]);
}

/** A corrected statement replaces that source/year only. An identical replay changes nothing. */
export function upsertAnnualReturnSource(previous: AnnualReturnSource[], input: AnnualReturnInput, savedAt: string): AnnualReturnSource[] {
  const key = sourceKey(input);
  const existing = previous.find(entry => sourceKey(entry) === key);
  if (existing) {
    const { savedAt: _savedAt, ...original } = existing;
    void _savedAt;
    if (JSON.stringify(original) === JSON.stringify(input)) return previous;
  }
  return [...previous.filter(entry => sourceKey(entry) !== key), { ...input, savedAt }]
    .sort((a, b) => b.year - a.year || a.source.localeCompare(b.source, 'zh-CN'));
}

export function annualReturnDifference(ledgerTotal: number | null, sources: AnnualReturnSource[]): number | null {
  if (ledgerTotal === null || sources.length === 0) return null;
  return Math.round(ledgerTotal * 100 - sources.reduce((total, source) => total + moneyCents(source.expectedTotal), 0)) / 100;
}
