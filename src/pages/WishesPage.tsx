import WishMergeDialog from '../components/WishMergeDialog';
import { applyWishMerge, undoWishMerge } from '../utils/wishMerge';
import { wishTripStarts } from '../utils/wishAssociations';
import { defaultWishDeadline, visibleWishMilestones } from '../utils/wishDeadlineMilestones';
import WishScheduleEditor from '../components/WishScheduleEditor';
import SavingsCalendar from '../components/SavingsCalendar';
import { internshipDisplayName, resolveDailyContext } from '../utils/internship';
import { useLifeCalendar } from '../hooks/useLifeCalendar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import AmountInput from '../components/AmountInput';
import Card from '../components/Card';
import { formatCurrency } from '../components/CurrencyDisplay';
import WishTimeline from '../components/WishTimeline';
import WishCompactCalendar from '../components/WishCompactCalendar';
import WishSpendingSummary from '../components/WishSpendingSummary';
import WishDebtSummary from '../components/WishDebtSummary';
import WishActualAmount from '../components/WishActualAmount';
import ShoppingList from '../components/ShoppingList';
import { calcHistoryStats } from '../calculations/history';
import { useBillDetailStore } from '../stores/billDetailStore';
import { useCalendarStore } from '../stores/calendarStore';
import { DEFAULT_WISH_DEADLINE_MILESTONES, useConfigStore } from '../stores/configStore';
import { useExpenseScopeOverrideStore } from '../stores/expenseScopeOverrideStore';
import { useMonthlyStore } from '../stores/monthlyStore';
import { useSnapshotStore } from '../stores/snapshotStore';
import { useTripStore } from '../stores/tripStore';
import { usePrefsStore } from '../stores/prefsStore';
import type { TagKind, WishDeadlineMilestone, WishExtraExpenseItem, WishItem } from '../models/types';
import { useHolidayYears } from '../utils/holidays';
import { detectAllTrips, flattenExpenseItems } from '../utils/trips';
import { calculateWishInternPlan } from '../utils/wishInternPlan';
import {
  calculateWishFunding,
  resolveWishRepayments,
  resolveWishBillSpending,
  updateTripWishDismissals,
  resolveWishTravelBudget,
  wishTravelLifeAmount,
  calculateWishPlan,
  resolveWishExtraExpenseItems,
  sortWishesForDisplay,
} from '../utils/wishes';
import { calculateCreditRepaymentPlan, getPlanningLongBondTotal } from '../utils/creditRepayment';
import { roundToSitePrecision } from '../utils/numberInput';
import { buildWishTimelineEntries } from '../utils/wishTimeline';
import { daysUntilDate } from '../utils/payroll';
import {
  calculateWishMilestonePlan,
  repaymentsThroughDeadline,
  type WishRepaymentDue,
} from '../utils/wishMilestonePlan';
const C = { blue: '#1a73e8', red: '#ea4335', green: '#0d9488', purple: '#7c3aed', sub: '#5f6368', orange: '#e8710a' };
type LodgingAmountMode = 'daily' | 'total';
type PlanningDetailKind = 'income' | 'life' | 'credit';
const LIFE_EXPENSE_TOOLTIP_ORDER: Array<{ kind: TagKind; label: string }> = [
  { kind: 'home', label: '寄' },
  { kind: 'travel', label: '游' },
  { kind: 'intern', label: '班' },
  { kind: 'school', label: '学' },
];

function sanitizeAmount(raw: string): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(parsed, 0) : 0;
}

