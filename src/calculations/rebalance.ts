import type { InvestHoldings, InvestAllocTargets, RebalanceResult, InvestKey } from '../models/types';

export function calcAllocationRatios(
  holdings: InvestHoldings,
  targets: InvestAllocTargets,
  longBondFloor: number,
): Record<InvestKey, number> {
  const keys = Object.keys(holdings) as InvestKey[];
  const total = keys.reduce((sum, key) => sum + Math.max(holdings[key], 0), 0);
  const otherTotal = keys.reduce((sum, key) => sum + (key === 'longBond' ? 0 : Math.max(holdings[key], 0)), 0);
  const longBondAtTarget = holdings.longBond >= longBondFloor;
  const longBondRatio = Math.min(1, Math.max(0, targets.longBond));
  const ratios = { ...holdings };
  for (const key of keys) {
    ratios[key] = longBondAtTarget
      ? key === 'longBond'
        ? longBondRatio
        : otherTotal > 0 ? Math.max(holdings[key], 0) / otherTotal * (1 - longBondRatio) : 0
      : total > 0 ? Math.max(holdings[key], 0) / total : 0;
  }
  return ratios;
}

// 按加仓前的配置净额定档。档位随用户设置的长债目标等比例调整。
export function longBondTopUpPlan(balance: number, target: number) {
  const targetCents = Math.max(0, Math.round(target * 100));
  const boundary = (quarter: number) => Math.ceil(targetCents * quarter / 4) / 100;
  const tiers = [100, 70, 50, 30, 0].map((percent, index) => ({
    percent, start: boundary(index), end: percent === 0 ? Infinity : boundary(index + 1),
  })).filter(tier => tier.start < tier.end);
  const percent = tiers.find(tier => balance < tier.end)?.percent ?? 0;
  return { tiers, percent };
}

export function calcTopUpRebalance(
  holdings: InvestHoldings,
  targets: InvestAllocTargets,
  newFunds: number,
  longBondFloor: number,
): RebalanceResult {
  const fundsCents = Math.max(Math.round(newFunds * 100), 0);
  const gapCents = Math.max(Math.round((longBondFloor - holdings.longBond) * 100), 0);
  const { percent } = longBondTopUpPlan(holdings.longBond, longBondFloor);
  const topUpCents = Math.min(gapCents, Math.round(fundsCents * percent / 100));
  const keys = Object.keys(holdings) as InvestKey[];
  const remainingWeight = keys.reduce((sum, key) => sum + (key === 'longBond' ? 0 : targets[key]), 0);
  // 长债本次只分配一次，其余资金按其他品类原相对权重和欠配额分配。
  const allocationTargets = { ...targets };
  for (const key of keys) {
    allocationTargets[key] = key !== 'longBond' && remainingWeight > 0 ? targets[key] / remainingWeight : 0;
  }
  const result = calcRebalance(
    { ...holdings, longBond: 0 }, allocationTargets, (fundsCents - topUpCents) / 100, false,
  );
  // 按累计金额取整到分，避免各品类分别四舍五入后超出本次投入。
  let cumulative = 0, assignedCents = 0;
  for (const key of keys) {
    cumulative += result[key];
    const cents = Math.round(cumulative * 100);
    result[key] = (cents - assignedCents) / 100;
    assignedCents = cents;
  }
  return { ...result, longBond: topUpCents / 100 };
}

export function calcRebalance(
  holdings: InvestHoldings,
  targets: InvestAllocTargets,
  newFunds: number,
  allowSell = false,
): RebalanceResult {
  const keys = Object.keys(holdings) as InvestKey[];
  const currentTotal = keys.reduce((s, k) => s + holdings[k], 0);
  const totalAfter = currentTotal + newFunds;

  const diffs: Record<InvestKey, number> = {} as Record<InvestKey, number>;
  for (const k of keys) {
    diffs[k] = totalAfter * targets[k] - holdings[k];
  }

  const result: RebalanceResult = {} as RebalanceResult;

  if (allowSell) {
    for (const k of keys) {
      result[k] = diffs[k];
    }
    return result;
  }

  if (newFunds > 0) {
    // 加仓：只给欠配品类分配，按欠配额比例
    const totalUnder = keys.reduce((s, k) => s + (diffs[k] > 0 ? diffs[k] : 0), 0);
    for (const k of keys) {
      result[k] = totalUnder > 0 && diffs[k] > 0
        ? newFunds * (diffs[k] / totalUnder)
        : 0;
    }
  } else if (newFunds < 0) {
    // 赎回：只从超配品类减仓，按超配额绝对值比例
    const totalOverAbs = keys.reduce((s, k) => s + (diffs[k] < 0 ? -diffs[k] : 0), 0);
    if (totalOverAbs > 0) {
      for (const k of keys) {
        result[k] = diffs[k] < 0
          ? newFunds * ((-diffs[k]) / totalOverAbs)
          : 0;
      }
    } else {
      // 持仓已贴近目标、无超配品类：按目标比例等比赎回
      for (const k of keys) {
        result[k] = newFunds * targets[k];
      }
    }
  } else {
    for (const k of keys) {
      result[k] = 0;
    }
  }

  return result;
}

export function calcDeviation(
  holdings: InvestHoldings,
  targets: InvestAllocTargets,
): Record<InvestKey, number> {
  const keys = Object.keys(holdings) as InvestKey[];
  const total = keys.reduce((s, k) => s + holdings[k], 0);
  const result: Record<InvestKey, number> = {} as Record<InvestKey, number>;
  for (const k of keys) {
    result[k] = total > 0 ? holdings[k] / total - targets[k] : 0;
  }
  return result;
}
