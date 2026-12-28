import type { ExpenseScope } from '../stores/expenseScopeOverrideStore';

export type TagKind = 'intern' | 'school' | 'home' | 'travel';
export type FireExpenseScenario = TagKind | 'schoolTravel' | 'homeTravel' | 'independent' | 'independentTravel';

// ── 理财持仓 ──────────────────────────────────────────────────────
export interface InvestHoldings {
  us: number;
  eu: number;
  asia: number;
  a: number;
  longBond: number;
  usBond: number;
  gold: number;
}

export type InvestKey = keyof InvestHoldings;

export interface InvestAllocTargets extends InvestHoldings {}

export type InvestPositionStatus = 'active' | 'paused' | 'closed';
export type InvestQuoteSource = 'yahoo' | 'eastmoney-fund';

export type FundConfirmationRule = 'auto' | 1 | 2;
export type FundConfirmationOverride = { status: 'pending' } | { status: 'confirmed'; date: string };

export interface AlipayActualFund {
  code: string;
  name: string;
  totalAmount: number;
  holdingProfit: number;
  shares?: number;
  costPrice?: number;
  nav?: number; // NAV verified for this snapshot's holding amount, never a live replacement.
  navDate?: string;
  pendingOrdersComplete?: boolean;
  confirmedAmount?: number; // Explicit balance from a fund detail screenshot.
  pendingBuyAmount?: number; // Explicit unconfirmed cash; do not add order cash a second time.
  // Only a confirmed-position amount supports deriving cost from holding profit.
  amountKind: 'total' | 'confirmed';
}

export interface AlipayActualOrder {
  id: string;
  code: string;
  operationAt: string; // Beijing local time
  side: 'buy' | 'sell';
  quantity: number;
  unit: 'CNY' | 'shares';
  status: 'pending' | 'confirmed' | 'cancelled' | 'unknown';
  navDate?: string;
  confirmationDate?: string;
  expectedConfirmationDate?: string;
  expectedArrivalDate?: string; // Expected cash arrival, distinct from share confirmation.
  confirmedShares?: number;
  nav?: number;
  fee?: number;
}

export interface AlipayActualSnapshot {
  date: string;
  funds: AlipayActualFund[];
  orders: AlipayActualOrder[];
}

export interface PendingInvestmentBuy {
  id: string;
  ledgerTransactionId?: string; // Existing manual trade awaiting confirmation after a balance import.
  orderId?: string;
  matchKey: string;
  baseMatchKey: string;
  operationAt: string;
  amount?: number;
  fee?: number;
  currency: string;
  account?: string;
  name: string;
  symbol: string;
  groupKey: InvestKey;
  notBefore?: string; // Earliest Yimu T+1 booking date after an Alipay correction.
  booking?: {
    transactionId: string;
    date: string;
    navDate: string;
    shares: number;
    price: number;
    beforeFee: boolean;
  };
}

export interface InvestmentAccountBalance {
  account: string;
  shares: number;
  costPrice: number;
}

export interface InvestPositionItem {
  // Account balances roll up to the existing instrument. Realized profit stays on that instrument.
  accounts?: InvestmentAccountBalance[];
  accountSnapshotAt?: string;
  id: string;
  name: string;
  symbol: string;
  quoteSource?: InvestQuoteSource;
  quoteCurrency?: string;
  status: InvestPositionStatus;
  shares?: number;
  costPrice?: number;
  historicalProfitCny: number;
  historicalProfitCurrency?: string;
  profitInputMode?: 'cumulative' | 'historical';
  marketValueCny?: number;
  holdingProfitCny?: number;
  lastPrice?: number;
  lastCurrency?: string;
  lastFxRateToCny?: number;
  quoteAt?: string;
  pendingBuys?: PendingInvestmentBuy[];
  alipayCorrection?: {
    date: string;
    deferredBuys: { operationAt: string; amount: number; orderId?: string }[];
    // Preserve the observed cents despite rounded shares/cost. Invalidated by position edits.
    valuation?: { shares: number; costPrice: number; price: number; marketValueCny: number; holdingProfitCny: number };
  };
}

