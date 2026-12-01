// Returns the ISO week-year/week key (e.g. 2020-W53), handling year boundaries.
export function getIsoWeekKey(date = new Date()) {
  const source = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(source.getTime())) throw new TypeError("Invalid date for ISO week key");
  const utcDate = new Date(Date.UTC(source.getUTCFullYear(), source.getUTCMonth(), source.getUTCDate()));
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - (utcDate.getUTCDay() || 7));
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((utcDate - yearStart) / 86400000 + 1) / 7);
  return isoYear + "-W" + String(week).padStart(2, "0");
}

export const TRUST_SCORE_MIN_REPAYMENTS = 3;
// A paise-only transaction is too small to constitute meaningful repayment history.
export const TRUST_SCORE_MIN_REPAYMENT_AMOUNT = 1;
const DAY_MS = 86400000;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function toDateOnly(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value + "T00:00:00.000Z");
    return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : value;
  }
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function getDateInTimeZone(date, timeZone = "UTC") {
  const source = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(source.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: typeof timeZone === "string" && timeZone.trim() ? timeZone : "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(source);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return values.year + "-" + values.month + "-" + values.day;
  } catch {
    return source.toISOString().slice(0, 10);
  }
}

/** Compare local calendar dates, avoiding elapsed-hour/DST boundary errors. */
export function getCalendarDayDifference(dueDate, paidAt, timeZone = "UTC") {
  const dueOnly = toDateOnly(dueDate);
  const paidOnly = getDateInTimeZone(paidAt, timeZone);
  if (!dueOnly || !paidOnly) return null;
  return Math.round(
    (Date.parse(paidOnly + "T00:00:00.000Z") - Date.parse(dueOnly + "T00:00:00.000Z")) / DAY_MS,
  );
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

function getStableId(record) {
  if (record?._id?.toString) return record._id.toString();
  if (record?.id?.toString) return record.id.toString();
  return null;
}

/**
 * Canonical Trust Score calculation:
 * - completed repayments are counted once and contribute equally, irrespective of amount;
 * - accepted overdue schedules contribute only a non-positive timing outcome;
 * - pending/disputed/cancelled/expired payments never enter scoring;
 * - at least three confirmed repayments are required before a numeric score is shown.
 *
 * The average timing points are linearly normalised from -8 => 0 and +10 => 100.
 * A full upfront expense can apply one 1.10 multiplier to one positive repayment;
 * each expense and repayment can be used at most once.
 */
export function computeRepaymentTrustScore(repayments = [], options = {}) {
  const userId = options.userId == null ? null : String(options.userId);
  const upfrontExpenses = Array.isArray(options.upfrontExpenses) ? options.upfrontExpenses : [];
  const uniqueExpenses = new Map();
  for (const expense of upfrontExpenses) {
    const id = getStableId(expense);
    if (id && !uniqueExpenses.has(id) && qualifiesForFullUpfrontBonus(expense, userId)) {
      uniqueExpenses.set(id, expense);
    }
  }

  const seen = new Set();
  const completedOutcomes = [];
  const overdueOutcomes = [];

  for (const repayment of Array.isArray(repayments) ? repayments : []) {
    const id = getStableId(repayment);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    if (repayment.kind === "unpaid_overdue" || repayment.status === "unpaid_overdue") {
      const daysLate = Number(repayment.daysLate);
      const basePoints = getRepaymentTimingPoints(daysLate);
      if (!Number.isInteger(daysLate) || basePoints === null) continue;
      overdueOutcomes.push({
        repaymentId: id,
        kind: "unpaid_overdue",
        daysLate,
        basePoints: Math.min(0, basePoints),
        points: Math.min(0, basePoints),
        upfrontBonusApplied: false,
        dueDate: toDateOnly(repayment.dueDate),
        paidAt: null,
      });
      continue;
    }

    if (repayment.status !== "confirmed") continue;
    const amount = Number(repayment.amount);
    // Ignore zero / paise-only records: they cannot be used to manufacture history.
    if (!Number.isFinite(amount) || amount < TRUST_SCORE_MIN_REPAYMENT_AMOUNT) continue;

    const dueDate = repayment.agreedDueDate || repayment.dueDate;
    // Settlement.createdAt is deliberately not used: it is the payer's request
    // timestamp, not proof of when a repayment was completed.
    const paidAt = repayment.paidAt || repayment.confirmedAt || repayment.completedAt || repayment.updatedAt;
    const daysLate = getCalendarDayDifference(dueDate, paidAt, repayment.timeZone || "UTC");
    const basePoints = getRepaymentTimingPoints(daysLate);
    if (basePoints === null) continue;
    completedOutcomes.push({
      repaymentId: id,
      kind: "confirmed",
      daysLate,
      basePoints,
      points: basePoints,
      upfrontBonusApplied: false,
      dueDate: toDateOnly(dueDate),
      paidAt: new Date(paidAt).toISOString(),
      sourceExpenseIds: Array.isArray(repayment.sourceExpenseIds) ? repayment.sourceExpenseIds : [],
    });
  }

  // Apply at most one 10% bonus per positive repayment, and only when
  // that repayment references the qualifying full-upfront expense in its ledger.
  const unusedExpenseIds = new Set(uniqueExpenses.keys());
  const bonusRepaymentIds = new Set();
  const upfrontBonusExpenseIds = [];
  if (completedOutcomes.length >= TRUST_SCORE_MIN_REPAYMENTS) {
    const positiveRepayments = [...completedOutcomes]
      .filter((outcome) => outcome.basePoints > 0)
      .sort((a, b) => a.paidAt.localeCompare(b.paidAt) || a.repaymentId.localeCompare(b.repaymentId));
    for (const outcome of positiveRepayments) {
      const linkedIds = Array.isArray(outcome.sourceExpenseIds)
        ? outcome.sourceExpenseIds.map((id) => id?.toString?.() || String(id))
        : [];
      const expenseId = linkedIds.find((id) => unusedExpenseIds.has(id));
      if (!expenseId) continue;
      unusedExpenseIds.delete(expenseId);
      outcome.points = outcome.basePoints * 1.10;
      outcome.upfrontBonusApplied = true;
      outcome.upfrontExpenseId = expenseId;
      bonusRepaymentIds.add(outcome.repaymentId);
      upfrontBonusExpenseIds.push(expenseId);
    }
  }

  const eligibleRepayments = completedOutcomes.length;
  const outcomes = [...completedOutcomes, ...overdueOutcomes];
  const overdueRepaymentCount = overdueOutcomes.length;
  const overduePenaltyPoints = overdueOutcomes.reduce((sum, outcome) => sum + Math.abs(outcome.points), 0);

  if (eligibleRepayments < TRUST_SCORE_MIN_REPAYMENTS) {
    return {
      status: "new",
      score: null,
      scoreBand: "New",
      scoreBandSummary: "Not enough repayment history to calculate a fair Trust Score.",
      explanation: "New – Not enough repayment history",
      minimumRepayments: TRUST_SCORE_MIN_REPAYMENTS,
      minimumRepaymentAmount: TRUST_SCORE_MIN_REPAYMENT_AMOUNT,
      eligibleRepayments,
      scoredCommitments: outcomes.length,
      averageTimingPoints: null,
      outcomes,
      upfrontBonusCount: 0,
      overdueRepaymentCount,
      overduePenaltyPoints,
      signalBreakdown: [],
      deductions: [],
      bonuses: [],
      signals: { eligibleRepayments, overdueRepaymentCount, overduePenaltyPoints },
    };
  }

  const averageTimingPoints = outcomes.length > 0
    ? outcomes.reduce((sum, outcome) => sum + outcome.points, 0) / outcomes.length
    : 0;
  const normalized = ((averageTimingPoints + 8) / 18) * 100;
  const score = Math.round(clamp(normalized, 0, 100) * 10) / 10;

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

  const timingPenaltyPoints = outcomes.reduce((sum, outcome) => sum + Math.max(0, -outcome.basePoints), 0);
  const upfrontBonusPoints = completedOutcomes.reduce((sum, outcome) => sum + (outcome.points - outcome.basePoints), 0);
  const signalBreakdown = [{
    key: "repaymentPunctuality",
    label: "Repayment punctuality",
    value: Math.round(clamp(((averageTimingPoints + 8) / 18) * 100, 0, 100) * 10) / 10,
    description: "Average timing contribution: " + averageTimingPoints.toFixed(2) + " points across " + outcomes.length + " scored commitments. Confirmed repayments count equally, regardless of amount.",
    penaltyApplied: timingPenaltyPoints,
    bonusApplied: 0,
  }];
  if (upfrontBonusPoints > 0) {
    signalBreakdown.push({
      key: "fullUpfrontBonus",
      label: "Full upfront payment bonus",
      value: 100,
      description: "One 10% multiplier was applied to positive timing points for each qualifying full upfront group expense.",
      penaltyApplied: 0,
      bonusApplied: Math.round(upfrontBonusPoints * 100) / 100,
    });
  }

  const deductions = signalBreakdown.filter((signal) => signal.penaltyApplied > 0).map((signal) => ({
    key: signal.key,
    label: signal.label,
    points: signal.penaltyApplied,
    description: signal.description,
  }));
  const bonuses = signalBreakdown.filter((signal) => signal.bonusApplied > 0).map((signal) => ({
    key: signal.key,
    label: signal.label,
    points: signal.bonusApplied,
    description: signal.description,
  }));

  return {
    status: "ready",
    score,
    scoreBand,
    scoreBandSummary,
    explanation: "Based on " + eligibleRepayments + " confirmed repayments and " + overdueRepaymentCount + " overdue unpaid commitments.",
    minimumRepayments: TRUST_SCORE_MIN_REPAYMENTS,
    minimumRepaymentAmount: TRUST_SCORE_MIN_REPAYMENT_AMOUNT,
    eligibleRepayments,
    scoredCommitments: outcomes.length,
    averageTimingPoints: Math.round(averageTimingPoints * 100) / 100,
    outcomes,
    upfrontBonusCount: bonusRepaymentIds.size,
    upfrontBonusExpenseIds,
    overdueRepaymentCount,
    overduePenaltyPoints,
    signalBreakdown,
    deductions,
    bonuses,
    signals: { eligibleRepayments, overdueRepaymentCount, overduePenaltyPoints, averageTimingPoints },
    primaryFocus: "Repay commitments by their agreed due dates.",
  };
}

// Compatibility exports retained for non-score callers. Neither is a scoring dimension.
export function calculateOverduePenaltyPoints() { return 0; }
export function calculateUpfrontContributionBonus() { return 0; }

export function computeMentorReport(settlements = []) {
  const result = computeRepaymentTrustScore(settlements);
  return { ...result, score: result.score ?? 0 };
}
