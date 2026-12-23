import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { useBillDetailStore } from '../stores/billDetailStore';
import { useMonthlyStore } from '../stores/monthlyStore';
import { importFinanceFile } from './financeImport';
import { triggerUpload } from './syncEngine';

// 反向对账：用网页原有流程（财务导入）保存一笔 18 元早餐，核实它落进网页原账本
// bill-details（明细）与 monthly-records（月支出）。不往小工具独立表预填。
vi.mock('./syncEngine', () => ({
  runWithSyncPaused: vi.fn(async (run: () => Promise<unknown>) => run()),
  triggerUpload: vi.fn(async () => {}),
}));

function workbookFile(name: string, rows: unknown[][]) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), '记录');
  return new File([XLSX.write(workbook, { bookType: 'xlsx', type: 'array' })], name);
}

describe('反向对账：网页原流程保存 18 元早餐', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useMonthlyStore.setState({ records: [] });
    useBillDetailStore.setState({ tagStats: {}, aggregates: {}, expenseItems: {}, incomeItems: {}, hasOverride: false });
  });

  it('网页原有流程保存一笔 18 元早餐后，bill-details 明细与 monthly-records 月支出落账', async () => {
    const file = workbookFile('早餐.xlsx', [
      ['日期', '收支类型', '金额', '分类', '子分类', '账户', '标签', '备注'],
      ['2027-01-04 08:00:00', '支出', 18, '餐饮', '早餐', '', '', ''],
    ]);
    const result = await importFinanceFile(file);
    expect(result).toContain('已导入');
    const expenseItems = useBillDetailStore.getState().expenseItems;
    expect(expenseItems['2027-01']).toBeTruthy();
    const monthly = useMonthlyStore.getState().records.find((r) => r.yearMonth === '2027-01');
    expect(monthly).toBeTruthy();
    expect((monthly as { totalExpense?: number }).totalExpense).toBe(18);
    // 对照：触发了一次上传同步
    expect(triggerUpload).toHaveBeenCalledTimes(1);
  });
});