export type InvestPositionGroupKey = InvestKey | 'account' | 'aggregate';
export type InvestPositionItems = Partial<Record<InvestPositionGroupKey, InvestPositionItem[]>>;

export interface InvestmentTransactionRecord {
  id: string;
  date: string;
  occurredAt?: string;
  side: 'buy' | 'sell';
  name: string;
  symbol: string;
  groupKey: InvestKey;
  shares: number;
  price: number;
  fee: number;
  currency: string;
  quoteSource?: InvestQuoteSource;
  orderId?: string;
  operationAt?: string;
  confirmationAt?: string;
  amount?: number;
  account?: string;
  pendingMatchKey?: string;
  pendingBaseMatchKey?: string;
  costFromAmount?: boolean;
  applicationOrder?: number;
  positionBefore?: { shares: number; costPrice: number }; // 入账前基准，仅用于展示视图的校验与重放
  autoBuy?: {
    pendingId: string;
    status: 'estimated' | 'reconciled';
    navDate: string;
    beforeFee: boolean;
    beforeShares: number;
    beforeCostPrice: number;
    previousTransactionIds: string[];
    alipayAsOf?: string; // Reconciliable T+1 bridge above the observed Alipay balance.
  };
}

export interface InvestmentProfitBaseline {
  date: string;
  yearMonth: string;
  createdAt: string;
  positionItems: InvestPositionItems;
}

export interface UsStockHoldingItem {
  id: string;
  name: string;
  symbol: string;
  amountCny: number;
  shares?: number;
  costPrice?: number;
}

// ── AppConfig ─────────────────────────────────────────────────────
export interface IncomeItem {
  id: string;
  name: string;
  amount: number;        // 固定月收入（dailyRate 未设置时使用）
  payDay: number;        // 每月发薪日（1–31）
  isActive: boolean;
  dailyRate?: number;    // 日薪（设置后按 tagKind 天数动态计算总额）
  tagKind?: TagKind;     // 日薪对应的日历标签
  taxRuleText?: string;  // 扣税规则文本（解析后从税前收入扣除）
}

export interface FutureFireExpense {
  id: string;
  name: string;
  monthlyAmount: number;
  isActive: boolean;
}

export interface MajorFireWish {
  id: string;
  name: string;
  amount: number;
  isActive: boolean;
}

export interface WishExtraExpenseItem {
  id: string;
  name: string;
  amount: number;
}

export interface WishSpentItem {
  id: string;
  name: string;
  amount: number;
}

export interface ShoppingPriceRecord {
  id: string;
  price: number;
  date: string;
  note?: string;
}

export interface ShoppingItem {
  id: string;
  name: string;
  targetPrice?: number;
  status: 'pending' | 'bought';
  note?: string;
  priceHistory: ShoppingPriceRecord[];
  createdAt: string;
}

export interface WishMergeRecord {
  id: string;
  createdAt: string;
  sources: WishItem[];
  result: WishItem;
  undoneAt?: string;
}
export interface WishItem {
  linkedTripStartDates?: string[];
  billTags?: string[];
  outlookEventKeys?: string[];
  mergedWishIds?: string[];
  deadlineMode?: 'manual'; // Explicit dates survive automatic trip reconciliation.
  billTag?: string | null; // undefined: automatic matching; null: no bill tag.
  id: string;
  name: string;
  targetAmount: number;
  savedAmount: number;
  spentItems?: WishSpentItem[]; // 旧版手填数据保留；展示和规划时由匹配账单派生并覆盖。
  // 从匹配标签的账单实时派生，仅用于展示和规划，不写回配置。
  billSpending?: {
    tags: string[];
    amount: number;
    consumptionAmount: number;
    lifeAmount: number;
    unclassifiedAmount: number;
    unclassifiedCount: number;
    count: number;
    month?: string;
    ended: boolean;
    estimatedTargetAmount: number;
  };
  repaidAmount?: number; // 展示和规划时根据当前总欠款与已花重新推算，忽略历史存储值
  deadline?: string | null;
  linkedTripStartDate?: string | null;
  plannedTravelDays?: number;
  travelTicketAmount?: number;
  travelLodgingDailyAmount?: number;
  travelLifeCorrectionAmount?: number;
  travelExtraExpenseItems?: WishExtraExpenseItem[];
  travelExtraExpenseAmount?: number; // 旧版额外消费合计，仅用于兼容迁移
  travelLodgingAmount?: number; // 旧版酒店总价，仅用于兼容迁移
  isActive: boolean;
}

