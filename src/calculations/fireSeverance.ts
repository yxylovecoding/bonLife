import { calculateAnnualBracketTax } from '../utils/tax';
import { parseFireDate } from './fireHousingFund';

// 预测期沿用杭州 2025 全市非私营单位就业人员月均工资三倍，作为当地工资基准的估值。
// https://hznews.hangzhou.com.cn/jingji/content/2026-07/25/content_9263759.htm
const HANGZHOU_MONTHLY_CAP = 42151;
const money = (amount: number) => Math.round(amount * 100) / 100;

function addMonths(date: Date, months: number) {
  const last = new Date(date.getFullYear(), date.getMonth() + months + 1, 0);
  last.setDate(Math.min(last.getDate(), date.getDate()));
  return last;
}

// 《劳动合同法》第四十七条。按日历周年、半年判断，避免闰年或月份天数改变 N。
function elapsedMonths(start: Date, end: Date) {
  if (end <= start) return 0;
  let months = (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth();
  if (addMonths(start, months) > end) months--;
  const monthStart = +addMonths(start, months);
  return months + (+end - monthStart) / (+addMonths(start, months + 1) - monthStart);
}

export function fireSeverancePlan(
  now: Date, graduation: string | null | undefined, targetYears: number, enabled: boolean, annualRaise: number,
  monthlyCap = HANGZHOU_MONTHLY_CAP,
) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = parseFireDate(graduation) ?? today;
  const wholeMonths = Math.floor(targetYears * 12);
  const end = addMonths(today, wholeMonths);
  const extra = targetYears * 12 - wholeMonths;
  end.setTime(+end + Math.round(extra * (+addMonths(today, wholeMonths + 1) - +end)));
  const service = enabled ? elapsedMonths(start, end) : 0;
  const remainder = service % 12;
  const n = Math.floor(service / 12) + (remainder === 0 ? 0 : remainder < 6 ? 0.5 : 1);
  // 历史工龄只影响 N。末年不足一年时，前十二个月按两档工资加权。
  const salaryMonths = start < today ? targetYears * 12 : service;
  const lastYear = Math.max(Math.ceil(salaryMonths / 12) - 1, 0);
  const lastShare = lastYear === 0 ? 1 : salaryMonths / 12 - lastYear;
  const lastFactor = (1 + annualRaise) ** lastYear / 12;
  const averageFactor = lastFactor * (lastShare + (1 - lastShare) / (1 + annualRaise));
  const capSalary = monthlyCap / averageFactor;
  return {
    // 高薪的 N 最多 12 个月。跨过上限时补偿可能下降，反推年薪需分段。
    salaryBreakpoint: n > 12 ? Math.floor(capSalary * 100) / 100 : Infinity,
    estimate(firstYearGross: number) {
      const salary = n > 0 ? money(firstYearGross) : 0;
      const capped = salary > capSalary;
      const months = capped ? Math.min(n, 12) : n;
      const compensation = money(months * (capped ? monthlyCap : salary * averageFactor));
      // 《劳动合同法实施条例》第二十条，代通知金按上一个月工资，不套用 N 的封顶。
      const notice = money(salary * lastFactor);
      const gross = money(compensation + notice);
      // 假定整笔按解除劳动关系一次性补偿计税，超额单独适用年度税率表（财税〔2018〕164号）。
      const tax = calculateAnnualBracketTax(Math.max(0, money(gross - monthlyCap * 12))).taxAmount;
      return { months, capped, compensation, notice, tax, net: money(gross - tax) };
    },
  };
}

export type FireSeverance = ReturnType<ReturnType<typeof fireSeverancePlan>['estimate']>;