function sanitizeSignedAmount(raw: string): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function offsetYearMonth(date: Date, offset: number): string {
  const target = new Date(date.getFullYear(), date.getMonth() + offset, 1);
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`;
}

function dateInMonth(value: string, requestedDay: number): string {
  const [year, month] = value.split('-').map(Number);
  const day = Math.min(requestedDay, new Date(year, month, 0).getDate());
  return `${value}-${String(day).padStart(2, '0')}`;
}

function offsetDateKey(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function offsetMonthKey(value: string, months: number): string {
  const [year, month] = value.split('-').map(Number);
  const date = new Date(year, month - 1 + months, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function greatestCommonDivisor(first: number, second: number): number {
  let left = Math.abs(Math.round(first));
  let right = Math.abs(Math.round(second));
  while (right > 0) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left || 1;
}

function planningDeadlineDistanceLabel(targetDate: string, fromDate: Date, days: number): string {
  if (days === 0) return '今天截止';
  if (days <= 365) return `距今 ${days.toLocaleString('zh-CN')} 天`;
  const [targetYear, targetMonth, targetDay] = targetDate.split('-').map(Number);
  let completeMonths = (targetYear - fromDate.getFullYear()) * 12
    + targetMonth - (fromDate.getMonth() + 1);
  if (targetDay < fromDate.getDate()) completeMonths -= 1;
  const years = Math.floor(Math.max(completeMonths, 12) / 12);
  const months = Math.max(completeMonths, 12) % 12;
  return months === 0
    ? `距今 ${years.toLocaleString('zh-CN')} 年`
    : `距今 ${years.toLocaleString('zh-CN')} 年 ${months} 个月`;
}

export default function WishesPage() {
  const { config, setConfig } = useConfigStore();
  const { current } = useSnapshotStore();
  const { records } = useMonthlyStore();
  const { confirmedExpenses, setTags } = useCalendarStore();
  const { tagMap, internship } = useLifeCalendar();
  const { expenseItems } = useBillDetailStore();
  const { overrides } = useExpenseScopeOverrideStore();
  const { tripTags, tripSplits } = useTripStore();
  const legacyCutoffPreference = usePrefsStore((state) => state.showPayrollCutoffMarkers);
  const [amountDrafts, setAmountDrafts] = useState<Record<string, string>>({});
  const [lodgingAmountModes, setLodgingAmountModes] = useState<Record<string, LodgingAmountMode>>({});
  const [budgetEstimateWishId, setBudgetEstimateWishId] = useState<string | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [planningDeadline, setPlanningDeadline] = useState('');
  const [activeWishId, setActiveWishId] = useState<string | null>(null);
  const [visiblePlanningMonth, setVisiblePlanningMonth] = useState('');
  const [pendingWishNameFocusId, setPendingWishNameFocusId] = useState<string | null>(null);
  const [wishSearch, setWishSearch] = useState('');
  const [selectedSegmentDays, setSelectedSegmentDays] = useState<Record<string, number>>({});
  const [deadlineSettingsOpen, setDeadlineSettingsOpen] = useState(false);
  const [planningDetail, setPlanningDetail] = useState<PlanningDetailKind | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const activeView = searchParams.get('view') === 'savings-calendar' ? 'savings-calendar' : searchParams.get('view') === 'shopping' ? 'shopping' : 'wishes';
  const setActiveView = (view: 'wishes' | 'shopping' | 'savings-calendar') => {
    if (view !== 'wishes') setSearchParams({ view });
    else {
      searchParams.delete('view');
      setSearchParams(searchParams, { replace: true });
    }
  };
  const wishListScrollRef = useRef<HTMLDivElement>(null);
  const mobileSummaryRef = useRef<HTMLElement>(null);
  const planningDetailRef = useRef<HTMLDialogElement>(null);
  const wishScrollFrameRef = useRef<number | null>(null);
  const today = new Date();
  const todayYear = today.getFullYear();
  const todayKey = `${todayYear}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const twoYearsAgo = `${todayYear - 1}-01`;
  const filteredRecords = useMemo(
    () => records.filter((record) => record.yearMonth >= twoYearsAgo),
    [records, twoYearsAgo],
  );
  const stats = useMemo(
    () => calcHistoryStats(filteredRecords, tagMap, confirmedExpenses, expenseItems, overrides, tripTags, internship),
    [filteredRecords, tagMap, confirmedExpenses, expenseItems, overrides, tripTags, internship],
  );
  const storedWishes = useMemo(() => config.wishes ?? [], [config.wishes]);
  const allTripSegments = useMemo(() => detectAllTrips(tagMap, tripSplits), [tagMap, tripSplits]);
  const wishes = useMemo(
    () => resolveWishRepayments(
      resolveWishBillSpending(storedWishes, allTripSegments, tripTags, expenseItems, todayKey),
      config.wishDebtTotal,
    ),
    [storedWishes, allTripSegments, tripTags, expenseItems, todayKey, config.wishDebtTotal],
  );
  const deadlineMilestones = config.wishDeadlineMilestones ?? DEFAULT_WISH_DEADLINE_MILESTONES;
  const visibleDeadlineMilestones = visibleWishMilestones(deadlineMilestones, todayKey);
  const selectableTripSegments = useMemo(
    () => allTripSegments.filter((trip) => trip.endDate >= todayKey),
    [allTripSegments, todayKey],
  );
  const linkedTripStartDates = useMemo(
    () => new Set(wishes.flatMap(wishTripStarts)),
    [wishes],
  );
  const linkedOutlookEventKeys = useMemo(
    () => new Set(storedWishes.flatMap((wish) => wish.outlookEventKeys ?? [])),
    [storedWishes],
  );
  const tripDatesByStart = useMemo(
    () => Object.fromEntries(allTripSegments.map((trip) => [trip.startDate, trip.dates])),
    [allTripSegments],
  );
  const defaultPlanningDeadline = useMemo(
    () => wishes
      .filter((wish) => wish.isActive && wish.deadline && wish.deadline >= todayKey && calculateWishFunding(wish, wishTravelLifeAmount(wish, stats.stateDailyAvg.travel, tripDatesByStart)).remainingAmount > 0)
      .reduce((latest, wish) => wish.deadline && wish.deadline > latest ? wish.deadline : latest, todayKey),
    [wishes, todayKey, stats.stateDailyAvg.travel, tripDatesByStart],
  );
  const planningWishes = useMemo(
    () => wishes.filter((wish) => wish.deadline && wish.deadline >= todayKey)
      .sort((a, b) => (a.deadline ?? '').localeCompare(b.deadline ?? '') || a.id.localeCompare(b.id)),
    [wishes, todayKey],
  );
  const selectedPlanningWish = planningWishes.find((wish) => wish.id === activeWishId) ?? planningWishes[0] ?? null;
  const selectedWishDeadline = selectedPlanningWish?.deadline && selectedPlanningWish.deadline >= todayKey
    ? selectedPlanningWish.deadline
    : null;
  const effectivePlanningDeadline = selectedWishDeadline
    ?? (planningDeadline >= todayKey ? planningDeadline : defaultPlanningDeadline);
  const daysUntilPlanningDeadline = Math.max(daysUntilDate(effectivePlanningDeadline, today), 0);
  const activeTimelineTrip = selectedPlanningWish?.linkedTripStartDate
    ? allTripSegments.find((trip) => trip.startDate === selectedPlanningWish.linkedTripStartDate)
    : undefined;
  const activeTimelineStartDate = activeTimelineTrip?.startDate ?? effectivePlanningDeadline;
  const activeTimelineEndDate = activeTimelineTrip?.endDate ?? effectivePlanningDeadline;
  const furthestPlanningDeadline = [defaultPlanningDeadline, planningDeadline, effectivePlanningDeadline]
    .reduce((latest, date) => date > latest ? date : latest, todayKey);
  const planningEndYear = Math.max(Number(furthestPlanningDeadline.slice(0, 4)) || todayYear, todayYear);
  const holidayYears = useMemo(
    () => Array.from(
      { length: Math.min(planningEndYear - todayYear + 1, 20) },
      (_, index) => todayYear + index,
    ),
    [planningEndYear, todayYear],
  );
  const { holidayDataByYear } = useHolidayYears(holidayYears);

  const {
    effectiveCreditMonthly: currentCreditDue,
    effectiveCreditNext: nextCreditDue,
    longBondRepay,
    longBondRepayNext,
  } = calculateCreditRepaymentPlan({
    creditMonthly: current.accounts.creditMonthly,
    creditTotal: current.accounts.credit,
    savingsCard: current.accounts.savingsCard,
    longBondRepayThreshold: config.longBondRepayThreshold,
    longBond: getPlanningLongBondTotal(records, todayKey.slice(0, 7), current.investHoldings.longBond),
  });
  // 以信用卡出账日为规划节点：本次还本期待还，下一个出账日还总待还中的剩余部分。
  const configuredBillDay = Math.min(Math.max(Math.round(config.creditBillDate || config.creditPayDate || 1), 1), 31);
  const daysThisMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const currentDueOffset = today.getDate() <= Math.min(configuredBillDay, daysThisMonth) ? 0 : 1;
  const currentDueMonth = offsetYearMonth(today, currentDueOffset);
  const nextDueMonth = offsetYearMonth(today, currentDueOffset + 1);
  const currentDueDate = dateInMonth(currentDueMonth, configuredBillDay);
  const nextDueDate = dateInMonth(nextDueMonth, configuredBillDay);
  const repaymentsByMonth = useMemo(() => ({
    [currentDueMonth]: currentCreditDue,
    [nextDueMonth]: nextCreditDue,
  }), [currentCreditDue, currentDueMonth, nextCreditDue, nextDueMonth]);
  const repaymentDues = useMemo<WishRepaymentDue[]>(() => [
    { date: currentDueDate, yearMonth: currentDueMonth, amount: currentCreditDue },
    { date: nextDueDate, yearMonth: nextDueMonth, amount: nextCreditDue },
  ], [currentCreditDue, currentDueDate, currentDueMonth, nextCreditDue, nextDueDate, nextDueMonth]);
  const planningRepaymentsByMonth = useMemo(
    () => repaymentsThroughDeadline(repaymentDues, todayKey, effectivePlanningDeadline),
    [effectivePlanningDeadline, repaymentDues, todayKey],
  );
  const planningLongBondRepay = (
    currentDueDate >= todayKey && currentDueDate <= effectivePlanningDeadline ? longBondRepay : 0
  ) + (
    nextDueDate >= todayKey && nextDueDate <= effectivePlanningDeadline ? longBondRepayNext : 0
  );
  const plan = useMemo(
    () => calculateWishPlan(wishes, {
      recurringIncomeBaseline: config.recurringIncomeBaseline, raiseSavings: config.raiseSavings,
      today,
      tagMap,
      stateDailyAvg: stats.stateDailyAvg,
      repaymentsByMonth,
      tripDatesByStart,
    }),
    // todayKey 每日变化一次，避免 Date 实例导致无意义的重复计算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.recurringIncomeBaseline, config.raiseSavings, wishes, tagMap, stats.stateDailyAvg, repaymentsByMonth, todayKey, tripDatesByStart],
  );
  const milestonePlan = useMemo(
    () => calculateWishMilestonePlan({
      today,
      wishes,
      incomeItems: config.incomeItems, recurringIncomeBaseline: config.recurringIncomeBaseline, raiseSavings: config.raiseSavings,
      internship, cityLivingStats: stats.cityLivingStats,
      tagMap,
      stateDailyAvg: stats.stateDailyAvg,
      repaymentDues,
      holidayDataByYear,
      tripDatesByStart,
    }),
    // todayKey 每日变化一次，避免 Date 实例导致无意义的重复计算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [internship, stats.cityLivingStats, config.incomeItems, config.recurringIncomeBaseline, config.raiseSavings, holidayDataByYear, wishes, repaymentDues, stats.stateDailyAvg, tagMap, todayKey, tripDatesByStart],
  );
  const activeSegment = selectedPlanningWish
    ? milestonePlan.segmentByWishId[selectedPlanningWish.id]
    : milestonePlan.segments[0];
  const earlierRequiredDates = useMemo(() => milestonePlan.assignments.filter(a => activeSegment && a.deadline < activeSegment.deadline).flatMap(a => a.dateKeys), [milestonePlan.assignments, activeSegment]);
  const scheduledPlanDates = useMemo(() => {
    if (!activeSegment) return milestonePlan.recommendedDates;
    const minimum = activeSegment.minimumInternDateKeys.length;
    const requested = selectedSegmentDays[activeSegment.deadline] ?? minimum;
    if (requested === 0) return [];
    const desired = Math.min(
      Math.max(Math.round(requested), minimum),
      activeSegment.availableInternDateKeys.length,
    );
    return calculateWishInternPlan({ today, deadline: activeSegment.deadline, wishes,
      incomeItems: config.incomeItems, recurringIncomeBaseline: config.recurringIncomeBaseline, raiseSavings: config.raiseSavings, tagMap, stateDailyAvg: stats.stateDailyAvg, cityLivingStats: stats.cityLivingStats,
      internship, holidayDataByYear, tripDatesByStart, repaymentsByMonth: repaymentsThroughDeadline(repaymentDues, todayKey, activeSegment.deadline),
      requiredDates: earlierRequiredDates, selectedInternDays: desired }).recommendedDates;
  }, [activeSegment, milestonePlan.recommendedDates, selectedSegmentDays, config, internship, stats, tagMap, holidayDataByYear, tripDatesByStart, repaymentDues, todayKey, earlierRequiredDates, wishes]);
  const selectedCumulativeInternDays = activeSegment
    ? scheduledPlanDates.length
    : null;
  const internPlan = useMemo(
    () => calculateWishInternPlan({
      today,
      deadline: effectivePlanningDeadline,
      wishes,
      incomeItems: config.incomeItems, recurringIncomeBaseline: config.recurringIncomeBaseline, raiseSavings: config.raiseSavings,
      internship, cityLivingStats: stats.cityLivingStats,
      tagMap,
      stateDailyAvg: stats.stateDailyAvg,
      repaymentsByMonth: planningRepaymentsByMonth,
      holidayDataByYear,
      tripDatesByStart,
      selectedInternDays: selectedCumulativeInternDays, requiredDates: earlierRequiredDates,
    }),
    // todayKey 每日变化一次，避免 Date 实例导致无意义的重复计算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [earlierRequiredDates, internship, stats.cityLivingStats, config.incomeItems, config.recurringIncomeBaseline, config.raiseSavings, effectivePlanningDeadline, holidayDataByYear, planningRepaymentsByMonth, wishes, selectedCumulativeInternDays, stats.stateDailyAvg, tagMap, todayKey, tripDatesByStart],
  );
  const lifeExpenseTooltip = LIFE_EXPENSE_TOOLTIP_ORDER.map(({ kind, label }) => {
    const item = internPlan.lifeExpenseBreakdown[kind];
    return `${label} ${item.days}天 × ¥${formatCurrency(item.dailyAverage)}/天 = ¥${formatCurrency(item.amount)}`;
  }).join('\n');
  const incomeTooltip = [
    `收入合计 ¥${formatCurrency(internPlan.recommendedIncome)}`,
    ...(internPlan.incomeBreakdown.length > 0
      ? internPlan.incomeBreakdown.map((item) => {
        const calculation = item.dailyRate !== undefined && item.days !== undefined
          ? `${item.days}天 × ¥${formatCurrency(item.dailyRate)}/天`
          : `税前 ¥${formatCurrency(item.grossAmount)}`;
        const tax = item.taxAmount > 0.005 ? ` − 扣税 ¥${formatCurrency(item.taxAmount)}` : '';
        const name = item.kind === 'intern' ? internshipDisplayName(item.name) : item.name;
        return `${name}：${calculation}${tax} = ¥${formatCurrency(item.amount)}`;
      })
      : ['暂无计入收入']),
  ].join('\n');
  const creditRepaymentTooltip = [
    `信用卡总待还 ¥${formatCurrency(Math.max(current.accounts.credit ?? 0, 0))}`,
    `本期待还 ¥${formatCurrency(Math.max(current.accounts.creditMonthly ?? 0, 0))}`,
    `下期原待还 ¥${formatCurrency(Math.max((current.accounts.credit ?? 0) - Math.max(current.accounts.creditMonthly ?? 0, current.accounts.savingsCard ?? 0), 0))}`,
    `长债偿还本期 ¥${formatCurrency(longBondRepay)}`,
    `长债偿还下期 ¥${formatCurrency(longBondRepayNext)}`,
    `下期现金还款 ¥${formatCurrency(nextCreditDue)}`,
    `规划现金还款 ¥${formatCurrency(internPlan.repayment)}`,
  ].join('\n');
  const planningDetails = {
    income: { title: '收入明细', text: incomeTooltip },
    life: { title: '生活开支明细', text: lifeExpenseTooltip },
    credit: { title: '信用卡明细', text: creditRepaymentTooltip },
  };
  const togglePlanningDetail = (kind: PlanningDetailKind) => {
    setPlanningDetail((current) => current === kind ? null : kind);
  };
  useEffect(() => {
    setPlanningDetail(null);
  }, [selectedPlanningWish?.id, effectivePlanningDeadline]);
  useEffect(() => {
    const dialog = planningDetailRef.current;
    if (!planningDetail) {
      if (dialog?.open) dialog.close();
      return;
    }
    if (dialog && !dialog.open) dialog.showModal();
    const containers = [document.getElementById('root'), wishListScrollRef.current]
      .filter((element): element is HTMLElement => element !== null);
    const previousOverflow = containers.map((element) => element.style.overflowY);
    containers.forEach((element) => { element.style.overflowY = 'hidden'; });
    return () => {
      containers.forEach((element, index) => { element.style.overflowY = previousOverflow[index]; });
    };
  }, [planningDetail]);
  const minimumSelectableInternDays = activeSegment
    ? activeSegment.minimumInternDateKeys.length
    : internPlan.minimumInternDays ?? internPlan.availableInternDays;
  const availableSelectableInternDays = activeSegment
    ? activeSegment.availableInternDateKeys.length
    : internPlan.availableInternDays;
  const selectedIntervalDaysOverride = activeSegment
    ? selectedSegmentDays[activeSegment.deadline]
    : undefined;
  const selectedIntervalInternDays = activeSegment
    ? selectedIntervalDaysOverride === 0
      ? 0
      : Math.min(
        Math.max(selectedIntervalDaysOverride ?? minimumSelectableInternDays, minimumSelectableInternDays),
        availableSelectableInternDays,
      )
    : internPlan.selectedInternDays;
  const scheduledIntervalInternDays = activeSegment
    ? activeSegment.availableInternDateKeys.filter((date) => resolveDailyContext(date, tagMap[date], internship).working).length
    : internPlan.scheduledInternDays;
  const compactAttendanceTotal = Math.min(availableSelectableInternDays, 9);
  const compactAttendanceDays = availableSelectableInternDays <= 0 || selectedIntervalInternDays <= 0
    ? 0
    : selectedIntervalInternDays >= availableSelectableInternDays
      ? compactAttendanceTotal
      : Math.min(
        Math.max(Math.round(selectedIntervalInternDays / availableSelectableInternDays * compactAttendanceTotal), 1),
        compactAttendanceTotal - 1,
      );
  const attendanceDivisor = greatestCommonDivisor(compactAttendanceDays, compactAttendanceTotal);
  const attendanceLabel = availableSelectableInternDays > 0
    && selectedIntervalInternDays >= availableSelectableInternDays
    ? '全勤'
    : `${compactAttendanceDays / attendanceDivisor}/${compactAttendanceTotal / attendanceDivisor}勤`;
  const planningShortfallLabel = internPlan.shortfall > 0.005
    ? `${internPlan.shortfall < 100
      ? '还差不足 ¥100'
      : `还差约 ¥${(Math.round(internPlan.shortfall / 100) * 100).toLocaleString('zh-CN')}`}${internPlan.shortfallWorkDays === null ? '' : ` · 约需额外工作 ${internPlan.shortfallWorkDays} 天`}`
    : null;
  const planningAttendanceLabel = planningShortfallLabel ? '全勤也不够！' : attendanceLabel;
  const selectedSegmentLabel = activeSegment?.wishNames.join('、') || selectedPlanningWish?.name || '当前心愿';
  const selectedIntervalStartDate = activeSegment?.intervalStartDate ?? todayKey;
  const minimumPlanningMonth = selectedIntervalStartDate.slice(0, 7);
  const maximumPlanningMonth = effectivePlanningDeadline.slice(0, 7);
  const planningCalendarMonth = !visiblePlanningMonth
    ? maximumPlanningMonth
    : visiblePlanningMonth < minimumPlanningMonth
      ? minimumPlanningMonth
      : visiblePlanningMonth > maximumPlanningMonth
        ? maximumPlanningMonth
        : visiblePlanningMonth;
  const timelineEndDate = useMemo(() => {
    let latest = furthestPlanningDeadline > offsetDateKey(todayKey, 30)
      ? furthestPlanningDeadline
      : offsetDateKey(todayKey, 30);
    for (const trip of selectableTripSegments) {
      if (trip.endDate > latest) latest = trip.endDate;
    }
    return latest;
  }, [selectableTripSegments, furthestPlanningDeadline, todayKey]);
  const timelineEntries = useMemo(
    () => buildWishTimelineEntries({
      startDate: todayKey,
      endDate: timelineEndDate,
      tagMap,
      stateDailyAvg: stats.stateDailyAvg,
      recommendedInternDates: scheduledPlanDates,
      internship, cityLivingStats: stats.cityLivingStats,
      wishes,
      trips: allTripSegments,
      tripTags,
    }),
    [internship, stats.cityLivingStats, allTripSegments, scheduledPlanDates, stats.stateDailyAvg, tagMap, timelineEndDate, todayKey, tripTags, wishes],
  );
  const orderedPlanItems = useMemo(
    () => sortWishesForDisplay(plan.items, allTripSegments, todayKey),
    [plan.items, allTripSegments, todayKey],
  );
  const normalizedWishSearch = wishSearch.trim().toLocaleLowerCase('zh-CN');
  const visiblePlanItems = useMemo(
    () => normalizedWishSearch
      ? orderedPlanItems.filter((item) => [item.name, ...(item.billSpending?.tags ?? [])]
        .some((value) => value.toLocaleLowerCase('zh-CN').includes(normalizedWishSearch)))
      : orderedPlanItems,
    [orderedPlanItems, normalizedWishSearch],
  );
  const selectableWishIds = useMemo(
    () => new Set(planningWishes.map((wish) => wish.id)),
    [planningWishes],
  );

  const syncWishes = (items: WishItem[]) => setConfig({
    wishes: items,
    dismissedTripWishStarts: updateTripWishDismissals(storedWishes, items, config.dismissedTripWishStarts),
  });
  const updateDebtTotal = (wishDebtTotal: number | undefined) => {
    const previousTotal = useConfigStore.getState().config.wishDebtTotal;
    setConfig({ wishDebtTotal });
    return () => setConfig({ wishDebtTotal: previousTotal });
  };
  const syncDeadlineMilestones = (items: WishDeadlineMilestone[]) => setConfig({ wishDeadlineMilestones: items });
  const addDeadlineMilestone = () => syncDeadlineMilestones([
    ...deadlineMilestones,
    { id: `milestone_${Date.now()}`, name: '新节点', date: '' },
  ]);
  const updateDeadlineMilestone = <K extends keyof WishDeadlineMilestone>(
    id: string,
    field: K,
    value: WishDeadlineMilestone[K],
  ) => syncDeadlineMilestones(deadlineMilestones.map((item) => (
    item.id === id ? { ...item, [field]: value } : item
  )));
  const removeDeadlineMilestone = (id: string) => syncDeadlineMilestones(
    deadlineMilestones.filter((item) => item.id !== id),
  );
  const addWish = () => {
    const id = `wish_${Date.now()}`;
    setWishSearch('');
    setSelectedSegmentDays({});
    setPendingWishNameFocusId(id);
    syncWishes([
      ...storedWishes,
      {
        id,
        name: '新心愿',
        targetAmount: 0,
        savedAmount: 0,
        deadline: defaultWishDeadline(deadlineMilestones, config.defaultWishDeadlineMilestoneId, todayKey),
        deadlineMode: 'manual',
        plannedTravelDays: 1,
        isActive: true,
      },
    ]);
  };
  const removeWish = (id: string) => {
    setSelectedSegmentDays({});
    setActiveWishId((currentId) => currentId === id ? null : currentId);
    setBudgetEstimateWishId((currentId) => currentId === id ? null : currentId);
    setEditingScheduleId((currentId) => currentId === id ? null : currentId);
    syncWishes(storedWishes.filter((item) => item.id !== id));
  };
  const updateWish = <K extends keyof WishItem>(id: string, field: K, value: WishItem[K]) => {
    if (field !== 'name') setSelectedSegmentDays({});
    syncWishes(storedWishes.map((item) => item.id === id ? { ...item, [field]: value, ...(field === 'deadline' ? { deadlineMode: 'manual' as const } : {}) } : item));
  };
  const updateWishFields = (id: string, patch: Partial<WishItem>) => {
    setSelectedSegmentDays({});
    syncWishes(storedWishes.map((item) => item.id === id ? { ...item, ...patch } : item));
  };
  type WishAmountField = 'targetAmount' | 'savedAmount' | 'travelTicketAmount' | 'travelLodgingDailyAmount' | 'travelLifeCorrectionAmount';
  const updateAmount = (id: string, field: WishAmountField, raw: string) => {
    const key = `${id}:${field}`;
    setAmountDrafts((prev) => ({ ...prev, [key]: raw }));
    updateWish(id, field, sanitizeAmount(raw));
  };
  const finishAmountEdit = (id: string, field: WishAmountField) => {
    const key = `${id}:${field}`;
    setAmountDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };
  const updateLodgingAmount = (
    id: string,
    raw: string,
    lodgingNights: number,
    mode: LodgingAmountMode,
  ) => {
    const key = `${id}:travelLodging:${mode}`;
    setAmountDrafts((prev) => ({ ...prev, [key]: raw }));
    const amount = sanitizeAmount(raw);
    updateWish(
      id,
      'travelLodgingDailyAmount',
      mode === 'total' ? (lodgingNights > 0 ? amount / lodgingNights : 0) : amount,
    );
  };
  const finishLodgingAmountEdit = (id: string, mode: LodgingAmountMode) => {
    const key = `${id}:travelLodging:${mode}`;
    setAmountDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };
  const toggleLodgingAmountMode = (id: string) => {
    setLodgingAmountModes((prev) => ({
      ...prev,
      [id]: (prev[id] ?? 'daily') === 'daily' ? 'total' : 'daily',
    }));
    setAmountDrafts((prev) => {
      const next = { ...prev };
      delete next[`${id}:travelLodging:daily`];
      delete next[`${id}:travelLodging:total`];
      return next;
    });
  };
  const setWishExtraExpenses = (wishId: string, items: WishExtraExpenseItem[]) => {
    updateWishFields(wishId, {
      travelExtraExpenseItems: items,
      travelExtraExpenseAmount: 0,
    });
  };
  const addWishExtraExpense = (wishId: string, items: WishExtraExpenseItem[]) => {
    setWishExtraExpenses(wishId, [
      ...items,
      {
        id: `extra_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: '',
        amount: 0,
      },
    ]);
  };
  const updateWishExtraExpense = (
    wishId: string,
    items: WishExtraExpenseItem[],
    expenseId: string,
    patch: Partial<Pick<WishExtraExpenseItem, 'name' | 'amount'>>,
  ) => {
    setWishExtraExpenses(
      wishId,
      items.map((expense) => expense.id === expenseId ? { ...expense, ...patch } : expense),
    );
  };
  const allInternDaysApplied = availableSelectableInternDays > 0
    && scheduledIntervalInternDays >= availableSelectableInternDays;
  const noInternDaysApplied = availableSelectableInternDays > 0
    && scheduledIntervalInternDays === 0;
  const applyAllInternDays = () => {
    const dates = activeSegment?.availableInternDateKeys ?? internPlan.availableInternDateKeys;
    if (dates.length === 0) return;
    setTags(dates, 'intern');
    if (activeSegment) {
      setSelectedSegmentDays((current) => ({
        ...current,
        [activeSegment.deadline]: activeSegment.availableInternDateKeys.length,
      }));
    }
  };
  const applyNoInternDays = () => {
    const dates = activeSegment?.availableInternDateKeys ?? internPlan.availableInternDateKeys;
    if (dates.length === 0) return;
    setTags(dates, 'school');
    if (activeSegment) {
      setSelectedSegmentDays((current) => ({
        ...current,
        [activeSegment.deadline]: 0,
      }));
    }
  };
  const setSelectedInternDays = (days: number) => {
    if (!activeSegment) return;
    setSelectedSegmentDays((current) => ({ ...current, [activeSegment.deadline]: days }));
  };
  const handleWishListScroll = useCallback(() => {
    if (wishScrollFrameRef.current !== null) cancelAnimationFrame(wishScrollFrameRef.current);
    wishScrollFrameRef.current = requestAnimationFrame(() => {
      wishScrollFrameRef.current = null;
      const list = wishListScrollRef.current;
      const isSplitLayout = window.matchMedia('(min-width: 1024px)').matches;
      const container = isSplitLayout ? list : document.getElementById('root');
      if (!list || !container) return;
      const viewport = container.getBoundingClientRect();
      const viewportTop = Math.max(viewport.top, 0);
      const viewportBottom = Math.min(viewport.bottom, window.innerHeight);
      const summaryBottom = isSplitLayout ? viewportTop : mobileSummaryRef.current?.getBoundingClientRect().bottom ?? viewportTop;
      const anchor = Math.max(viewportTop, summaryBottom) + 12;
      const cards = Array.from(list.querySelectorAll<HTMLElement>('[data-wish-id]'))
        .filter((card) => card.dataset.wishId && selectableWishIds.has(card.dataset.wishId));
      const reachedBottom = container.scrollTop > 0
        && container.scrollHeight > container.clientHeight + 8
        && container.scrollHeight - container.scrollTop - container.clientHeight <= 8;
      if (reachedBottom) {
        const lastId = cards[cards.length - 1]?.dataset.wishId;
        if (lastId) setActiveWishId(lastId);
        return;
      }
      // Follow the first wish visible below the sticky summary, including a partly visible card.
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (rect.bottom <= anchor || rect.top >= viewportBottom) continue;
        setActiveWishId(card.dataset.wishId!);
        return;
      }
    });
  }, [selectableWishIds]);

  useEffect(() => {
    const root = document.getElementById('root');
    const list = wishListScrollRef.current;
    root?.addEventListener('scroll', handleWishListScroll, { passive: true });
    list?.addEventListener('scroll', handleWishListScroll, { passive: true });
    window.addEventListener('resize', handleWishListScroll);
    handleWishListScroll();
    return () => {
      root?.removeEventListener('scroll', handleWishListScroll);
      list?.removeEventListener('scroll', handleWishListScroll);
      window.removeEventListener('resize', handleWishListScroll);
      if (wishScrollFrameRef.current !== null) cancelAnimationFrame(wishScrollFrameRef.current);
    };
  }, [handleWishListScroll]);

  useEffect(() => {
    if (!budgetEstimateWishId) return undefined;
    const closeDetailsOnOutsidePointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      const target = event.target;
      const cards = Array.from(wishListScrollRef.current?.querySelectorAll<HTMLElement>('[data-wish-id]') ?? []);
      const isInside = (id: string | null) => cards.some((card) => card.dataset.wishId === id && card.contains(target));
      if (!isInside(budgetEstimateWishId)) setBudgetEstimateWishId(null);
    };
    document.addEventListener('pointerdown', closeDetailsOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeDetailsOnOutsidePointer);
  }, [budgetEstimateWishId]);

  useEffect(() => {
    const deadlineMonth = effectivePlanningDeadline.slice(0, 7);
    setVisiblePlanningMonth((current) => current === deadlineMonth ? current : deadlineMonth);
  }, [effectivePlanningDeadline, selectedPlanningWish?.id]);

  useEffect(() => {
    if (!pendingWishNameFocusId) return;
    const container = wishListScrollRef.current;
    const card = Array.from(container?.querySelectorAll<HTMLElement>('[data-wish-id]') ?? [])
      .find((element) => element.dataset.wishId === pendingWishNameFocusId);
    const nameInput = card?.querySelector<HTMLInputElement>('input[aria-label="心愿名称"]');
    if (!card || !nameInput) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    nameInput.focus({ preventScroll: true });
    nameInput.select();
    setPendingWishNameFocusId(null);
  }, [orderedPlanItems, pendingWishNameFocusId]);

  const planningDeadlineControl = (
    <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
      <input
        type="date"
        aria-label="心愿规划截止日期"
        min={todayKey}
        value={effectivePlanningDeadline}
        onChange={(event) => {
          const value = event.target.value;
          if (selectedPlanningWish) updateWish(selectedPlanningWish.id, 'deadline', value || null);
          else setPlanningDeadline(value);
        }}
        style={{ minWidth: 124, border: '1px solid rgba(255,255,255,0.38)', borderRadius: 8, outline: 'none', backgroundColor: 'rgba(255,255,255,0.16)', color: '#fff', padding: '5px 7px', fontSize: 11, fontWeight: 700, colorScheme: 'dark' }}
      />
      <div style={{ paddingRight: 2, fontSize: 9, fontWeight: 600, opacity: 0.76, fontVariantNumeric: 'tabular-nums' }}>
        {planningDeadlineDistanceLabel(effectivePlanningDeadline, today, daysUntilPlanningDeadline)}
      </div>
    </div>
  );

  const planningHeadingAside = (
    <div style={{ flexShrink: 0, display: 'flex', alignItems: 'flex-start', gap: 8, marginLeft: 'auto' }}>
      <div style={{ width: 118, minWidth: 0, paddingTop: 1, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
        <div
          title={`当前区间 · ${selectedSegmentLabel}`}
          style={{ overflow: 'hidden', color: 'rgba(255,255,255,0.86)', fontSize: 12, fontWeight: 650, lineHeight: 1.25, textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          当前区间 · {selectedSegmentLabel}
        </div>
        <div style={{ marginTop: 2, fontSize: 14, fontWeight: 800, lineHeight: 1.25, whiteSpace: 'nowrap' }}>
          {selectedIntervalStartDate} 至
        </div>
      </div>
      {planningDeadlineControl}
    </div>
  );

  const planningFinancialSummary = (
    <div className="wish-planning-financial-summary" style={{ marginTop: 8, borderRadius: 10, padding: '8px 10px', backgroundColor: 'rgba(255,255,255,0.14)' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
        <span style={{ fontSize: 10, opacity: 0.8 }}>
          截至 {effectivePlanningDeadline} · 累计 {internPlan.selectedInternDays} 天
          <span className="wish-mobile-attendance" style={{ color: planningShortfallLabel ? '#fde68a' : undefined, fontSize: planningShortfallLabel ? 12 : undefined }}>
            {planningAttendanceLabel}
            {planningShortfallLabel ? (
              <span style={{ display: 'block', marginTop: 2, fontSize: 11, fontWeight: 600 }}>{planningShortfallLabel}</span>
            ) : null}
          </span>
        </span>
        <span style={{ fontSize: 19, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>¥{formatCurrency(internPlan.projectedTotalSaving)}</span>
      </div>
      <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,0.2)', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '5px 10px', fontSize: 10 }}>
        <button
          type="button"
          className="wish-planning-detail-trigger wish-planning-income-trigger"
          title={incomeTooltip}
          aria-label="收入明细"
          aria-expanded={planningDetail === 'income'}
          aria-controls="wish-planning-detail"
          aria-haspopup="dialog"
          onClick={() => togglePlanningDetail('income')}
        >
          <span style={{ opacity: 0.78 }}>收入</span>
          <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums', textDecoration: 'underline dotted', textUnderlineOffset: 2 }}>¥{formatCurrency(internPlan.recommendedIncome)}</span>
        </button>
        <div style={{ opacity: 0.78 }}>生活开支（含信用卡）</div>
        <div style={{ textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>−¥{formatCurrency(internPlan.totalLivingExpense)}</div>
        <div className="wish-planning-expense-links">
          <button
            type="button"
            className="wish-planning-detail-trigger"
            title={lifeExpenseTooltip}
            aria-label="生活开支明细"
            aria-expanded={planningDetail === 'life'}
            aria-controls="wish-planning-detail"
            aria-haspopup="dialog"
            onClick={() => togglePlanningDetail('life')}
          >
            “活” ¥{formatCurrency(internPlan.recommendedLifeExpense)}
          </button>
          {' · '}
          <button
            type="button"
            className="wish-planning-detail-trigger"
            title={creditRepaymentTooltip}
            aria-label="信用卡明细"
            aria-expanded={planningDetail === 'credit'}
            aria-controls="wish-planning-detail"
            aria-haspopup="dialog"
            onClick={() => togglePlanningDetail('credit')}
          >
            信用卡 ¥{formatCurrency(internPlan.repayment)}
          </button>
          {planningLongBondRepay > 0.005 && <> · 长债已抵 ¥{formatCurrency(planningLongBondRepay)}</>}
        </div>
        {config.raiseSavings?.enabled !== false && <>
        <div style={{ opacity: 0.78 }}>涨薪存半</div>
        <div style={{ textAlign: 'right', fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>
          −¥{formatCurrency(internPlan.projectedRaiseSavings)}
        </div>
        </>}
        <div style={{ opacity: 0.78 }}>结余</div>
        <div style={{ textAlign: 'right', fontWeight: 800, fontVariantNumeric: 'tabular-nums', color: internPlan.projectedSurplus >= 0 ? '#dcfce7' : '#fde68a' }}>
          {internPlan.projectedSurplus >= 0 ? '' : '−'}¥{formatCurrency(Math.abs(internPlan.projectedSurplus))}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 4, marginTop: 7 }}>
        <div style={{ borderRadius: 7, backgroundColor: 'rgba(255,255,255,0.12)', padding: '5px 4px', textAlign: 'center' }}>
          <div style={{ fontSize: 9, opacity: 0.72 }}>消费</div>
          <div style={{ marginTop: 1, fontSize: 10, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>¥{formatCurrency(internPlan.projectedConsumption)}</div>
          {internPlan.consumptionTransferredToWish > 0.005 && internPlan.consumptionTransferWishNames.length > 0 ? (
            <div style={{ marginTop: 2, fontSize: 8, lineHeight: 1.3, opacity: 0.7, overflowWrap: 'anywhere' }}>
              （−¥{formatCurrency(internPlan.consumptionTransferredToWish)} {internPlan.consumptionTransferWishNames.join('、')}）
            </div>
          ) : null}
        </div>
        <div style={{ borderRadius: 7, backgroundColor: 'rgba(255,255,255,0.12)', padding: '5px 4px', textAlign: 'center' }}>
          <div style={{ fontSize: 9, opacity: 0.72 }}>心愿</div>
          <div style={{ marginTop: 1, fontSize: 10, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>¥{formatCurrency(internPlan.projectedWishBalance)}</div>
          {internPlan.spentWishAmount > 0.005 && internPlan.spentWishNames.length > 0 ? (
            <div style={{ marginTop: 2, fontSize: 8, lineHeight: 1.3, opacity: 0.7, overflowWrap: 'anywhere' }}>
              （−¥{formatCurrency(internPlan.spentWishAmount)} {internPlan.spentWishNames.join('、')}）
            </div>
          ) : null}
        </div>
        <div style={{ borderRadius: 7, backgroundColor: 'rgba(255,255,255,0.12)', padding: '5px 4px', textAlign: 'center' }}>
          <div style={{ fontSize: 9, opacity: 0.72 }}>放进理财</div>
          <div style={{ marginTop: 1, fontSize: 10, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>¥{formatCurrency(internPlan.projectedInvestmentSaving)}</div>
        </div>
      </div>
    </div>
  );

  if (activeView === 'savings-calendar') return <SavingsCalendar onBack={() => setActiveView('wishes')} />;

  if (activeView === 'shopping') {
    return (
      <ShoppingList
        items={config.shoppingList ?? []}
        onChange={(shoppingList) => setConfig({ shoppingList })}
        onBack={() => setActiveView('wishes')}
      />
    );
  }

  return (
    <div className="wishes-page-shell">
      <dialog
        ref={planningDetailRef}
        id="wish-planning-detail"
        className="wish-planning-detail"
        aria-labelledby="wish-planning-detail-title"
        onCancel={(event) => {
          event.preventDefault();
          setPlanningDetail(null);
        }}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (event.clientX < bounds.left || event.clientX > bounds.right
            || event.clientY < bounds.top || event.clientY > bounds.bottom) {
            setPlanningDetail(null);
          }
        }}
      >
        {planningDetail ? (
          <>
            <div className="wish-planning-detail-heading">
              <strong id="wish-planning-detail-title">{planningDetails[planningDetail].title}</strong>
              <button type="button" aria-label="关闭明细" onClick={() => setPlanningDetail(null)}>×</button>
            </div>
            <div className="wish-planning-detail-deadline">截至 {effectivePlanningDeadline}</div>
            <div className="wish-planning-detail-lines" tabIndex={0}>
              {planningDetails[planningDetail].text.split('\n').map((line, index) => <div key={index}>{line}</div>)}
            </div>
          </>
        ) : null}
      </dialog>
      <WishTimeline
        entries={timelineEntries}
        activeStartDate={activeTimelineStartDate}
        activeEndDate={activeTimelineEndDate}
        activeRangeLabel={activeTimelineTrip ? '当前心愿关联行程' : '当前心愿截止日'}
      />
      <div className="wishes-page-content">
      <div className="wishes-page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: '0 0 2px' }}>心愿</h1>
          <p style={{ fontSize: 13, color: C.sub, margin: 0 }}>把想要的，变成每个月做得到的</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <button
            type="button"
            onClick={() => setActiveView('savings-calendar')}
            className="wish-button"
          >
            📅 攒钱日历
          </button>
          <button
            type="button"
            onClick={() => setActiveView('shopping')}
            className="wish-button"
          >
            🛒 购物清单
          </button>
          <button
            type="button"
            aria-expanded={deadlineSettingsOpen}
            onClick={() => setDeadlineSettingsOpen((open) => !open)}
            className="wish-button"
          >
            ⚙ 时间节点
          </button>
          <button
            type="button"
            onClick={addWish}
            className="wish-button wish-button--primary"
          >
            + 添加心愿
          </button>
        </div>
      </div>

      {deadlineSettingsOpen ? (
        <section aria-label="时间节点设置" style={{ border: '1px solid #ddd6fe', borderRadius: 13, backgroundColor: '#faf7ff', padding: '10px', margin: '-5px 0 12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: deadlineMilestones.length > 0 ? 7 : 0 }}>
            <strong style={{ color: '#4c1d95', fontSize: 12 }}>时间节点</strong>
            <button type="button" onClick={addDeadlineMilestone} style={{ border: 'none', background: 'transparent', color: C.purple, padding: '2px 4px', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>+ 添加节点</button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {visibleDeadlineMilestones.map((milestone) => (
              <div key={milestone.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.3fr) auto', alignItems: 'center', gap: 6 }}>
                <input
                  aria-label="节点名称"
                  value={milestone.name}
                  onChange={(event) => updateDeadlineMilestone(milestone.id, 'name', event.target.value)}
                  placeholder="节点名称"
                  style={{ minWidth: 0, border: '1px solid #ddd6fe', borderRadius: 8, backgroundColor: '#fff', padding: '6px 8px', outline: 'none', color: '#202124', fontSize: 12 }}
                />
                <input
                  type="date"
                  aria-label={`${milestone.name || '时间节点'}日期`}
                  value={milestone.date}
                  onChange={(event) => updateDeadlineMilestone(milestone.id, 'date', event.target.value)}
                  style={{ minWidth: 0, border: '1px solid #ddd6fe', borderRadius: 8, backgroundColor: '#fff', padding: '5px 8px', outline: 'none', color: milestone.date ? '#202124' : C.sub, fontSize: 12 }}
                />
                <label style={{ gridColumn: '1 / 3', gridRow: 2, display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: C.purple }}>
                  <input type="radio" name="default-wish-deadline" aria-label={`${milestone.name || '时间节点'}设为默认`}
                    checked={config.defaultWishDeadlineMilestoneId === milestone.id && !!defaultWishDeadline(deadlineMilestones, milestone.id, todayKey)}
                    disabled={!defaultWishDeadline(deadlineMilestones, milestone.id, todayKey)}
                    onChange={() => setConfig({ defaultWishDeadlineMilestoneId: milestone.id })} />默认
                </label>
                <button type="button" aria-label={`删除${milestone.name || '时间节点'}`} onClick={() => removeDeadlineMilestone(milestone.id)} style={{ border: 'none', background: 'transparent', color: '#9aa0a6', padding: '2px 4px', fontSize: 18, cursor: 'pointer', lineHeight: 1 }}>×</button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <div className="wishes-planning-grid">
      <div className="wish-planning-column">
      <section className="wish-planning-panel" style={{ background: 'linear-gradient(145deg, #6d28d9 0%, #8b5cf6 58%, #a78bfa 100%)', color: '#fff', borderRadius: 16, padding: '16px', marginBottom: 12, boxShadow: '0 8px 24px rgba(109,40,217,0.2)' }}>
        {internPlan.wishAmountIncludingLife > 0 ? (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ flex: 1, minWidth: 0, fontSize: 24, lineHeight: 1.15, fontWeight: 800, fontVariantNumeric: 'tabular-nums', letterSpacing: -0.4 }}>
                {planningAttendanceLabel}
                {planningShortfallLabel ? (
                  <div style={{ marginTop: 5, fontSize: 13, lineHeight: 1.4, fontWeight: 600, letterSpacing: 0, opacity: 0.85 }}>
                    {planningShortfallLabel}
                  </div>
                ) : null}
              </div>
              {planningHeadingAside}
            </div>
            {internPlan.usesConsumptionTransfer || internPlan.minimumInternDays === null ? (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 7, marginTop: 10 }}>
                <button
                  type="button"
                  aria-label="把规划范围内所有非寄非游的中国法定工作日设为实习"
                  disabled={allInternDaysApplied || availableSelectableInternDays === 0}
                  onClick={applyAllInternDays}
                  style={{ minWidth: 0, border: '1px solid rgba(255,255,255,0.5)', borderRadius: 9, backgroundColor: allInternDaysApplied ? 'rgba(255,255,255,0.12)' : '#fff', color: allInternDaysApplied ? 'rgba(255,255,255,0.68)' : C.purple, padding: '7px 8px', fontSize: 10, fontWeight: 800, cursor: allInternDaysApplied || availableSelectableInternDays === 0 ? 'default' : 'pointer' }}
                >
                  {availableSelectableInternDays === 0
                    ? '没有可改的工作日'
                    : allInternDaysApplied
                      ? '日历已全部实习'
                      : `一键全部实习 · ${availableSelectableInternDays} 天`}
                </button>
                <button
                  type="button"
                  aria-label="把规划范围内所有非寄非游的中国法定工作日设为不实习"
                  disabled={noInternDaysApplied || availableSelectableInternDays === 0}
                  onClick={applyNoInternDays}
                  style={{ minWidth: 0, border: '1px solid rgba(255,255,255,0.5)', borderRadius: 9, backgroundColor: noInternDaysApplied ? 'rgba(255,255,255,0.12)' : '#fff', color: noInternDaysApplied ? 'rgba(255,255,255,0.68)' : C.purple, padding: '7px 8px', fontSize: 10, fontWeight: 800, cursor: noInternDaysApplied || availableSelectableInternDays === 0 ? 'default' : 'pointer' }}
                >
                  {noInternDaysApplied ? '已全部不实习' : '一键全部不实习'}
                </button>
              </div>
            ) : (
              <>
                <div style={{ marginTop: 8, borderRadius: 10, padding: '8px 10px', backgroundColor: 'rgba(255,255,255,0.14)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 11, fontWeight: 700 }}>实习天数</span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 5 }}>
                      <button
                        type="button"
                        aria-label="把规划范围内所有非寄非游的中国法定工作日设为实习"
                        disabled={allInternDaysApplied || availableSelectableInternDays === 0}
                        onClick={applyAllInternDays}
                        style={{ border: '1px solid rgba(255,255,255,0.42)', borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.12)', color: '#fff', padding: '4px 7px', fontSize: 9, fontWeight: 700, cursor: allInternDaysApplied || availableSelectableInternDays === 0 ? 'default' : 'pointer', opacity: allInternDaysApplied ? 0.55 : 1 }}
                      >
                        {availableSelectableInternDays === 0 ? '无可改工作日' : allInternDaysApplied ? '已全部实习' : '本段全部实习'}
                      </button>
                      <button
                        type="button"
                        aria-label="把规划范围内所有非寄非游的中国法定工作日设为不实习"
                        disabled={noInternDaysApplied || availableSelectableInternDays === 0}
                        onClick={applyNoInternDays}
                        style={{ border: '1px solid rgba(255,255,255,0.42)', borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.12)', color: '#fff', padding: '4px 7px', fontSize: 9, fontWeight: 700, cursor: noInternDaysApplied || availableSelectableInternDays === 0 ? 'default' : 'pointer', opacity: noInternDaysApplied ? 0.55 : 1 }}
                      >
                        {noInternDaysApplied ? '已全部不实习' : '本段全部不实习'}
                      </button>
                      <span style={{ fontSize: 16, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>{selectedIntervalInternDays} 天</span>
                    </span>
                  </div>
                  {minimumSelectableInternDays < availableSelectableInternDays ? (
                    <>
                      <input
                        type="range"
                        aria-label="规划实习天数"
                        aria-valuetext={`${selectedIntervalInternDays} 天`}
                        min={selectedIntervalInternDays === 0 ? 0 : minimumSelectableInternDays}
                        max={availableSelectableInternDays}
                        step={1}
                        value={selectedIntervalInternDays}
                        onChange={(event) => {
                          const value = Number(event.target.value);
                          setSelectedInternDays(value === 0 ? 0 : Math.max(value, minimumSelectableInternDays));
                        }}
                        style={{ width: '100%', margin: '6px 0 2px', accentColor: '#fff', cursor: 'pointer' }}
                      />
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 9, opacity: 0.72 }}>
                        <span>{selectedIntervalInternDays === 0 ? `当前不实习 · 满足心愿需 ${minimumSelectableInternDays} 天` : `满足心愿 ${minimumSelectableInternDays} 天`}</span>
                        <span>本段工作日上限 {availableSelectableInternDays} 天</span>
                      </div>
                    </>
                  ) : null}
                </div>
              </>
            )}
            {planningFinancialSummary}
          </>
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, marginBottom: 4 }}>
              <div style={{ flex: 1, minWidth: 0, fontSize: 16, fontWeight: 800 }}>给心愿一个截止日期</div>
              {planningHeadingAside}
            </div>
            <div style={{ fontSize: 11, lineHeight: 1.5, opacity: 0.82 }}>填入目标、已攒金额和 DDL，就会自动算出在能攒够的前提下最少需要实习几天。</div>
          </>
        )}
      </section>

      <WishCompactCalendar
        visibleMonth={planningCalendarMonth}
        minimumMonth={minimumPlanningMonth}
        maximumMonth={maximumPlanningMonth}
        intervalStartDate={selectedIntervalStartDate}
        intervalEndDate={effectivePlanningDeadline}
        highlightedStartDate={activeTimelineStartDate}
        highlightedEndDate={activeTimelineEndDate}
        today={todayKey}
        tagMap={tagMap}
        scheduledInternDates={scheduledPlanDates}
        confirmedExpenses={confirmedExpenses}
        holidayDataByYear={holidayDataByYear}
        internship={internship}
        legacyCutoffPreference={legacyCutoffPreference}
        onPreviousMonth={() => {
          if (planningCalendarMonth > minimumPlanningMonth) {
            setVisiblePlanningMonth(offsetMonthKey(planningCalendarMonth, -1));
          }
        }}
        onNextMonth={() => {
          if (planningCalendarMonth < maximumPlanningMonth) {
            setVisiblePlanningMonth(offsetMonthKey(planningCalendarMonth, 1));
          }
        }}
      />
      </div>

      <div
        ref={wishListScrollRef}
        className="wish-list-scroll"
      >
      <WishDebtSummary wishes={wishes} total={config.wishDebtTotal} onChange={updateDebtTotal} />
      {mergeOpen && <WishMergeDialog
        wishes={storedWishes} resolved={wishes} trips={allTripSegments} events={useCalendarStore.getState().outlookWishEvents.filter((event) => event.available !== false)}
        tripTags={tripTags} history={config.wishMerges ?? []} today={todayKey} onClose={() => setMergeOpen(false)}
        onMerge={(sources, result) => {
          const current = useConfigStore.getState().config;
          const change = applyWishMerge(current.wishes ?? [], sources, result, crypto.randomUUID(), new Date().toISOString());
          setConfig({ wishes: change.wishes, wishMerges: [...(current.wishMerges ?? []), change.record],
            dismissedTripWishStarts: updateTripWishDismissals(current.wishes ?? [], change.wishes, current.dismissedTripWishStarts) });
          setSelectedSegmentDays({}); setActiveWishId(result.id);
        }}
        onUndo={(record) => {
          const current = useConfigStore.getState().config;
          const authoritative = current.wishMerges?.find((item) => item.id === record.id);
          if (!authoritative) throw new Error('合并记录已变更，请刷新');
          const restored = undoWishMerge(current.wishes ?? [], authoritative);
          setConfig({ wishes: restored, wishMerges: current.wishMerges!.map((item) => item.id === record.id ? { ...item, undoneAt: new Date().toISOString() } : item),
            dismissedTripWishStarts: updateTripWishDismissals(current.wishes ?? [], restored, current.dismissedTripWishStarts) });
          setSelectedSegmentDays({});
        }}
      />}
      <Card className="wish-list-card" title="心愿清单" headerAction={<div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: C.sub }}>
        <span>{normalizedWishSearch ? `${visiblePlanItems.length} / ${wishes.length} 个心愿` : `${wishes.length} 个心愿`}</span>
        <button type="button" onClick={() => setMergeOpen(true)} className="wish-button wish-button--small">合并</button>
      </div>}>
        <div className="wish-search" role="search" aria-label="心愿搜索">
          <input
            type="search"
            aria-label="搜索心愿或标签"
            placeholder="搜索心愿或标签"
            value={wishSearch}
            onChange={(event) => setWishSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setWishSearch('');
            }}
          />
          {wishSearch && <button type="button" aria-label="清空心愿搜索" onClick={() => setWishSearch('')}>清空</button>}
        </div>
        {wishes.length === 0 && (
          <div style={{ textAlign: 'center', padding: '26px 12px 20px', color: C.sub }}>
            <div style={{ fontSize: 30, marginBottom: 8 }}>♡</div>
            <div style={{ fontSize: 13, fontWeight: 700, color: '#3c4043' }}>还没有心愿</div>
            <div style={{ fontSize: 11, marginTop: 4 }}>先写下一个想实现的目标吧</div>
          </div>
        )}
        {wishes.length > 0 && visiblePlanItems.length === 0 && (
          <div role="status" style={{ textAlign: 'center', padding: '26px 12px 20px', color: C.sub, fontSize: 12 }}>没有匹配的心愿</div>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {selectedPlanningWish && visiblePlanItems.length > 0 ? (
            <section ref={mobileSummaryRef} className="wish-mobile-financial-summary" aria-label={`${selectedPlanningWish.name} 收支规划`}>
              {planningFinancialSummary}
            </section>
          ) : null}
          {visiblePlanItems.map((item) => {
            const daysRemaining = item.deadline ? daysUntilDate(item.deadline, today) : null;
            const targetKey = `${item.id}:targetAmount`;
            const savedKey = `${item.id}:savedAmount`;
            const confirmedSavedAmount = item.savedAmount;
            const ticketKey = `${item.id}:travelTicketAmount`;
            const lifeCorrectionKey = `${item.id}:travelLifeCorrectionAmount`;
            const linkedTrips = allTripSegments.filter((trip) => wishTripStarts(item).includes(trip.startDate));
            const linkedTrip = linkedTrips.find((trip) => trip.startDate <= todayKey && trip.endDate >= todayKey)
              ?? linkedTrips.find((trip) => trip.startDate > todayKey) ?? linkedTrips[0];
            const isOngoingTrip = item.isActive && linkedTrip
              && linkedTrip.startDate <= todayKey && linkedTrip.endDate >= todayKey;
            const linkedDates = wishTripStarts(item).flatMap((start) => tripDatesByStart[start] ?? []);
            const itemTravelDays = linkedDates.length ? new Set(linkedDates).size : Math.max(Math.round(item.plannedTravelDays ?? 0), 0);
            const lodgingNights = Math.max(itemTravelDays - 1, 0);
            const travelBudget = resolveWishTravelBudget(item, itemTravelDays, stats.stateDailyAvg.travel);
            const lodgingAmountMode = travelBudget.lodgingActual !== undefined ? 'total' : lodgingAmountModes[item.id] ?? 'daily';
            const lodgingKey = `${item.id}:travelLodging:${lodgingAmountMode}`;
            const itemLodgingDailyAmount = Number.isFinite(item.travelLodgingDailyAmount)
              ? Math.max(item.travelLodgingDailyAmount ?? 0, 0)
              : itemTravelDays > 0
                ? Math.max(item.travelLodgingAmount ?? 0, 0) / Math.max(itemTravelDays - 1, 1)
                : 0;
            const itemExtraExpenses = resolveWishExtraExpenseItems(item);
            const travelEstimate = travelBudget.estimate;
            const lodgingInputAmount = lodgingAmountMode === 'total'
              ? travelEstimate.lodgingAmount
              : itemLodgingDailyAmount;
            const itemTravelLifeAmount = travelEstimate.lifeAmount;
            const itemTravelLifeCorrectionAmount = Number.isFinite(item.travelLifeCorrectionAmount)
              ? Math.min(Math.max(item.travelLifeCorrectionAmount ?? 0, 0), itemTravelLifeAmount)
              : 0;
            const itemAdjustedTravelLifeAmount = Math.max(
              itemTravelLifeAmount - itemTravelLifeCorrectionAmount,
              0,
            );
            const itemTravelConsumptionAmount = itemTravelDays * Math.max(stats.stateConsumptionDailyAvg.travel, 0);
            const roundedTravelTargetAmount = roundToSitePrecision(
              Math.max(travelEstimate.targetAmount - itemTravelLifeCorrectionAmount, 0),
            );
            const funding = calculateWishFunding(item, itemAdjustedTravelLifeAmount);
            const remainingActualWishSavingAmount = funding.remainingAmount;
            const hasActualTarget = item.billSpending?.ended === true;
            const progress = funding.fundingTarget > 0 ? funding.progress : item.targetAmount > 0 || hasActualTarget ? 1 : 0;
            const actualWishSavingCompleted = (item.targetAmount > 0 || funding.consumptionSpentAmount > 0 || hasActualTarget)
              && remainingActualWishSavingAmount <= 0;
            const budgetEstimateVisible = !hasActualTarget && budgetEstimateWishId === item.id;
            const amountField = (
              <div style={{ minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 10, color: C.sub, marginBottom: 4 }}>{hasActualTarget ? '实际花销' : '目标金额'}</span>
                {hasActualTarget ? (
                  <WishActualAmount label={`${item.name} 实际花销`} original={item.billSpending!.estimatedTargetAmount} actual={item.targetAmount} showSpentLabel={!actualWishSavingCompleted} />
                ) : <div style={{ display: 'flex', alignItems: 'center', gap: 4, border: `1px solid ${budgetEstimateWishId === item.id ? '#c4b5fd' : '#e5e7eb'}`, borderRadius: 9, backgroundColor: '#fff', padding: '6px 8px', boxShadow: budgetEstimateWishId === item.id ? '0 0 0 2px #ede9fe' : 'none' }}>
                  <span style={{ fontSize: 11, color: C.sub }}>¥</span>
                  <AmountInput
                    aria-label="目标金额"
                    aria-expanded={budgetEstimateVisible}
                    aria-controls={`budget-estimate-${item.id}`}
                    value={amountDrafts[targetKey] ?? (item.targetAmount ? String(item.targetAmount) : '')}
                    onChange={(raw) => updateAmount(item.id, 'targetAmount', raw)}
                    onFocus={() => setBudgetEstimateWishId(item.id)}
                    onBlur={() => finishAmountEdit(item.id, 'targetAmount')}
                    placeholder="0"
                    style={{ width: '100%', minWidth: 0, border: 'none', outline: 'none', background: 'transparent', textAlign: 'right', fontSize: 12, fontWeight: 700, color: C.purple }}
                  />
                </div>}
              </div>
            );
            const isSelectedPlanningWish = selectedPlanningWish?.id === item.id;
            const itemShortfallWorkDays = milestonePlan.segmentByWishId[item.id]?.cumulativePlan.shortfallWorkDays;
            return (
              <div
                key={item.id}
                data-wish-id={item.id}
                aria-current={isSelectedPlanningWish ? 'true' : undefined}
                onClick={() => {
                  if (selectableWishIds.has(item.id)) setActiveWishId(item.id);
                }}
                onFocusCapture={() => {
                  if (selectableWishIds.has(item.id)) setActiveWishId(item.id);
                }}
                style={{ border: `1px solid ${isSelectedPlanningWish ? '#8b5cf6' : item.isActive ? '#e9d5ff' : '#e5e7eb'}`, backgroundColor: item.isActive ? '#fdfaff' : '#fafafa', borderRadius: 14, padding: '12px', boxShadow: isSelectedPlanningWish ? '0 0 0 2px rgba(139,92,246,0.14)' : 'none', transition: 'border-color 0.15s ease, box-shadow 0.15s ease' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button
                    type="button"
                    aria-label={item.isActive ? '暂停心愿' : '启用心愿'}
                    onClick={() => updateWish(item.id, 'isActive', !item.isActive)}
                    style={{ flexShrink: 0, width: 18, height: 18, borderRadius: '50%', border: `2px solid ${item.isActive ? C.purple : '#d1d5db'}`, backgroundColor: item.isActive ? C.purple : '#fff', cursor: 'pointer', boxShadow: item.isActive ? 'inset 0 0 0 3px #fff' : 'none' }}
                  />
                  <input
                    aria-label="心愿名称"
                    value={item.name}
                    onChange={(event) => updateWish(item.id, 'name', event.target.value)}
                    style={{ flex: 1, minWidth: 0, border: 'none', borderBottom: '1px solid transparent', outline: 'none', background: 'transparent', fontSize: 14, fontWeight: 700, color: item.isActive ? '#202124' : '#9aa0a6' }}
                  />
                  <div className="wish-card-actions">
                    <button
                      type="button" aria-label={`编辑${item.name}时间与绑定`} title="时间与绑定"
                      onClick={() => setEditingScheduleId(item.id)}
                      className="wish-icon-button wish-icon-button--accent"
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                        <circle cx="12" cy="12" r="8" />
                        <path d="M12 7v5h5" />
                      </svg>
                    </button>
                    <button type="button" className="wish-icon-button" aria-label="删除心愿" title="删除心愿" onClick={() => removeWish(item.id)}>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true" focusable="false">
                        <path d="m5 5 14 14M19 5 5 19" />
                      </svg>
                    </button>
                  </div>
                </div>

                {actualWishSavingCompleted ? (
                  <WishSpendingSummary wish={item} completedAmount={amountField} travelDays={itemTravelDays} />
                ) : <>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 9, marginTop: 12 }}>
                  {amountField}
                  <div style={{ display: 'block' }}>
                    <span style={{ display: 'block', fontSize: 10, color: C.sub, marginBottom: 4 }}>已经攒下</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, border: '1px solid #e5e7eb', borderRadius: 9, backgroundColor: '#fff', padding: '6px 8px' }}>
                      <span style={{ fontSize: 11, color: C.sub }}>¥</span>
                      <AmountInput
                        aria-label="已攒金额"
                        value={amountDrafts[savedKey] ?? (confirmedSavedAmount ? String(confirmedSavedAmount) : '')}
                        onChange={(raw) => updateAmount(item.id, 'savedAmount', raw)}
                        onBlur={() => finishAmountEdit(item.id, 'savedAmount')}
                        placeholder="0"
                        style={{ width: '100%', minWidth: 0, border: 'none', outline: 'none', background: 'transparent', textAlign: 'right', fontSize: 12, fontWeight: 700, color: C.green }}
                      />
                    </div>
                  </div>
                </div>

                <WishSpendingSummary wish={item} travelDays={itemTravelDays} />
                </>}

                {editingScheduleId === item.id && <WishScheduleEditor
                  wish={storedWishes.find((wish) => wish.id === item.id)!}
                  trips={allTripSegments.filter((trip) => wishTripStarts(item).includes(trip.startDate) || !linkedTripStartDates.has(trip.startDate))}
                  tripLabels={tripTags}
                  events={useCalendarStore.getState().outlookWishEvents.filter((event) => event.available !== false
                    && (item.outlookEventKeys?.includes(event.key) || !linkedOutlookEventKeys.has(event.key)))}
                  billTags={[...new Set(flattenExpenseItems(expenseItems).flatMap((bill) => (bill.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean)))]}
                  onCancel={() => setEditingScheduleId(null)}
                  onSave={(patch) => { updateWishFields(item.id, patch); setEditingScheduleId(null); }}
                />}

                {budgetEstimateVisible && (
                <div style={{ marginTop: 9, borderRadius: 10, border: '1px solid #ede9fe', backgroundColor: '#faf7ff', padding: '8px 9px' }}>
                  {budgetEstimateVisible && itemTravelDays <= 0 && (
                    <div id={`budget-estimate-${item.id}`} style={{ marginTop: 8, borderTop: '1px dashed #ddd6fe', paddingTop: 8, fontSize: 10, color: C.purple, lineHeight: 1.5 }}>
                      请先关联出游或填写出游天数
                    </div>
                  )}
                  {budgetEstimateVisible && itemTravelDays > 0 && (
                    <div id={`budget-estimate-${item.id}`} style={{ marginTop: 8, borderTop: '1px dashed #ddd6fe', paddingTop: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
                        <span style={{ fontSize: 10, fontWeight: 800, color: C.purple }}>预算预估</span>
                        <button
                          type="button"
                          onClick={() => setBudgetEstimateWishId(null)}
                          style={{ border: 'none', background: 'transparent', color: C.sub, padding: 0, fontSize: 9, cursor: 'pointer' }}
                        >
                          收起
                        </button>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 7 }}>
                        <label>
                          <span style={{ display: 'block', marginBottom: 3, fontSize: 9, color: C.sub }}>机票/高铁</span>
                          {travelBudget.ticketActual !== undefined ? (
                            <WishActualAmount label={`${item.name} 机票/高铁`} original={travelBudget.original.ticketAmount} actual={travelBudget.ticketActual} />
                          ) : <div style={{ display: 'flex', alignItems: 'center', gap: 3, borderRadius: 7, backgroundColor: '#fff', padding: '5px 6px' }}>
                            <span style={{ fontSize: 10, color: C.sub }}>¥</span>
                            <AmountInput
                              aria-label={`${item.name} 机票/高铁价格`}
                              value={amountDrafts[ticketKey] ?? (item.travelTicketAmount ? String(item.travelTicketAmount) : '')}
                              onChange={(raw) => updateAmount(item.id, 'travelTicketAmount', raw)}
                              onBlur={() => finishAmountEdit(item.id, 'travelTicketAmount')}
                              placeholder="0"
                              style={{ width: '100%', minWidth: 0, border: 'none', outline: 'none', backgroundColor: 'transparent', textAlign: 'right', fontSize: 11, fontWeight: 700, color: C.purple }}
                            />
                          </div>}
                        </label>
                        <div>
                          <span style={{ display: 'flex', alignItems: 'center', marginBottom: 3, fontSize: 9, color: C.sub }}>
                            酒店
                            <button
                              type="button"
                              aria-label={`${item.name} 酒店价格当前为${lodgingAmountMode === 'daily' ? '每天' : '总价'}，点击切换为${lodgingAmountMode === 'daily' ? '总价' : '每天'}`}
                              aria-pressed={lodgingAmountMode === 'total'}
                              disabled={travelBudget.lodgingActual !== undefined}
                              onClick={() => toggleLodgingAmountMode(item.id)}
                              style={{ border: 'none', borderBottom: '1px dotted currentColor', backgroundColor: 'transparent', color: C.purple, padding: 0, font: 'inherit', lineHeight: 'inherit', cursor: 'pointer' }}
                            >
                              {lodgingAmountMode === 'daily' ? '/天' : '总价'}
                            </button>
                          </span>
                          {travelBudget.lodgingActual !== undefined ? (
                            <WishActualAmount label={`${item.name} 酒店`} original={travelBudget.original.lodgingAmount} actual={travelBudget.lodgingActual} />
                          ) : <div style={{ display: 'flex', alignItems: 'center', gap: 3, borderRadius: 7, backgroundColor: '#fff', padding: '5px 6px' }}>
                            <span style={{ fontSize: 10, color: C.sub }}>¥</span>
                            <AmountInput
                              aria-label={`${item.name} 酒店${lodgingAmountMode === 'daily' ? '日均价格' : '总价'}`}
                              value={amountDrafts[lodgingKey] ?? (lodgingInputAmount ? String(roundToSitePrecision(lodgingInputAmount)) : '')}
                              onChange={(raw) => updateLodgingAmount(item.id, raw, lodgingNights, lodgingAmountMode)}
                              onBlur={() => finishLodgingAmountEdit(item.id, lodgingAmountMode)}
                              placeholder="0"
                              style={{ width: '100%', minWidth: 0, border: 'none', outline: 'none', backgroundColor: 'transparent', textAlign: 'right', fontSize: 11, fontWeight: 700, color: C.purple }}
                            />
                          </div>}
                        </div>
                        <div style={{ gridColumn: '1 / -1' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                            <span style={{ fontSize: 9, color: C.sub }}>额外消费（计入心愿）</span>
                            <button
                              type="button"
                              onClick={() => addWishExtraExpense(item.id, itemExtraExpenses)}
                              style={{ border: 'none', backgroundColor: 'transparent', color: C.purple, padding: 0, fontSize: 9, fontWeight: 700, cursor: 'pointer' }}
                            >
                              + 添加一笔
                            </button>
                          </div>
                          {itemExtraExpenses.length === 0 ? (
                            <button
                              type="button"
                              onClick={() => addWishExtraExpense(item.id, itemExtraExpenses)}
                              style={{ width: '100%', border: '1px dashed #ddd6fe', borderRadius: 7, backgroundColor: 'rgba(255,255,255,0.55)', color: '#8b5cf6', padding: '6px 8px', fontSize: 9, cursor: 'pointer' }}
                            >
                              添加电影票、冲浪等消费
                            </button>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                              {travelBudget.extras.map((expense, expenseIndex) => {
                                const expenseAmountKey = `${item.id}:extraExpense:${expense.id}:amount`;
                                return (
                                  <div key={expense.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 92px 18px', alignItems: 'center', gap: 5 }}>
                                    <input
                                      aria-label={`${item.name} 第${expenseIndex + 1}笔额外消费名称`}
                                      value={expense.name}
                                      disabled={expense.actualAmount !== undefined}
                                      onChange={(event) => updateWishExtraExpense(item.id, itemExtraExpenses, expense.id, { name: event.target.value })}
                                      placeholder="电影票 / 冲浪"
                                      style={{ minWidth: 0, border: 'none', borderRadius: 7, outline: 'none', backgroundColor: '#fff', padding: '6px 7px', fontSize: 10, color: '#202124' }}
                                    />
                                    {expense.actualAmount !== undefined ? (
                                      <WishActualAmount label={`${item.name} ${expense.name}`} original={expense.amount} actual={expense.actualAmount} />
                                    ) : <div style={{ display: 'flex', alignItems: 'center', gap: 2, borderRadius: 7, backgroundColor: '#fff', padding: '5px 6px' }}>
                                      <span style={{ fontSize: 9, color: C.sub }}>¥</span>
                                      <AmountInput
                                        aria-label={`${item.name} 第${expenseIndex + 1}笔额外消费金额`}
                                        value={amountDrafts[expenseAmountKey] ?? (expense.amount ? String(expense.amount) : '')}
                                        onChange={(raw) => {
                                          setAmountDrafts((current) => ({ ...current, [expenseAmountKey]: raw }));
                                          updateWishExtraExpense(item.id, itemExtraExpenses, expense.id, { amount: sanitizeSignedAmount(raw) });
                                        }}
                                        onBlur={() => setAmountDrafts((current) => {
                                          const next = { ...current };
                                          delete next[expenseAmountKey];
                                          return next;
                                        })}
                                        placeholder="0"
                                        style={{ width: '100%', minWidth: 0, border: 'none', outline: 'none', backgroundColor: 'transparent', textAlign: 'right', fontSize: 10, fontWeight: 700, color: C.purple }}
                                      />
                                    </div>}
                                    <button
                                      type="button"
                                      aria-label={`删除${expense.name || `第${expenseIndex + 1}笔额外消费`}`}
                                      disabled={expense.actualAmount !== undefined}
                                      onClick={() => setWishExtraExpenses(item.id, itemExtraExpenses.filter((candidate) => candidate.id !== expense.id))}
                                      style={{ border: 'none', backgroundColor: 'transparent', color: '#9ca3af', padding: 0, fontSize: 16, lineHeight: 1, cursor: 'pointer' }}
                                    >
                                      ×
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 7 }}>
                        <span style={{ minWidth: 0, fontSize: 9, color: C.sub, lineHeight: 1.35 }}>
                          吃饭、小交通等“活”：{travelEstimate.days} 天 × ¥{formatCurrency(travelEstimate.dailyLifeAmount)}
                        </span>
                        <button
                          type="button"
                          disabled={roundedTravelTargetAmount <= 0}
                          onClick={() => updateWish(item.id, 'targetAmount', roundedTravelTargetAmount)}
                          style={{ flexShrink: 0, border: 'none', borderRadius: 7, backgroundColor: roundedTravelTargetAmount > 0 ? C.purple : '#e5e7eb', color: roundedTravelTargetAmount > 0 ? '#fff' : '#9ca3af', padding: '5px 7px', fontSize: 10, fontWeight: 700, cursor: roundedTravelTargetAmount > 0 ? 'pointer' : 'default' }}
                        >
                          采用 ¥{formatCurrency(roundedTravelTargetAmount)}
                        </button>
                      </div>
                    </div>
                  )}
                  {budgetEstimateVisible && itemTravelDays > 0 && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 5, marginTop: 7 }}>
                      <div style={{ borderRadius: 7, backgroundColor: '#fff', padding: '6px 5px', textAlign: 'center' }}>
                        <div style={{ fontSize: 9, color: C.sub }}>“活”</div>
                        <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3, marginTop: 4, color: C.blue, fontSize: 9, fontWeight: 700, whiteSpace: 'nowrap' }}>
                          <span>{formatCurrency(itemTravelLifeAmount)}</span>
                          <span>−</span>
                          <AmountInput
                            aria-label={`${item.name} 活修正额`}
                            value={amountDrafts[lifeCorrectionKey] ?? (item.travelLifeCorrectionAmount ? String(item.travelLifeCorrectionAmount) : '')}
                            onChange={(raw) => updateAmount(item.id, 'travelLifeCorrectionAmount', raw)}
                            onBlur={() => finishAmountEdit(item.id, 'travelLifeCorrectionAmount')}
                            placeholder="0"
                            style={{ width: 40, minWidth: 0, border: 'none', borderBottom: '1px solid #60a5fa', outline: 'none', backgroundColor: 'transparent', textAlign: 'center', fontSize: 9, fontWeight: 700, color: C.blue, padding: 0 }}
                          />
                          <span>=</span>
                          <span>{formatCurrency(itemAdjustedTravelLifeAmount)}</span>
                        </label>
                      </div>
                      <div style={{ borderRadius: 7, backgroundColor: '#fff', padding: '6px 5px', textAlign: 'center' }}>
                        <div style={{ fontSize: 9, color: C.sub }}>日常“消费”</div>
                        <div style={{ marginTop: 2, fontSize: 11, fontWeight: 700, color: C.orange }}>¥{formatCurrency(itemTravelConsumptionAmount)}</div>
                      </div>
                    </div>
                  )}
                </div>

                )}

                {!actualWishSavingCompleted && (
                <>
                <div style={{ height: 6, borderRadius: 999, backgroundColor: '#ede9fe', overflow: 'hidden', marginTop: 12 }}>
                  <div style={{ width: `${progress * 100}%`, height: '100%', borderRadius: 999, backgroundColor: progress >= 1 ? C.green : C.purple, transition: 'width 0.2s' }} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, marginTop: 6, fontSize: 10, color: C.sub }}>
                  <span>{item.targetAmount > 0 || hasActualTarget ? `完成 ${(progress * 100).toFixed(0)}%` : '等待填写目标'}</span>
                  {(item.targetAmount > 0 || hasActualTarget) && (
                    <span style={{ textAlign: 'right' }}>
                      <span style={{ display: 'block' }}>还差 ¥{formatCurrency(remainingActualWishSavingAmount)}</span>
                      {Boolean(itemShortfallWorkDays !== undefined && itemShortfallWorkDays !== null && itemShortfallWorkDays > 0) && (
                        <span style={{ display: 'block', marginTop: 2, color: C.orange, fontWeight: 700 }}>
                          行程后约需额外工作 {itemShortfallWorkDays} 天补上
                        </span>
                      )}
                    </span>
                  )}
                </div>

                <div style={{ marginTop: 10, borderRadius: 10, padding: '8px 9px', backgroundColor: isOngoingTrip ? '#f5f3ff' : item.deadlineState === 'overdue' ? '#fef2f2' : '#f5f3ff', color: isOngoingTrip ? C.purple : item.deadlineState === 'overdue' ? C.red : C.purple, fontSize: 11, fontWeight: 700, lineHeight: 1.5 }}>
                  {isOngoingTrip ? `进行中 · ${Number(linkedTrip.endDate.slice(5, 7))}/${Number(linkedTrip.endDate.slice(8, 10))} 结束` : <>
                    {!item.isActive && '已暂停，不计入最少实习规划'}
                    {item.isActive && item.deadlineState === 'none' && (remainingActualWishSavingAmount > 0 ? '无 DDL，按自己的节奏慢慢攒' : '填入目标金额后开始计算')}
                    {item.isActive && item.deadlineState === 'overdue' && `已超期 · 还需补 ¥${formatCurrency(remainingActualWishSavingAmount)}`}
                    {item.isActive && item.deadlineState === 'scheduled' && daysRemaining !== null && remainingActualWishSavingAmount > 0 && (
                      `${daysRemaining === 0 ? '今天截止' : `还剩 ${daysRemaining.toLocaleString('zh-CN')} 天`} · 截止前还需攒 ¥${formatCurrency(remainingActualWishSavingAmount)}`
                    )}
                    {item.isActive && item.deadlineState === 'scheduled' && item.targetAmount <= 0 && (itemTravelDays > 0 ? '填写机酒价格并采用估算后开始计算' : '填入目标金额后开始计算')}
                  </>}
                </div>
                </>
                )}
              </div>
            );
          })}
        </div>
      </Card>
      </div>
      </div>
      </div>
    </div>
  );
}