export interface WishInternSavingRecord {
  date: string;
  wishId: string;
  theme: string;
  amount: number;
  confirmed: boolean;
}

export interface WishDeadlineMilestone {
  id: string;
  name: string;
  date: string;
}

export interface DramDecisionConfig {
  symbol: string;
  shares: number;
  costPrice: number;
  targetWeight: number;   // DRAM 在美股仓位内的目标上限
  hardLimit: number;      // 超过后强制减回 targetWeight
  minBuyWeight: number;   // 低于该比例且趋势满足时可补仓
  drawdownClear: number;  // 从近端高点回撤达到该比例时清仓
}

export interface BonCvFireSnapshot {
  revision: number;
  updatedAt: string;
  syncedAt: string;
  etag?: string;
  birthDate: string;
  education: {
    level: 'none' | 'bachelor' | 'master' | 'doctor';
    status: 'completed' | 'in_progress';
    graduationDate: string | null;
  };
}

export interface SceneCity {
  name: string;
  latitude: number;
  longitude: number;
  timezone?: string;
}

export interface InternshipRules {
  workweek: 'statutory' | 'weekdays';
  salaryKind: 'daily' | 'monthly';
  salary: number | null;
  monthlyDivisor?: number;
  cycle: 'calendar' | 'cutoff' | 'beforePay';
  cutoffDay: number;
  cutoffOffset: number;
  payMonthOffset: 0 | 1;
  payKind: 'fixed' | 'monthEnd' | 'lastWorkingDay';
  payDay: number;
  payAdjustment: 'none' | 'previous' | 'next';
  /** residence and attendance are daily rates retained only for old snapshots. */
  housingKind: 'none' | 'monthly' | 'residence' | 'attendance';
  housingAmount: number;
  housingProration?: 'attendance' | 'calendar' | 'fixed';
  /** Legacy monthly settings used true for calendar days and false for a fixed sum. */
  housingProrated?: boolean;
  housingTaxable: boolean;
  taxRuleText?: string;
}
export interface InternshipProfile {
  id: string;
  name: string;
  revision: number;
  rules: InternshipRules;
  legacyIncomeId?: string;
  /** Display preference, independent of the versioned payroll rules. */
  showPayrollCutoffMarkers?: boolean;
}
export interface InternshipPeriod {
  id: string;
  profileId: string;
  profileName: string;
  revision: number;
  rules: InternshipRules;
  startDate: string;
  endDate: string;
  city: SceneCity | null;
  schoolCity: SceneCity | null;
  bonCvSource?: { entryId: string; company: string; startDate: string; endDate: string };
}
export interface DayOverride {
  city?: SceneCity;
  attendance?: 'work' | 'rest';
  attendanceLocked?: boolean;
}
export type DayOverrides = Record<string, DayOverride>;
export type LivingKind = 'school' | 'work' | 'rest' | 'home' | 'travel';
export interface CityLivingStat {
  city: SceneCity;
  kind: LivingKind;
  days: number;
  localAmount: number;
  dailyAverage: number;
}
export interface SceneCityStat {
  key: string;
  city: SceneCity;
  days: number;
  lifeVal: number;
  consumptionVal: number;
  localLifeBreakdown: LocalLifeBreakdownRow[];
}

