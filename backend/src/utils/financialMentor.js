// Returns the ISO week-year/week key (e.g. 2020-W53), handling year boundaries.
export function getIsoWeekKey(date = new Date()) {
  const source = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(source.getTime())) throw new TypeError("Invalid date for ISO week key");
  const utcDate = new Date(Date.UTC(source.getUTCFullYear(), source.getUTCMonth(), source.getUTCDate()));
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - (utcDate.getUTCDay() || 7));
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((utcDate - yearStart) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const getPenaltyForOverdueDays = (overdueDays) => {
  if (!Number.isFinite(overdueDays) || overdueDays <= 0) return 0;
  if (overdueDays <= 3) return overdueDays === 1 ? 1 : 2;
  if (overdueDays <= 7) return 3;
  if (overdueDays <= 15) return 7;
  if (overdueDays <= 30) return 12;
  if (overdueDays <= 60) return 20;
  return 30;
};

// During the grace period, penalties are lighter (1, 2, 2 points). After Day 3,
// the regular overdue tiers apply. Multiple schedules combine with diminishing
// impact, and the aggregate deduction is capped at 30 points.
export function calculateOverduePenaltyPoints(overdueCommitments = []) {
  const individualPenalties = (Array.isArray(overdueCommitments) ? overdueCommitments : [])
    .map((commitment) => getPenaltyForOverdueDays(commitment?.overdueDays))
    .filter((points) => points > 0)
    .sort((a, b) => b - a);
  const diminishingMultipliers = [1, 0.5, 0.25];
  const combined = individualPenalties.reduce((sum, points, index) => {
    const multiplier = diminishingMultipliers[index] ?? 0.125;
    return sum + points * multiplier;
  }, 0);
  return Math.min(30, Math.round(combined));
}

// Upfront recognition is a small additive bonus: +1 per qualifying expense, capped at 5.
export function calculateUpfrontContributionBonus(expenses = [], userId = null) {
  if (!Array.isArray(expenses)) return 0;
  const userKey = userId == null ? null : String(userId);
  const qualifyingCount = expenses.filter((expense) => {
    const payerId = expense?.paidBy?._id?.toString?.() || expense?.paidBy?.toString?.();
    const isPayer = expense?.isPaidByUser === true || (userKey !== null && payerId === userKey);
    if (!isPayer || !Array.isArray(expense?.splits)) return false;
    const otherSplits = expense.splits.filter((split) => {
      const splitUserId = split?.user?._id?.toString?.() || split?.user?.toString?.();
      return splitUserId && (payerId ? splitUserId !== payerId : split.paid !== true) && Number(split.amount) > 0;
    });
    return otherSplits.length > 0 && otherSplits.every((split) => split.acknowledged === true);
  }).length;
  return Math.min(5, qualifyingCount);
}

export const TRUST_SCORE_MIN_REPAYMENTS = 3;
const DAY_MS = 86400000;

function toDateOnly(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + "T00:00:00.000Z");
    return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : value;
  }
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

export function getCalendarDayDifference(dueDate, paidAt, timeZone = "UTC") {
  const dueOnly = toDateOnly(dueDate);
  const paid = paidAt instanceof Date ? paidAt : new Date(paidAt);
  if (!dueOnly || Number.isNaN(paid.getTime())) return null;
  let paidOnly;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: typeof timeZone === "string" && timeZone.trim() ? timeZone : "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(paid);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    paidOnly = values.year + "-" + values.month + "-" + values.day;
  } catch {
    paidOnly = paid.toISOString().slice(0, 10);
  }
  return Math.round((Date.parse(paidOnly + "T00:00:00.000Z") - Date.parse(dueOnly + "T00:00:00.000Z")) / DAY_MS);
}

export function getRepaymentTimingPoints(daysLate) {
  if (!Number.isInteger(daysLate)) return null;
  if (daysLate <= -15) return 10;
  if (daysLate <= -8) return 8;
  if (daysLate <= -1) return 6;
  if (daysLate === 0) return 4;
  if (daysLate <= 7) return 2;
  if (daysLate <= 14) return 0;
  if (daysLate <= 30) return -4;
  return -8;
}

function qualifiesForFullUpfrontBonus(expense, userId) {
  if (!expense || !Array.isArray(expense.splits)) return false;
  const payerId = expense.paidBy && (expense.paidBy._id || expense.paidBy).toString();
  if (!payerId || payerId !== String(userId)) return false;
  const otherShares = expense.splits.filter((split) => {
    const splitId = split.user && (split.user._id || split.user).toString();
    return splitId && splitId !== payerId && Number(split.amount) > 0;
  });
  return otherShares.length > 0 && otherShares.every((split) => split.acknowledged === true);
}

