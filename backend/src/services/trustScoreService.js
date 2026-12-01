import Expense from "../models/Expense.js";
import Group from "../models/Group.js";
import Settlement from "../models/Settlement.js";
import SettlementSchedule from "../models/SettlementSchedule.js";
import {
  computeRepaymentTrustScore,
  getRepaymentTimingPoints,
  TRUST_SCORE_MIN_REPAYMENTS,
} from "../utils/financialMentor.js";

const idOf = (value) => value?._id?.toString?.() || value?.toString?.() || null;

const getDateInTimeZone = (value, timeZone = "UTC") => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: typeof timeZone === "string" && timeZone.trim() ? timeZone : "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return values.year + "-" + values.month + "-" + values.day;
  } catch {
    return date.toISOString().slice(0, 10);
  }
};

export const getOverdueRepaymentSchedules = (schedules = [], now = new Date()) => {
  const reference = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(reference.getTime())) return [];
  return (Array.isArray(schedules) ? schedules : []).flatMap((schedule) => {
    if (!schedule?.active || schedule.status !== "accepted" || !schedule.dueDate || schedule.paymentSettlement) return [];
    // A cancelled, rejected or expired attempt is not evidence of dishonesty.
    // Leave the agreement visible/retryable, but do not penalise based on the
    // other member's non-response or disputed confirmation.
    if (["cancelled", "rejected", "expired"].includes(schedule.lastPaymentAttemptStatus)) return [];
    const dueOnly = new Date(schedule.dueDate).toISOString().slice(0, 10);
    const localToday = getDateInTimeZone(reference, schedule.timeZone || "UTC");
    if (!localToday || dueOnly >= localToday) return [];
    const overdueDays = Math.max(1, Math.round(
      (Date.parse(localToday + "T00:00:00.000Z") - Date.parse(dueOnly + "T00:00:00.000Z")) / 86400000,
    ));
    return [{ ...schedule, overdueDays }];
  });
};

export const getTrustScoreAdjustments = (report) => ({
  deductions: report.deductions || [],
  bonuses: report.bonuses || [],
});

/**
 * The one Trust Score source for the report API, group leaderboard and Finn.
 * Only schedule-linked confirmed repayments have an agreed due date. The
 * system-generated dueDate on an immediate payment request is not treated as
 * an agreement and cannot manufacture early-payment credit.
 */
export async function getTrustScoreForUser(userId, referenceDate = new Date()) {
  const userKey = idOf(userId) || String(userId);
  const groups = await Group.find({ "members.user": userKey }).select("_id").lean();
  const groupIds = groups.map((group) => group._id);
  if (!groupIds.length) {
    return {
      status: "new",
      score: null,
      scoreBand: "New",
      scoreBandSummary: "Not enough repayment history to calculate a fair Trust Score.",
      explanation: "New – Not enough repayment history",
      minimumRepayments: TRUST_SCORE_MIN_REPAYMENTS,
      eligibleRepayments: 0,
      scoredCommitments: 0,
      activity: { settlements: 0, groups: 0 },
      deductions: [],
      bonuses: [],
      signalBreakdown: [],
      outcomes: [],
      overdueRepaymentCount: 0,
      overduePenaltyPoints: 0,
      signals: { eligibleRepayments: 0, overdueRepaymentCount: 0, overduePenaltyPoints: 0 },
    };
  }

  const [settlements, schedules] = await Promise.all([
    Settlement.find({ group: { $in: groupIds }, from: userKey })
      .select("_id status amount dueDate createdAt updatedAt confirmedAt paidAt sourceExpenseIds")
      .lean(),
    SettlementSchedule.find({ group: { $in: groupIds }, from: userKey })
      .select("_id group status dueDate timeZone active paymentSettlement completedAt lastPaymentAttemptStatus lastPaymentAttemptAt sourceExpenseIds")
      .lean(),
  ]);

  const schedulesBySettlement = new Map(schedules
    .filter((schedule) => schedule.paymentSettlement)
    .map((schedule) => [idOf(schedule.paymentSettlement), schedule]));

  const completed = settlements.filter((settlement) => settlement.status === "confirmed").map((settlement) => {
    const schedule = schedulesBySettlement.get(idOf(settlement._id));
    return {
      _id: settlement._id,
      status: settlement.status,
      amount: settlement.amount,
      // Only accepted schedule dates are considered mutually agreed deadlines.
      agreedDueDate: schedule?.dueDate || null,
      timeZone: schedule?.timeZone || "UTC",
      // paidAt is a future-safe explicit payment timestamp; legacy rows fall
      // back to the immutable confirmation time, then linked schedule completion.
      paidAt: settlement.paidAt || settlement.confirmedAt || schedule?.completedAt || settlement.updatedAt,
      kind: "confirmed",
      sourceExpenseIds: settlement.sourceExpenseIds || schedule?.sourceExpenseIds || [],
    };
  });

  const overdueSchedules = getOverdueRepaymentSchedules(schedules, referenceDate);
  const overdueUnpaid = overdueSchedules.map((schedule) => ({
    _id: "overdue-schedule:" + idOf(schedule._id),
    status: "unpaid_overdue",
    kind: "unpaid_overdue",
    dueDate: schedule.dueDate,
    timeZone: schedule.timeZone || "UTC",
    daysLate: schedule.overdueDays,
    amount: schedule.amount,
  }));

  const linkedExpenseIds = [...new Set(completed.flatMap((item) => (item.sourceExpenseIds || []).map(idOf).filter(Boolean)))];
  const upfrontExpenses = linkedExpenseIds.length
    ? await Expense.find({ _id: { $in: linkedExpenseIds }, paidBy: userKey })
      .select("_id paidBy splits")
      .lean()
    : [];

  const report = computeRepaymentTrustScore([...completed, ...overdueUnpaid], {
    userId: userKey,
    upfrontExpenses,
  });
  const deductions = report.deductions || [];
  const bonuses = report.bonuses || [];
  return {
    ...report,
    deductions,
    bonuses,
    activity: {
      settlements: settlements.length,
      confirmedSettlements: settlements.filter((item) => item.status === "confirmed").length,
      groups: groups.length,
    },
    overdueRepaymentCount: report.overdueRepaymentCount || 0,
    overduePenaltyPoints: report.overduePenaltyPoints || 0,
    signals: report.signals || {
      eligibleRepayments: report.eligibleRepayments || 0,
      overdueRepaymentCount: report.overdueRepaymentCount || 0,
      overduePenaltyPoints: report.overduePenaltyPoints || 0,
    },
    primaryFocus: "Repay commitments by their agreed due dates.",
  };
}