export interface SchoolPeriod {
  id: string;
  startMonth: string; // YYYY-MM，包含首月
  endMonth: string; // YYYY-MM，包含末月
  city: SceneCity | null;
}

export interface RaiseSavingsSettings {
  enabled?: boolean; // 缺省开启，兼容已启用涨薪存半的旧数据
  includeVolatileIncome?: boolean; // 缺省计入波动收入的一半
  mode?: 'automatic' | 'manual';
  manualRaiseAmount?: number; // 手动填写的每月涨薪金额
}

export interface BudgetSwing {
  id: string;
  date: string;
  direction: 'income' | 'expense';
  amount: number;
  note: string;
}

export type FireCity = 'guangzhou' | 'hangzhou';

export interface FireCityInputs {
  fireExpectedAnnualWageIncome?: number; // 预期年工资性收入，用于人才政策情景，不代替“最低年薪”
  fireHousingFundRate?: number; // FIRE 个人公积金比例（5%–12%）
  fireExpenseTagKind?: FireExpenseScenario; // FIRE 后家/独居场景；独居沿用校样本并加房租，兼容旧场景
  fireRentTaxDeductionEnabled?: boolean; // 无房租金个税专项附加扣除
  fireSeveranceEnabled?: boolean; // FIRE 时一次性收到 N+1 的情景
  fireHousingFundRentWithdrawalEnabled?: boolean; // 计入租赁提取及离职封存半年后的余额提取
  futureFireExpenses: FutureFireExpense[];
}

// 历史顶层字段继续保存杭州方案，城市切换只修改选中项。
export interface AppConfig extends FireCityInputs {
  fireCity?: FireCity;
  fireGuangzhou?: FireCityInputs;
  fireHasGuangzhouHome?: boolean;
  fireGuangzhouLeaseRegistered?: boolean;
  fireGuangzhouExitEligible?: boolean; // 非本市户籍、离穗停缴，符合封存提取条件
  homeCity?: SceneCity | null; // 寄
  schoolCity?: SceneCity | null; // 上学城市
  schoolPeriods?: SchoolPeriod[];
  internshipLegacyCity?: SceneCity | null;
  internshipEnabledFrom?: string;
  internshipProfiles?: InternshipProfile[];
  internshipPeriods?: InternshipPeriod[];
  birthDate: string;          // "2002-12-29"
  retireAge: number;          // 55
  fireTargetYears?: number;   // FIRE 攒钱目标年数，默认到退休年龄
  safeWithdrawRate: number;   // 0.04
  investAnnualGrowthRate?: number; // FIRE 扣除通胀后的实际年化收益率，默认 0.04
  fireUseAverageAnnualRate?: boolean; // FIRE 默认随记录平均年化收益率更新；手填时关闭
  fireSavingsAllocationRate?: number; // FIRE“分配”模式中，覆盖“活”后收入的存入比例
  fireTalentDegree?: 'none' | 'bachelor' | 'master' | 'doctor';
  fireProfileSource?: 'boncv' | 'manual';
  fireGraduationDate?: string | null;
  bonCvFireSnapshot?: BonCvFireSnapshot;
  fireHasHangzhouHome?: boolean;
  fireHasHangzhouHukou?: boolean; // 默认非杭州户籍
  fireHangzhouHukouDate?: string; // 最近落户日期，用于新市民3年资格
  fireHousingFundBalance?: number; // 当前未提取余额，不含已计入理财的资金
  fireExpectedTalentClass?: 'none' | 'e';
  fireETalentRecognitionYear?: number; // 预计第几个就业年度起完成 E 类认定
  fireTalentSubsidyEnabled?: boolean; // 是否将预期符合的杭州应届生补贴折算进 FIRE
  lifeExpectancy: number;     // 85
  investAllocTargets: InvestAllocTargets;
  creditBillDate: number;     // 26
  creditPayDate: number;      // 13
  creditPrepDays: number;     // 5
  reconcileDates: number[];   // [1, 11, 21]
  incomeItems: IncomeItem[];
  budgetSwings?: BudgetSwing[];
  raiseSavings?: RaiseSavingsSettings;
  longBondRepayThreshold?: number; // 长债自动还债线，默认 10000 元
  recurringIncomeBaseline?: number; // 涨薪优先储蓄的周期收入基本线，默认 4060 元/月
  majorFireWishes?: MajorFireWish[];
  wishes?: WishItem[];
  wishMerges?: WishMergeRecord[];
  shoppingList?: ShoppingItem[];
  dismissedTripWishStarts?: Record<string, true>; // 主动删除或解除关联的出游不再自动补建心愿
  wishDebtTotal?: number; // 外部债务账户的当前总欠款；缺省时仅汇总心愿欠款
  wishInternSavingRecords?: WishInternSavingRecord[];
  wishDeadlineMilestones?: WishDeadlineMilestone[];
  defaultWishDeadlineMilestoneId?: string | null;
  majorExpenseThreshold: number; // 大额支出筛选门槛，默认 500
  investAutoSumStartMonth?: string; // 从该月起累计盈利由理财条目自动求和；此前保留手填值
  investmentTags?: Record<string, string>; // one tag per instrument across months and accounts
  investmentReturnGroups?: Partial<Record<InvestPositionGroupKey, { id: string; name: string; itemIds: string[] }[]>>;
  investmentProfitBaseline?: InvestmentProfitBaseline; // 从一次确认过的持仓与累计收益继续推算
  fundConfirmationRules?: Record<string, FundConfirmationRule>;
  fundConfirmationOverrides?: Record<string, FundConfirmationOverride | null>;
  alipayActualSnapshots?: Record<string, AlipayActualSnapshot>;
  dramDecision?: DramDecisionConfig;
}

