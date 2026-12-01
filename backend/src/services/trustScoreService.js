import Expense from "../models/Expense.js";
import Group from "../models/Group.js";
import Settlement from "../models/Settlement.js";
import SettlementSchedule from "../models/SettlementSchedule.js";
import { computeRepaymentTrustScore, getCalendarDayDifference, getRepaymentTimingPoints, TRUST_SCORE_MIN_REPAYMENTS } from "../utils/financialMentor.js";

const idOf = (value) => value?._id?.toString?.() || value?.toString?.() || null;

export const getOverdueRepaymentSchedules = (schedules = [], now = new Date()) => {
  const reference = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(reference.getTime())) return [];
  return (Array.isArray(schedules) ? schedules : []).filter((schedule) => {
    if (!schedule?.active || schedule.status !== "accepted" || !schedule.dueDate) return false;
    const due = new Date(schedule.dueDate);
    if (Number.isNaN(due.getTime())) return false;
    const dueOnly = due.toISOString().slice(0, 10);
    const todayOnly = reference.toLocaleDateString("en-CA", { timeZone: schedule.timeZone || "UTC" });
    return dueOnly < todayOnly;
  }).map((schedule) => {
    const todayOnly = reference.toLocaleDateString("en-CA", { timeZone: schedule.timeZone || "UTC" });
    const dueOnly = new Date(schedule.dueDate).toISOString().slice(0, 10);
    return {
      ...schedule,
      overdueDays: Math.max(0, Math.round((Date.parse(todayOnly + "T00:00:00Z") - Date.parse(dueOnly + "T00:00:00Z")) / 86400000)),
    };
  });
};

export const getTrustScoreAdjustments = (report) => ({
  deductions: report.deductions || [],
  bonuses: report.bonuses || [],
});

/**
 * Canonical Trust Score: confirmed repayments plus accepted, genuinely overdue
 * agreements. Payment-pending schedules are excluded while receiver confirmation
 * is outstanding. All API, leaderboard, report and Finn consumers call this.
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
      activity: { settlements: 0, groups: 0 },
      deductions: [],
      bonuses: [],
      signalBreakdown: [],
      outcomes: [],
      overdueRepaymentCount: 0,
      overduePenaltyPoints: 0,
    };
  }

  const [settlements, schedules] = await Promise.all([
    Settlement.find({ group: { $in: groupIds }, from: userKey })
      .select("_id status dueDate updatedAt confirmedAt sourceExpenseIds")
      .lean(),
    SettlementSchedule.find({ group: { $in: groupIds }, from: userKey })
      .select("_id status dueDate timeZone active paymentSettlement completedAt sourceExpenseIds")
      .lean(),
  ]);
  const schedulesByPayment = new Map(schedules.filter((item) => item.paymentSettlement)
    .map((item) => [idOf(item.paymentSettlement), item]));

  const completed = settlements.filter((item) => item.status === "confirmed").map((settlement) => {
    const schedule = schedulesByPayment.get(idOf(settlement._id));
    return {
      ...settlement,
      dueDate: schedule?.dueDate || settlement.dueDate,
      timeZone: schedule?.timeZone || "UTC",
      confirmedAt: settlement.confirmedAt || settlement.updatedAt,
      kind: "confirmed",
    };
  });

  const today = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const todayOnly = Number.isNaN(today.getTime()) ? new Date().toISOString().slice(0, 10) : today.toISOString().slice(0, 10);
  const overdueUnpaid = schedules.filter((schedule) => {
    if (schedule.status !== "accepted" || !schedule.active || !schedule.dueDate) return false;
    if (schedule.paymentSettlement) return false;
    const dueOnly = new Date(schedule.dueDate).toISOString().slice(0, 10);
    const localToday = today.toLocaleDateString("en-CA", { timeZone: schedule.timeZone || "UTC" });
    return dueOnly < localToday;
  }).map((schedule) => {
    const localToday = today.toLocaleDateString("en-CA", { timeZone: schedule.timeZone || "UTC" });
    const dueOnly = new Date(schedule.dueDate).toISOString().slice(0, 10);
    const daysLate = Math.max(1, Math.round((Date.parse(localToday + "T00:00:00Z") - Date.parse(dueOnly + "T00:00:00Z")) / 86400000));
    // An unpaid commitment never receives positive repayment credit. It is
    // neutral for days 1–14, then follows the negative late-payment tiers.
    const points = Math.min(0, getRepaymentTimingPoints(daysLate));
    return {
      _id: "overdue-schedule:" + idOf(schedule._id),
      status: "confirmed",
      dueDate: schedule.dueDate,
      confirmedAt: new Date(localToday + "T12:00:00Z"),
      timeZone: schedule.timeZone || "UTC",
      forcedTimingPoints: points,
      kind: "overdue_unpaid",
    };
  });

  const repaymentInputs = [...completed, ...overdueUnpaid];
  const sourceExpenseIds = [...new Set(repaymentInputs.flatMap((item) => (item.sourceExpenseIds || []).map(String)))];
  const upfrontExpenses = sourceExpenseIds.length
    ? await Expense.find({ _id: { $in: sourceExpenseIds } }).select("_id paidBy splits").lean()
    : [];
  const expensesById = new Map(upfrontExpenses.map((item) => [String(item._id), item]));

  const inputs = repaymentInputs.map((item) => {
    const linkedExpense = (item.sourceExpenseIds || [])
      .map((id) => expensesById.get(String(id)))
      .find((expense) => expense && idOf(expense.paidBy) === userKey);
    return {
      ...item,
      upfrontExpenseId: linkedExpense?._id || null,
      isFullUpfrontPayment: Boolean(linkedExpense),
      forcedTimingPoints: item.forcedTimingPoints,
    };
  });

  const result = computeRepaymentTrustScore(inputs, { userId: userKey, upfrontExpenses });
  const report = result.status === "ready" ? result : {
    ...result,
    scoreBandSummary: result.scoreBandSummary || "Not enough repayment history to calculate a fair Trust Score.",
  };
  return {
    ...report,
    activity: {
      settlements: settlements.length,
      confirmedSettlements: settlements.filter((item) => item.status === "confirmed").length,
      overdueUnpaidCommitments: overdueUnpaid.length,
      groups: groups.length,
    },
    overdueRepaymentCount: overdueUnpaid.length,
    overduePenaltyPoints: overdueUnpaid.reduce((sum, item) => sum + Math.abs(item.forcedTimingPoints || 0), 0),
    primaryFocus: "Repay commitments by their agreed due dates.",
  };
}
