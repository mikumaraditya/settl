import Expense from "../models/Expense.js";
import Group from "../models/Group.js";
import Settlement from "../models/Settlement.js";
import SettlementSchedule from "../models/SettlementSchedule.js";
import { computeMentorReport } from "../utils/financialMentor.js";

const getDateInTimeZone = (timeZone, now = new Date()) => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: typeof timeZone === "string" && timeZone.length <= 64 ? timeZone : "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
};

export const getOverdueRepaymentSchedules = (schedules = [], now = new Date()) => {
  const referenceDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(referenceDate.getTime())) return [];

  return schedules.reduce((overdue, schedule) => {
    if (!schedule?.dueDate) return overdue;
    const dueDate = new Date(schedule.dueDate);
    // Ignore invalid dates rather than throwing during Trust Score requests.
    if (Number.isNaN(dueDate.getTime())) return overdue;

    const dueDateOnly = dueDate.toISOString().slice(0, 10);
    const todayDateOnly = getDateInTimeZone(schedule.timeZone, referenceDate);
    if (dueDateOnly >= todayDateOnly) return overdue;

    const dueDay = Date.parse(`${dueDateOnly}T00:00:00.000Z`);
    const todayDay = Date.parse(`${todayDateOnly}T00:00:00.000Z`);
    const overdueDays = Math.floor((todayDay - dueDay) / 86400000);
    overdue.push({ ...schedule, overdueDays });
    return overdue;
  }, []);
};

export const getTrustScoreAdjustments = (report) => ({
  deductions: report.signalBreakdown
    .filter((signal) => Number(signal.penaltyApplied) > 0)
    .map((signal) => ({
      key: signal.key,
      label: signal.label,
      points: Number(signal.penaltyApplied),
      description: signal.description,
    })),
  bonuses: report.signalBreakdown
    .filter((signal) => Number(signal.bonusApplied) > 0)
    .map((signal) => ({
      key: signal.key,
      label: signal.label,
      points: Number(signal.bonusApplied),
      description: signal.description,
    })),
});

/**
 * The canonical Trust Score calculation used by the API, group leaderboard,
 * and Finn's tools. Financial records are authoritative; activity-feed rows
 * are deliberately not used as a scoring source.
 */
export async function getTrustScoreForUser(userId) {
  const userKey = userId?.toString?.() || String(userId);
  const groups = await Group.find({ "members.user": userKey }).select("name").lean();
  const groupIds = groups.map((group) => group._id);
  if (groupIds.length === 0) {
    return {
      status: "not_enough_data",
      score: null,
      scoreBand: "N/A",
      activity: { expenses: 0, activeMonths: 0, settlements: 0, groups: 0 },
      deductions: [],
      bonuses: [],
      overdueRepaymentCount: 0,
      overduePenaltyPoints: 0,
    };
  }

  const [expenses, settlements, rejections, acceptedSchedules] = await Promise.all([
    Expense.find({
      group: { $in: groupIds },
      $or: [{ "splits.user": userKey }, { paidBy: userKey }],
    })
      .select("description amount category group splits splitType paidBy createdAt")
      .lean(),
    Settlement.find({ group: { $in: groupIds }, from: userKey })
      .select("status amount group createdAt updatedAt")
      .lean(),
    Settlement.find({
      group: { $in: groupIds },
      from: userKey,
      status: "rejected",
    })
      .select("createdAt updatedAt")
      .lean(),
    SettlementSchedule.find({
      group: { $in: groupIds },
      from: userKey,
      status: "accepted",
      active: true,
    })
      .select("dueDate timeZone")
      .lean(),
  ]);

  const overdueSchedules = getOverdueRepaymentSchedules(acceptedSchedules);
  const rejectionEvents = rejections.map((rejection) => ({
    createdAt: rejection.updatedAt || rejection.createdAt,
  }));

  const personalExpenses = expenses
    .map((expense) => {
      const share = (expense.splits || []).find(
        (split) => split.user?.toString?.() === userKey,
      );
      return {
        ...expense,
        personalShare: Number(share?.amount || 0),
        isPaidByUser: expense.paidBy
          ? expense.paidBy.toString() === userKey
          : false,
        groupName: groups.find((group) => group._id.toString() === expense.group.toString())?.name || "a group",
      };
    })
    .filter((expense) => expense.personalShare > 0 || expense.isPaidByUser);

  const activeMonths = new Set(
    personalExpenses
      .filter((expense) => expense.createdAt && !Number.isNaN(new Date(expense.createdAt).getTime()))
      .map((expense) => new Date(expense.createdAt).toISOString().slice(0, 7)),
  );
  const report = computeMentorReport(
    settlements,
    personalExpenses,
    rejectionEvents,
    overdueSchedules,
  );
  const adjustments = getTrustScoreAdjustments(report);
  const activity = {
    expenses: personalExpenses.length,
    activeMonths: activeMonths.size,
    settlements: settlements.length,
    groups: groups.length,
  };

  if (personalExpenses.length < 3 || activeMonths.size < 2) {
    return {
      status: "new",
      // Keep the numerical score unavailable until enough history exists,
      // while still showing penalties/bonuses already earned by real events.
      score: null,
      scoreBand: "New",
      activity,
      ...adjustments,
      overdueRepaymentCount: report.signals.overdueRepaymentCount,
      overduePenaltyPoints: report.signals.overduePenaltyPoints,
      signals: report.signals,
    };
  }

  return {
    status: "ready",
    score: report.score,
    scoreBand: report.scoreBand,
    scoreBandSummary: report.scoreBandSummary,
    signalBreakdown: report.signalBreakdown,
    activity,
    ...adjustments,
    overdueRepaymentCount: report.signals.overdueRepaymentCount,
    overduePenaltyPoints: report.signals.overduePenaltyPoints,
    signals: report.signals,
    primaryFocus: report.primaryFocus,
  };
}