// ── AccountSnapshot ────────────────────────────────────────────────
export type AutoAccountBalanceKey = 'credit' | 'livingBank' | 'incomeBank' | 'investCnyBank' | 'investUsdBank';

export interface AccountBalanceSyncCursor {
  editedAt: string;
  throughDate: string;
  transactionIdsOnDate: string[];
  syncedAt?: string;
}

export interface AccountSnapshot {
  date: string;
  reconcileType: 'first' | 'eleventh' | 'twentyFirst';
  accounts: {
    credit: number;        // 信用卡总待还
    creditMonthly: number; // 信用卡本月待还
    savingsCard: number;   // 储蓄卡（已预留还信用卡的钱，抵扣本期/下期待还）
    incomeBank: number;    // 收入账户
    livingBank: number;    // 生活账户
    campusCard: number;
    consumptionBank: number;
    wishJar: number;
    investCnyBank: number;       // 人民币理财账户
    usdLivingBank: number;       // 美元生活虚拟账户（美元原币）
    usdConsumptionBank: number;  // 美元消费虚拟账户（美元原币）
    usdWishJar: number;          // 美元心愿虚拟账户（美元原币）
    investUsdBank: number;       // 美元理财账户（美元原币）
  };
  accountBalanceUpdatedAt?: string; // 最近一次手动修改或账单导入后的账户余额更新时间
  accountBalanceSync?: Partial<Record<AutoAccountBalanceKey, AccountBalanceSyncCursor>>;
  investHoldings: InvestHoldings;
  reconcileInvestHoldings?: InvestHoldings; // 对账独立总金额
  reconcileInvestHoldingsVersion?: 2 | 3; // 2 只存 now；缺省为更早的 now + past；3 为总金额
  usStockHoldings?: UsStockHoldingItem[]; // 美股内部明细，合计对应 investHoldings.us
  raiseSavingsByMonth?: Record<string, number>; // 各月通过涨薪优先储蓄步骤实际存入的累计金额
  transfersDone: {
    raiseSavings?: number;
    campusCard: number;
    repayment: number;
    living: number;
    longBondTopUp?: number;
    consumption: number;
    wishJar: number;
    invest: number;
  };
}