/**
 * Canonical outcome calculation. Each confirmed repayment contributes once,
 * irrespective of monetary amount. Pending and disputed requests are neutral.
 */
export function computeRepaymentTrustScore(repayments = [], options = {}) {
  const userId = options.userId == null ? null : String(options.userId);
  const upfrontExpenses = Array.isArray(options.upfrontExpenses) ? options.upfrontExpenses : [];
  const expensesById = new Map(upfrontExpenses.map((expense) => [String(expense._id), expense]));
  const seen = new Set();
  const outcomes = [];

  for (const repayment of Array.isArray(repayments) ? repayments : []) {
    if (!repayment || repayment.status !== "confirmed") continue;
    const id = repayment._id && repayment._id.toString
      ? repayment._id.toString()
      : repayment.id && repayment.id.toString ? repayment.id.toString() : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const dueDate = repayment.agreedDueDate || repayment.dueDate;
    const paidAt = repayment.confirmedAt || repayment.completedAt || repayment.updatedAt;
    const daysLate = getCalendarDayDifference(dueDate, paidAt, repayment.timeZone || "UTC");
    const basePoints = getRepaymentTimingPoints(daysLate);
    if (basePoints === null) continue;

    const upfrontExpenseId = repayment.upfrontExpenseId == null ? null : String(repayment.upfrontExpenseId);
    const upfrontExpense = upfrontExpenseId ? expensesById.get(upfrontExpenseId) : null;
    const upfrontBonusApplied = basePoints > 0
      && repayment.isFullUpfrontPayment === true
      && userId !== null
      && qualifiesForFullUpfrontBonus(upfrontExpense, userId);
    outcomes.push({
      repaymentId: id,
      daysLate,
      basePoints,
      points: upfrontBonusApplied ? basePoints * 1.1 : basePoints,
      upfrontBonusApplied,
      dueDate: toDateOnly(dueDate),
      paidAt: new Date(paidAt).toISOString(),
    });
  }

  const eligibleRepayments = outcomes.length;
  if (eligibleRepayments < TRUST_SCORE_MIN_REPAYMENTS) {
    return {
      status: "new",
      score: null,
      scoreBand: "New",
      scoreBandSummary: "Not enough repayment history to calculate a fair Trust Score.",
      explanation: "New – Not enough repayment history",
      minimumRepayments: TRUST_SCORE_MIN_REPAYMENTS,
      eligibleRepayments,
      averageTimingPoints: null,
      outcomes,
      upfrontBonusCount: outcomes.filter((outcome) => outcome.upfrontBonusApplied).length,
      signalBreakdown: [],
      deductions: [],
      bonuses: [],
    };
  }

  const averageTimingPoints = outcomes.reduce((sum, outcome) => sum + outcome.points, 0) / eligibleRepayments;
  // Linear normalisation: -8 timing points => 0, +10 => 100; zero => 44.4.
  const score = Math.round(Math.max(0, Math.min(100, ((averageTimingPoints + 8) / 18) * 100)) * 10) / 10;

  let scoreBand = "At Risk";
  let scoreBandSummary = "Recent repayments indicate that agreed deadlines are often missed.";
  if (score >= 85) {
    scoreBand = "Excellent";
    scoreBandSummary = "A strong record of repaying shared commitments early or on time.";
  } else if (score >= 70) {
    scoreBand = "Good";
    scoreBandSummary = "A dependable record of meeting repayment deadlines.";
  } else if (score >= 55) {
    scoreBand = "Needs Attention";
    scoreBandSummary = "Repayment timing is mixed; paying by agreed dates will improve reliability.";
  }

  const upfrontBonusPoints = outcomes.reduce((sum, outcome) => sum + outcome.points - outcome.basePoints, 0);
  const negativePoints = outcomes.reduce((sum, outcome) => sum + Math.max(0, -outcome.basePoints), 0);
  const signalBreakdown = [{
    key: "repaymentPunctuality",
    label: "Repayment punctuality",
    value: Math.round(Math.max(0, Math.min(100, ((averageTimingPoints + 8) / 18) * 100)) * 10) / 10,
    description: "Average timing contribution: " + averageTimingPoints.toFixed(2) + " points across " + eligibleRepayments + " confirmed repayments. Each repayment counts equally, regardless of amount.",
    penaltyApplied: negativePoints,
    bonusApplied: 0,
  }];
  if (upfrontBonusPoints > 0) {
    signalBreakdown.push({
      key: "fullUpfrontBonus",
      label: "Full upfront payment bonus",
      value: 100,
      description: "A 10% multiplier was applied only to positive timing points for a fully acknowledged upfront group expense.",
      penaltyApplied: 0,
      bonusApplied: Math.round(upfrontBonusPoints * 100) / 100,
    });
  }

  return {
    status: "ready",
    score,
    scoreBand,
    scoreBandSummary,
    explanation: "Based on " + eligibleRepayments + " confirmed repayments and their timing against agreed due dates.",
    minimumRepayments: TRUST_SCORE_MIN_REPAYMENTS,
    eligibleRepayments,
    averageTimingPoints: Math.round(averageTimingPoints * 100) / 100,
    outcomes,
    upfrontBonusCount: outcomes.filter((outcome) => outcome.upfrontBonusApplied).length,
    signalBreakdown,
    deductions: signalBreakdown.filter((signal) => signal.penaltyApplied > 0).map((signal) => ({
      key: signal.key, label: signal.label, points: signal.penaltyApplied, description: signal.description,
    })),
    bonuses: signalBreakdown.filter((signal) => signal.bonusApplied > 0).map((signal) => ({
      key: signal.key, label: signal.label, points: signal.bonusApplied, description: signal.description,
    })),
  };
}

