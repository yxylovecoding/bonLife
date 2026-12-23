// 隔离一木样例（两端复用）：同一份合成数据供网页端导入流程验证与服务端查询验证使用。
// 网页端经原导入流程（importFinanceFile）写入账本；服务端按同一解析结果落库做双向核对。
// 仅合成数据，无真实账号；样例覆盖：支出/收入、分类与子分类、账户（校园卡）、
// 标签（吃好喝好/红/周期生活）、跨月（2027-01 与 2027-02，供月度与年度统计）。

export const YIMU_CSV_HEADER = ['日期', '收支类型', '金额', '分类', '子分类', '账户', '标签', '备注'];

// 原始导入样例：一月支出 18+45+300+88=451，收入 5000；二月支出 66。
export const YIMU_ORIGINAL_ROWS: string[][] = [
  ['2027-01-04 08:00:00', '支出', '18', '餐饮', '早餐', '', '', ''],
  ['2027-01-04 19:00:00', '支出', '45', '餐饮', '晚餐', '', '吃好喝好', '部门聚餐'],
  ['2027-01-15 10:00:00', '支出', '300', '居住', '房租', '校园卡', '周期生活', ''],
  ['2027-01-20 12:00:00', '支出', '88', '人情', '红包', '', '红', ''],
  ['2027-01-25 09:00:00', '收入', '5000', '工作', '工资', '', '', ''],
  ['2027-02-03 08:30:00', '支出', '66', '交通', '地铁', '', '', ''],
];

// 更正样例（用户在一木更正后重新导出）：晚餐 45→52、房租 300→320、新增二月礼物 99。
export const YIMU_CORRECTED_ROWS: string[][] = [
  ['2027-01-04 08:00:00', '支出', '18', '餐饮', '早餐', '', '', ''],
  ['2027-01-04 19:00:00', '支出', '52', '餐饮', '晚餐', '', '吃好喝好', '部门聚餐'],
  ['2027-01-15 10:00:00', '支出', '320', '居住', '房租', '校园卡', '周期生活', ''],
  ['2027-01-20 12:00:00', '支出', '88', '人情', '红包', '', '红', ''],
  ['2027-01-25 09:00:00', '收入', '5000', '工作', '工资', '', '', ''],
  ['2027-02-03 08:30:00', '支出', '66', '交通', '地铁', '', '', ''],
  ['2027-02-14 20:00:00', '支出', '99', '购物', '礼物', '', '', ''],
];

export function yimuSampleCsv(fileName: string, rows: string[][]): File {
  const text = [YIMU_CSV_HEADER, ...rows].map((cells) => cells.join(',')).join('\n');
  return new File([text], fileName, { type: 'text/csv' });
}

// ── 复审反例样例（军师 01a29ddf）：更正版全量落库后，依次再导入下列部分月份文件 ──
// 仅 2 月两笔（地铁 66＋礼物 99）。
export const YIMU_FEB_ONLY_ROWS: string[][] = [
  ['2027-02-03 08:30:00', '支出', '66', '交通', '地铁', '', '', ''],
  ['2027-02-14 20:00:00', '支出', '99', '购物', '礼物', '', '', ''],
];
// 仅 1 月工资（收入 5000）。
export const YIMU_JAN_INCOME_ONLY_ROWS: string[][] = [
  ['2027-01-25 09:00:00', '收入', '5000', '工作', '工资', '', '', ''],
];
// 仅表头：无数据行（传空 rows 即可，文件只含表头行）。

// 网页原导入流程落库语义（与 updateFromImport／recordFromBillAggregate 同语义）：
// 明细库被文件内容整份替换（hasOverride:true）；月汇总只按文件内出现的月份 upsert
// （金额 > 0.01 取文件值，否则保留原值），其余月份与手填字段不动。
export interface YimuLedgerState {
  billDetails: Record<string, unknown>;
  monthlyRecords: Record<string, unknown>;
}
interface YimuParsedAggregates {
  [ym: string]: { income: number; totalExpense: number; periodicLife: number; volatileLife: number; consumption: number; school: number };
}
export function applyYimuImport(base: YimuLedgerState, parsed: {
  tagStats: Record<string, unknown>;
  aggregates: YimuParsedAggregates;
  expenseItems: Record<string, unknown[]>;
  incomeItems: Record<string, unknown[]>;
}): YimuLedgerState {
  const billDetails: Record<string, unknown> = {
    tagStats: parsed.tagStats, aggregates: parsed.aggregates,
    expenseItems: parsed.expenseItems, incomeItems: parsed.incomeItems, hasOverride: true,
  };
  const baseRecords = Array.isArray(base.monthlyRecords?.records) ? base.monthlyRecords.records as Array<Record<string, unknown>> : [];
  const records = [...baseRecords];
  for (const [ym, agg] of Object.entries(parsed.aggregates)) {
    const pick = (key: keyof (typeof agg), prev: unknown) =>
      Math.abs(Number(agg[key] ?? 0)) > 0.01 ? agg[key] : (typeof prev === 'number' ? prev : 0);
    const index = records.findIndex((record) => record.yearMonth === ym);
    const prevRecord = index >= 0 ? records[index] : undefined;
    const next: Record<string, unknown> = {
      ...(prevRecord ?? {}),
      yearMonth: ym,
      income: pick('income', prevRecord?.income),
      totalExpense: pick('totalExpense', prevRecord?.totalExpense),
      periodicLife: pick('periodicLife', prevRecord?.periodicLife),
      volatileLife: pick('volatileLife', prevRecord?.volatileLife),
      consumption: pick('consumption', prevRecord?.consumption),
      school: pick('school', prevRecord?.school),
    };
    if (index >= 0) records[index] = next; else records.push(next);
  }
  return { billDetails, monthlyRecords: { records } };
}

export interface YimuExpectedStats {
  janExpenseTotal: number; janExpenseCount: number;
  febExpenseTotal: number; febExpenseCount: number;
  janIncome: number; janIncomeCount: number;
  periodicLife: number; school: number;
  eatDrinkAmount: number; eatDrinkCount: number; redAmount: number;
  yearIncome: number; yearExpense: number; yearSurplus: number;
  toolRecordCount: number;
}

export const YIMU_EXPECTED_ORIGINAL: YimuExpectedStats = {
  janExpenseTotal: 451, janExpenseCount: 4,
  febExpenseTotal: 66, febExpenseCount: 1,
  janIncome: 5000, janIncomeCount: 1,
  periodicLife: 300, school: 300,
  eatDrinkAmount: 45, eatDrinkCount: 1, redAmount: 88,
  yearIncome: 5000, yearExpense: 517, yearSurplus: 4483,
  toolRecordCount: 6,
};

export const YIMU_EXPECTED_CORRECTED: YimuExpectedStats = {
  janExpenseTotal: 478, janExpenseCount: 4,
  febExpenseTotal: 165, febExpenseCount: 2,
  janIncome: 5000, janIncomeCount: 1,
  periodicLife: 320, school: 320,
  eatDrinkAmount: 52, eatDrinkCount: 1, redAmount: 88,
  yearIncome: 5000, yearExpense: 643, yearSurplus: 4357,
  toolRecordCount: 7,
};