// ── MonthlyRecord ─────────────────────────────────────────────────
export interface MajorExpense {
  type: '生活' | '消费';
  name: string;
  sourceName?: string; // 原账单标签或历史名称，保留手动改名与自动聚合的对应关系
  amount: number;
}

export interface MonthlyRecord {
  yearMonth: string;           // "2026-03"
  income: number;
  totalExpense: number;
  totalAssets?: number;        // 月末总资产（手动录入）
  savingsNote?: string;        // 存下卡片的月度备注
  accumulatedProfit: number;   // 截止本月的累计盈利
  manualAccumulatedProfit?: number; // 手填累计盈利备份，自动求和月份也不覆盖
  investTotal: number;          // 本月理财总额
  investBreakdown?: Partial<InvestHoldings>;       // 各品类持仓（月末）
  investBreakdownProfit?: Partial<InvestHoldings>; // 各品类 now 收益（当前持仓，月末）
  investProfitComponents?: Partial<Record<'us' | 'usBond', { cny: number; rate: number; usd: number }>>;
  investBreakdownPastProfit?: Partial<InvestHoldings>; // 各品类 past 收益（人民币，逐月继承）
  investPastProfitComponents?: Partial<Record<'us' | 'usBond', { cny: number; rate: number; usd: number }>>; // past 美元拆分
  investPositionItems?: InvestPositionItems; // now / past 股票与基金明细
  investmentTransactions?: InvestmentTransactionRecord[]; // 完整理财买卖台账，用于收益回推
  importedInvestmentTransactionIds?: string[];
  lastInvestmentMailUid?: number;
  investmentEditedAt?: string; // 最近一次手动确认持仓/收益的时间，增量导入只接续此后交易
  investmentRolledOverFrom?: string; // 仍与该月 ending 联动；本月手动修改理财后清除
  investmentInheritanceRevision?: number; // 继承状态刷新版本，用于让月度编辑器同步外部变更
  investmentCategoryRepairVersion?: number; // 已执行的理财品类修复版本，避免后续重复按名称迁移
  isBaseline?: boolean;         // 旧版兼容字段，现已停用
  volatileLife: number;
  periodicLife: number;
  consumption: number;
  school: number;
  majorExpenses?: MajorExpense[];
  majorExpensesNote?: string;
  // 从日历聚合
  homeDays: number;
  travelDays: number;
  schoolDays?: number;
  internDays?: number;
}

// ── DailyTag ──────────────────────────────────────────────────────
export interface DailyTag {
  date: string;   // "2026-04-11"
  tag: TagKind;
}

// ── CurrentStats (历史均值) ───────────────────────────────────────
export interface CurrentStats {
  cityLivingStats?: Record<string, CityLivingStat>;
  sceneCityStats?: Partial<Record<TagKind, SceneCityStat[]>>;
  periodicLifeAvg: number;
  volatileLifeAvg: number;
  consumptionAvg: number;
  totalExpenseAvg: number;
  monthlyIncomeAvg: number;
  schoolDailyAvg: number;
  stateDailyAvg: { school: number; intern: number; home: number; travel: number };             // 生活支出日均（含共享均摊 base）
  stateConsumptionDailyAvg: { school: number; intern: number; home: number; travel: number }; // 消费支出日均
  stateDailyConfidence: { school: number; intern: number; home: number; travel: number };      // 各状态历史总天数
  localLifeBreakdown: Record<TagKind, LocalLifeBreakdownRow[]>; // 本地生活按场景分类拆解（仅确切归属部分）
  sharedLifeDailyBase: number;  // 共享生活均摊基础日均（不分场景，已计入 stateDailyAvg）
  sharedLifeBreakdown: SharedLifeBreakdownRow[]; // 按分类拆解，sum 约等于 sharedLifeDailyBase
  savingsRate: number;
  totalLife: number;
}