// Compatibility exports used by mentor reporting; no legacy dimensions affect Trust Score.
export function calculateOverduePenaltyPoints() { return 0; }
export function calculateUpfrontContributionBonus() { return 0; }

export function computeMentorReport(settlements = []) {
  const report = computeRepaymentTrustScore(settlements);
  return {
    ...report,
    score: report.score == null ? 0 : report.score,
    signals: { confirmedSettlements: report.eligibleRepayments, overdueRepaymentCount: 0, overduePenaltyPoints: 0, rejectionsCount: 0 },
    primaryFocus: "Repay commitments by their agreed due dates.",
  };
}

export function computeWhatIfProjection(settlements, personalExpenses, rejections, weakestDimension, currentScore, overdueCommitments = []) {
  try {
    if (weakestDimension === "repaymentReliability") {
      // Hypothetical: user settles within 3 days (72 hours) on every debt instead of their real average.
      const TARGET_HOURS = 72; // 3 days
      const modifiedSettlements = settlements.map(s => ({
        ...s,
        // Shift createdAt forward so the gap from the prior expense becomes exactly TARGET_HOURS.
        // We do this by computing a synthetic updatedAt, keeping status as "confirmed" so
        // follow-through = 100 in the hypothetical.
        _whatIfCreatedAt: s.createdAt,
        status: "confirmed",
      }));

      // To simulate faster initiative without touching the real expense dates, we inject
      // fake settlements whose createdAt is TARGET_HOURS after the most-recent expense they'd match.
      // Simpler approach: replace each settlement's createdAt to be TARGET_HOURS after the
      // earliest expense in the same calendar month.
      const sortedExpenseDates = personalExpenses
        .map(e => new Date(e.createdAt))
        .sort((a, b) => a - b);

      const hypotheticalSettlements = modifiedSettlements.map((s, i) => {
        const refExpense = sortedExpenseDates[Math.min(i, sortedExpenseDates.length - 1)];
        const hypotheticalCreatedAt = refExpense
          ? new Date(refExpense.getTime() + TARGET_HOURS * 60 * 60 * 1000)
          : s.createdAt;
        return { ...s, createdAt: hypotheticalCreatedAt, status: "confirmed" };
      });

      const projected = computeMentorReport(hypotheticalSettlements, personalExpenses, rejections, overdueCommitments);
      const projectedScore = Math.max(currentScore, projected.score);
      return {
        dimension: "repaymentReliability",
        targetDays: 3,
        projectedScore,
        delta: projectedScore - currentScore,
      };
    }

    if (weakestDimension === "contribution") {
      // Hypothetical: user fronts +15% more expenses upfront (capped at 100%).
      const totalExpenses = personalExpenses.length;
      const currentPaidCount = personalExpenses.filter(e => e.isPaidByUser).length;
      const currentRatio = totalExpenses > 0 ? currentPaidCount / totalExpenses : 0;
      const hypotheticalRatio = Math.min(1.0, currentRatio + 0.15);
      const hypotheticalPaidCount = Math.round(hypotheticalRatio * totalExpenses);

      // Flip the isPaidByUser flag on the unpaid expenses (earliest-first) to reach the target count
      let flipped = 0;
      const modifiedExpenses = personalExpenses.map(e => {
        if (!e.isPaidByUser && flipped < hypotheticalPaidCount - currentPaidCount) {
          flipped++;
          return { ...e, isPaidByUser: true };
        }
        return e;
      });

      const projected = computeMentorReport(settlements, modifiedExpenses, rejections, overdueCommitments);
      const projectedScore = Math.max(currentScore, projected.score);
      return {
        dimension: "contribution",
        targetRatioIncrease: 15,
        projectedScore,
        delta: projectedScore - currentScore,
      };
    }

    // "consistency" — skip (too hard to simulate meaningfully)
    return null;
  } catch {
    return null;
  }
}
