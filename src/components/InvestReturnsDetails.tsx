import { useConfigStore } from '../stores/configStore';
import InvestmentTagReturns from './InvestmentTagReturns';
import { useMemo, useState } from 'react';
import Card from './Card';
import AnnualReturnSources from './AnnualReturnSources';
import InvestReturnCategoryRows from './InvestReturnCategoryRows';
import { formatCurrency } from './CurrencyDisplay';
import { investMeta } from '../data/mockData';
import type { MonthlyRecord } from '../models/types';
import type { InvestPositionSummary } from '../utils/investPositionItems';
import {
  buildInvestReturnCalendar,
  buildInvestItemReturns,
  RETURN_CATEGORY_KEYS,
  type PeriodProfits,
} from '../utils/investReturnDetails';

const C = { blue: '#1a73e8', red: '#ea4335', green: '#0d9488', sub: '#5f6368' };
const POSITIVE_BG = '#fdeceb';
const NEGATIVE_BG = '#e3f4f1';
const EMPTY_BG = '#f8f9fa';

function signedMoney(value: number | null) {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : '-'}¥${formatCurrency(Math.abs(value))}`;
}

function signedCompact(value: number | null) {
  if (value === null || !Number.isFinite(value)) return '—';
  const absolute = Math.abs(value);
  const amount = absolute >= 10000 ? `${(absolute / 10000).toFixed(1)}w` : formatCurrency(absolute);
  return `${value >= 0 ? '+' : '-'}¥${amount}`;
}

function periodLabel(period: string | null, currentYear: number) {
  if (!period) return '投资以来';
  if (period.includes('-')) {
    const [year, month] = period.split('-');
    return `${year}年${Number(month)}月`;
  }
  return period === String(currentYear) ? '本年' : `${period}年`;
}

function profitColor(value: number | null) {
  return value === null ? C.sub : value >= 0 ? C.red : C.green;
}

export default function InvestReturnsDetails({ records, asOfDate, currentSummary }: {
  records: MonthlyRecord[];
  asOfDate: string;
  currentSummary?: InvestPositionSummary;
}) {
  const [granularity, setGranularity] = useState<'month' | 'year'>('year');
  const [selectedPeriod, setSelectedPeriod] = useState<string | null>(null);
  const [windowYear, setWindowYear] = useState(() => Number(asOfDate.slice(0, 4)));
  const [groupMode, setGroupMode] = useState<'tag' | 'category' | null>(null);
  const tagged = useConfigStore(state => Object.keys(state.config.investmentTags ?? {}).length > 0);
  const byTag = groupMode ? groupMode === 'tag' : selectedPeriod?.length === 4 || (tagged && !selectedPeriod && granularity === 'year');
  const [sortByProfit, setSortByProfit] = useState(false);
  const calendar = useMemo(() => buildInvestReturnCalendar(records, asOfDate, currentSummary), [records, asOfDate, currentSummary]);

  const minimumYear = granularity === 'year'
    ? Math.min(calendar.currentYear, calendar.earliestYear + 5)
    : calendar.earliestYear;
  const maximumYear = calendar.currentYear;
  const step = granularity === 'year' ? 6 : 1;
  const moveWindow = (delta: number) => setWindowYear((year) =>
    Math.min(maximumYear, Math.max(minimumYear, year + delta)));
  const renderArrow = (delta: number) => {
    const enabled = delta < 0 ? windowYear > minimumYear : windowYear < maximumYear;
    return (
      <button
        type="button"
        disabled={!enabled}
        aria-label={delta < 0 ? '查看更早' : '查看更晚'}
        onClick={() => moveWindow(delta)}
        style={{
          width: 28, height: 28, flexShrink: 0, border: 'none', borderRadius: 8,
          backgroundColor: 'transparent', fontSize: 20, lineHeight: 1,
          color: enabled ? C.sub : '#dadce0', cursor: enabled ? 'pointer' : 'default',
        }}
      >
        {delta < 0 ? '‹' : '›'}
      </button>
    );
  };

  const cells = granularity === 'year'
    ? Array.from({ length: 6 }, (_, index) => {
      const year = windowYear - 5 + index;
      return {
        key: String(year),
        label: year === calendar.currentYear ? '本年' : `${year}年`,
        total: calendar.byYear[String(year)]?.total ?? null,
        disabled: year < calendar.earliestYear || year > calendar.currentYear,
      };
    })
    : Array.from({ length: 12 }, (_, index) => {
      const month = index + 1;
      const yearMonth = `${windowYear}-${String(month).padStart(2, '0')}`;
      return {
        key: yearMonth,
        label: `${month}月`,
        total: calendar.byMonth[yearMonth]?.total ?? null,
        disabled: yearMonth > calendar.asOfMonth || yearMonth < `${calendar.earliestYear}-01`,
      };
    });

  const activePeriod: PeriodProfits | undefined = selectedPeriod
    ? (selectedPeriod.includes('-') ? calendar.byMonth[selectedPeriod] : calendar.byYear[selectedPeriod])
    : calendar.allTime;
  const label = periodLabel(selectedPeriod, calendar.currentYear);
  const itemReturns = useMemo(() => buildInvestItemReturns(records, asOfDate, selectedPeriod, currentSummary), [records, asOfDate, selectedPeriod, currentSummary]);
  const summaryTotal = activePeriod?.total ?? null;

  const rows = RETURN_CATEGORY_KEYS.map<{ key: string; label: string; color: string; value: number | null }>((key) => ({
    key,
    label: investMeta[key].label,
    color: investMeta[key].color,
    value: activePeriod?.byCategory[key] ?? null,
  }));
  if (activePeriod?.uncategorized) {
    rows.push({ key: 'uncategorized', label: '未分类', color: C.sub, value: activePeriod.uncategorized });
  }
  const visibleRows = sortByProfit
    ? [...rows].sort((a, b) => {
      const rank = (value: number | null) => value === null ? Number.NEGATIVE_INFINITY : value;
      return rank(b.value) - rank(a.value);
    })
    : rows;

  return (
    <>
      <Card title="收益日历" headerAction={
        <div role="group" aria-label="收益日历粒度" style={{ display: 'flex', backgroundColor: '#e8eaed', borderRadius: 16, padding: 2, gap: 2 }}>
          {(['month', 'year'] as const).map((value) => {
            const active = granularity === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  if (selectedPeriod) {
                    const year = Number(selectedPeriod.includes('-') ? selectedPeriod.slice(0, 4) : selectedPeriod);
                    if (Number.isFinite(year)) {
                      setWindowYear(Math.min(calendar.currentYear, Math.max(calendar.earliestYear, year)));
                    }
                  }
                  setGranularity(value);
                  setSelectedPeriod(null);
                }}
                style={{
                  padding: '4px 10px', borderRadius: 14, border: 'none', cursor: 'pointer',
                  fontSize: 12, fontWeight: 600,
                  backgroundColor: active ? '#fff' : 'transparent',
                  color: active ? C.blue : C.sub,
                  boxShadow: active ? '0 1px 3px rgba(0,0,0,0.15)' : 'none',
                }}
              >
                {value === 'month' ? '月' : '年'}
              </button>
            );
          })}
        </div>
      }>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
          {renderArrow(-step)}
          <button
            type="button"
            onClick={() => setSelectedPeriod(null)}
            title="查看投资以来收益"
            aria-label={`${label}收益 ${signedMoney(summaryTotal)}，点击查看投资以来收益`}
            style={{
              flex: 1, minWidth: 0, padding: '9px 8px', borderRadius: 10, border: 'none', cursor: 'pointer',
              backgroundColor: summaryTotal === null ? '#e8eaed' : summaryTotal >= 0 ? C.red : C.green,
              color: summaryTotal === null ? C.sub : '#fff',
              boxShadow: summaryTotal === null ? 'none' : '0 2px 6px rgba(0,0,0,0.12)',
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600 }}>{label}</div>
            <div style={{ marginTop: 2, fontSize: 15, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
              {signedCompact(summaryTotal)}
            </div>
          </button>
          {renderArrow(step)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
          {cells.map((cell) => {
            const selected = selectedPeriod === cell.key;
            const background = cell.total === null
              ? EMPTY_BG
              : cell.total >= 0 ? POSITIVE_BG : NEGATIVE_BG;
            return (
              <button
                key={cell.key}
                type="button"
                disabled={cell.disabled}
                aria-pressed={selected}
                aria-label={`${cell.label}收益 ${signedMoney(cell.total)}`}
                title={signedMoney(cell.total)}
                onClick={() => { setGroupMode(null); setSelectedPeriod((current) => current === cell.key ? null : cell.key); }}
                style={{
                  minWidth: 0, padding: '10px 6px', borderRadius: 10, textAlign: 'center',
                  border: `2px solid ${selected ? C.blue : 'transparent'}`,
                  backgroundColor: background,
                  cursor: cell.disabled ? 'default' : 'pointer',
                  opacity: cell.disabled ? 0.45 : 1,
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 600, color: '#202124' }}>{cell.label}</div>
                <div style={{
                  marginTop: 4, fontSize: 12, fontWeight: 600, fontVariantNumeric: 'tabular-nums',
                  color: profitColor(cell.total),
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>
                  {signedCompact(cell.total)}
                </div>
              </button>
            );
          })}
        </div>
      </Card>

      <Card title="收益明细" subtitle={label} headerAction={<div>
        <button type="button" className="investment-tags-switch" aria-pressed={!!byTag}
          onClick={() => setGroupMode(byTag ? 'category' : 'tag')}>{byTag ? '按品类' : '按标签'}</button>
        <button
          type="button"
          aria-pressed={sortByProfit}
          onClick={() => setSortByProfit((value) => !value)}
          style={{
            fontSize: 11, padding: '3px 8px', borderRadius: 8, cursor: 'pointer',
            border: '1px solid #e0e0e0',
            backgroundColor: sortByProfit ? '#e8f0fe' : '#fff',
            color: sortByProfit ? C.blue : C.sub,
          }}
        >
          {sortByProfit ? '盈亏排序 ▼' : '默认顺序 ▲'}
        </button>
      </div>}>
        {selectedPeriod?.length === 4 && Number(selectedPeriod) < calendar.currentYear &&
          <AnnualReturnSources key={selectedPeriod} year={Number(selectedPeriod)} currentYear={calendar.currentYear} ledgerTotal={summaryTotal} />}
        {byTag ? <InvestmentTagReturns records={records} items={itemReturns} total={summaryTotal}
          through={selectedPeriod?.length === 4 ? selectedPeriod + '-12' : selectedPeriod ?? asOfDate.slice(0, 7)} sort={sortByProfit} />
          : <InvestReturnCategoryRows rows={visibleRows} itemReturns={itemReturns} />}
      </Card>
    </>
  );
}