export interface LocalLifeBreakdownRow {
  category: string;
  amountTotal: number;   // 历史累计金额
  dailyBase: number;     // 按该场景历史总天数折算的日均贡献
  subcategories: LocalLifeSubcategoryBreakdownRow[];
}

export interface LocalLifeSubcategoryBreakdownRow {
  subcategory: string;
  amountTotal: number;   // 历史累计金额
  dailyBase: number;     // 按该场景历史总天数折算的日均贡献
}

export interface SharedLifeBreakdownRow {
  category: string;
  amountTotal: number;   // 历史累计金额（权重前）
  dailyBase: number;     // 加权后日均贡献
  subcategories: SharedLifeSubcategoryBreakdownRow[];
  items: SharedLifeBreakdownItem[]; // 共享均摊的原始账单，可继续追溯
}

export interface SharedLifeSubcategoryBreakdownRow {
  subcategory: string;
  amountTotal: number;   // 历史累计金额（权重前）
  dailyBase: number;     // 加权后日均贡献
}

export interface SharedLifeBreakdownItem {
  id: string;
  date: string;
  category: string;
  subcategory: string;
  amount: number;
  tags: string;
  note: string;
}

// ── LatestSnapshot (首页用) ───────────────────────────────────────
export interface LatestSnapshot {
  credit: number;
  campusCard: number;
  livingBank: number;
  consumptionBank: number;
  investTotal: number;
  investHoldings: InvestHoldings;
}

// ── BudgetResult (对账计算结果) ───────────────────────────────────
export interface BudgetTier {
  income: number;
  expense: number;
}

export interface BudgetResult {
  daysLeftInMonth: number;
  stateDaysLeft: Record<TagKind, number>;
  stateDaysNextMonth: Record<TagKind, number>;
  weekly: BudgetTier;
  monthly: BudgetTier;
  beyond: BudgetTier;
  recommended: {
    campusCard: number;          // 校园卡需补充
    living: number;              // 生活账户需补充
    consumption: number;         // 消费账户分配
    wishJar: number;             // 心愿罐分配
    invest: number;              // 理财投入（收入剩余）
    needsRedemption: number;     // 需赎回理财（收入不足时 > 0）
    incomeAfterEssentials: number; // 补齐必要账户后收入剩余
  };
  // 各必要账户本月预计需求（用于显示对比）
  needs: {
    campusCard: number;
    living: number;
  };
}

// ── RebalanceResult ───────────────────────────────────────────────
export type RebalanceResult = Record<InvestKey, number>;

// ── Possessions ───────────────────────────────────────────────────
export type PossessionKind = 'consumable' | 'durable';
export type PossessionStatus = 'active' | 'retired';

export interface PossessionTxn {
  id: string;
  date: string;
  amount: number;
  quantity?: number;
  kind: 'purchase' | 'resale';
  done?: boolean;
  doneAt?: string;
  billItemId?: string;
  scope?: ExpenseScope;
  scene?: TagKind;
  note?: string;
}

export interface PossessionItem {
  id: string;
  name: string;
  kind: PossessionKind;
  category?: string;
  /** 物品页明确选择的用途分类；账单导入分类仍保存在 category。 */
  categoryOverride?: string;
  icon?: string;
  status: PossessionStatus;
  txns: PossessionTxn[];
  unit?: string;
  retiredAt?: string;
  createdAt: string;
}

export interface PossessionCategoryBucket {
  categories: string[];
  tagToCategory: Record<string, string>;
}

export interface PossessionCategoryConfig {
  consumable: PossessionCategoryBucket;
  durable: PossessionCategoryBucket;
}
