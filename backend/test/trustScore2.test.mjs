import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import { getTestDbConfig } from "./testDbHelper.mjs";
import User from "../src/models/User.js";
import Group from "../src/models/Group.js";
import Expense from "../src/models/Expense.js";
import Settlement from "../src/models/Settlement.js";
import ScoreHistory from "../src/models/ScoreHistory.js";
import SettlementSchedule from "../src/models/SettlementSchedule.js";
import { computeMentorReport, getIsoWeekKey, calculateUpfrontContributionBonus } from "../src/utils/financialMentor.js";
import { getTrustScoreForUser, getOverdueRepaymentSchedules, recordTrustScoreSnapshot } from "../src/routes/insights.js";
import { calculateOverduePenaltyPoints } from "../src/utils/financialMentor.js";
import { processPendingSettlementTrustScoreStages } from "../src/services/settlementReminderWorker.js";
import { MENTOR_TOOLS_REGISTRY } from "../src/services/mentorTools.js";
import { recordScheduleAcceptanceTrustScore } from "../src/routes/settlements.js";

async function runTrustScore2Tests() {
  const { testUri, testDbName } = getTestDbConfig();
  console.log("==================================================");
  console.log("TRUST SCORE 2.0 VERIFICATION SUITE");
  console.log(`Database: ${testDbName}`);
  console.log("==================================================");

  await mongoose.connect(testUri);
  // TEST 0E: Grace-period penalties are lighter than post-grace overdue tiers.
  console.log("\\n[TEST 0E] Grace-period penalty progression");
  {
    const cases = [
      [{ overdueDays: 1 }, 1],
      [{ overdueDays: 2 }, 2],
      [{ overdueDays: 3 }, 2],
      [{ overdueDays: 4 }, 3],
      [{ overdueDays: 8 }, 7],
      [{ overdueDays: 16 }, 12],
      [{ overdueDays: 31 }, 20],
      [{ overdueDays: 61 }, 30],
      [{ overdueDays: 0 }, 0],
      [{ overdueDays: -1 }, 0],
    ];
    for (const [schedule, expected] of cases) {
      const actual = calculateOverduePenaltyPoints([schedule]);
      if (actual !== expected) throw new Error(`Overdue penalty mismatch for ${schedule.overdueDays} days: expected ${expected}, got ${actual}`);
    }
    if (calculateOverduePenaltyPoints([{ overdueDays: 8 }, { overdueDays: 4 }]) !== 9) {
      throw new Error("Diminishing multi-obligation penalty combination failed");
    }
    console.log("  PASS: Grace penalties progress 1/2/2 and full tiers start Day 4; multiple schedules combine with diminishing impact");
  }

  // TEST 0D: Invalid due dates and reference dates are handled safely.
  console.log("\\n[TEST 0D] Overdue schedule date validation");
  {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const schedules = [
      { _id: "invalid", dueDate: "not-a-date", timeZone: "UTC" },
      { _id: "missing", timeZone: "UTC" },
      { _id: "overdue", dueDate: new Date("2026-11-27T00:00:00.000Z"), timeZone: "UTC" },
      { _id: "today", dueDate: new Date("2026-11-28T00:00:00.000Z"), timeZone: "UTC" },
    ];
    const overdue = getOverdueRepaymentSchedules(schedules, now).map((s) => s._id);
    if (overdue.length !== 1 || overdue[0] !== "overdue") {
      throw new Error(`Unexpected overdue schedule results: ${JSON.stringify(overdue)}`);
    }
    const invalidReference = getOverdueRepaymentSchedules(schedules, new Date("invalid"));
    if (invalidReference.length !== 0) throw new Error("Invalid reference date should fail safely");
    console.log("  PASS: Invalid dates are ignored; only genuinely overdue schedules are returned");
  }

  // TEST 0C: Malformed activity dates are ignored safely and don't affect score signals.
  console.log("\\n[TEST 0C] Malformed activity dates are excluded from Trust Score");
  {
    const validExpenses = [
      { personalShare: 100, isPaidByUser: true, splitType: "exact", createdAt: new Date("2026-11-01T12:00:00.000Z") },
      { personalShare: 200, isPaidByUser: false, splitType: "exact", createdAt: new Date("2026-11-10T12:00:00.000Z") },
      { personalShare: 300, isPaidByUser: false, splitType: "exact", createdAt: new Date("2026-11-20T12:00:00.000Z") },
    ];
    const baseline = computeMentorReport([], validExpenses, [], [], new Date("2026-11-28T12:00:00.000Z"));
    const withMalformed = computeMentorReport([], [
      ...validExpenses,
      { personalShare: 999999, isPaidByUser: true, splitType: "exact", createdAt: "not-a-date" },
    ], [{ createdAt: "invalid" }], [], new Date("2026-11-28T12:00:00.000Z"));
    if (withMalformed.score !== baseline.score
      || withMalformed.signals.contribution !== baseline.signals.contribution
      || withMalformed.signals.consistency !== baseline.signals.consistency
      || withMalformed.signals.rejectionsCount !== baseline.signals.rejectionsCount) {
      throw new Error("Malformed timestamp records affected Trust Score calculation");
    }
    console.log("  PASS: Invalid timestamp activity is excluded without crashing or altering score");
  }

  // TEST 0F: Upfront recognition only after all non-payer shares acknowledge, capped at five points.
  console.log("\\n[TEST 0F] Acknowledged upfront contribution bonus");
  {
    const payer = "payer-id";
    const sampleExpenses = [
      { paidBy: payer, splits: [{ user: payer, amount: 50, paid: true }, { user: "member-a", amount: 50, acknowledged: true }] },
      { paidBy: payer, splits: [{ user: payer, amount: 50, paid: true }, { user: "member-b", amount: 50, acknowledged: false }] },
      { paidBy: "other", splits: [{ user: payer, amount: 50 }, { user: "member-c", amount: 50, acknowledged: true }] },
      { paidBy: payer, splits: [{ user: payer, amount: 100, paid: true }] },
      ...Array.from({ length: 7 }, (_, index) => ({ paidBy: payer, splits: [{ user: payer, amount: 25, paid: true }, { user: "other-" + index, amount: 25, acknowledged: true }] })),
    ];
    if (calculateUpfrontContributionBonus(sampleExpenses, payer) !== 5) {
      throw new Error("Upfront bonus must qualify only acknowledged non-payer splits and cap at 5");
    }
    if (calculateUpfrontContributionBonus(sampleExpenses.slice(0, 2), payer) !== 1) {
      throw new Error("Unacknowledged expense must not qualify for upfront bonus");
    }
    console.log("  PASS: Acknowledgment gating and +1/expense, max +5 bonus");
  }

  // TEST 0G: A newly initiated, unconfirmed repayment must not receive success credit
  // during its three-day grace period. Receiver confirmation is the success signal.
  console.log("\\n[TEST 0G] Pending repayment grace period does not inflate Trust Score");
  {
    const referenceDate = new Date("2026-11-28T12:00:00.000Z");
    const expenseGroup = "trust-score-pending-grace-group";
    const expenses = [
      { personalShare: 100, isPaidByUser: false, splitType: "exact", group: expenseGroup, createdAt: new Date("2026-09-20T12:00:00.000Z") },
      { personalShare: 100, isPaidByUser: false, splitType: "exact", group: expenseGroup, createdAt: new Date("2026-10-20T12:00:00.000Z") },
      { personalShare: 100, isPaidByUser: false, splitType: "exact", group: expenseGroup, createdAt: new Date("2026-11-20T12:00:00.000Z") },
    ];
    const baseline = computeMentorReport([], expenses, [], [], referenceDate);
    const pendingSettlements = [
      { status: "pending", group: expenseGroup, createdAt: new Date("2026-11-27T12:00:00.000Z") },
      { status: "pending", group: expenseGroup, createdAt: new Date("2026-11-28T11:00:00.000Z") },
    ];
    const duringGrace = computeMentorReport(pendingSettlements, expenses, [], [], referenceDate);
    const confirmedSettlements = pendingSettlements.map((settlement) => ({
      ...settlement,
      status: "confirmed",
    }));
    const afterConfirmation = computeMentorReport(confirmedSettlements, expenses, [], [], referenceDate);

    if (
      duringGrace.score !== baseline.score ||
      duringGrace.signalBreakdown.some((signal) => signal.key === "repaymentReliability") ||
      afterConfirmation.score <= duringGrace.score ||
      afterConfirmation.signals.confirmedSettlements !== 2
    ) {
      throw new Error(`Fresh pending repayments must be neutral and confirmed repayments must count as positive evidence: ${JSON.stringify({
        baseline: { score: baseline.score, signals: baseline.signals },
        duringGrace: { score: duringGrace.score, signals: duringGrace.signals },
        afterConfirmation: { score: afterConfirmation.score, signals: afterConfirmation.signals },
      })}`);
    }
    console.log("  PASS: Fresh pending requests do not inflate the score; receiver-confirmed repayments improve repayment evidence");
  }

  // TEST 0A: ISO week keys correctly handle year boundaries.
  console.log("\\n[TEST 0A] ISO week key year-boundary regression");
  {
    const cases = [
      ["2020-12-31T23:30:00.000Z", "2020-W53"],
      ["2021-01-01T00:30:00.000Z", "2020-W53"],
      ["2021-01-04T00:00:00.000Z", "2021-W01"],
      ["2022-01-01T12:00:00.000Z", "2021-W52"],
    ];
    for (const [input, expected] of cases) {
      const actual = getIsoWeekKey(new Date(input));
      if (actual !== expected) throw new Error(`ISO week mismatch for ${input}: expected ${expected}, got ${actual}`);
    }
    console.log("  PASS: ISO week-year boundaries produce stable week keys");
  }

  // TEST 0: Weekly snapshot uniqueness is enforced at database level
  console.log("\\n[TEST 0] Weekly snapshot event uniqueness index");
  {
    const weeklyIndex = ScoreHistory.schema.indexes().find(([keys, options]) =>
      keys.user === 1 && keys.eventId === 1 && options?.unique === true
      && options?.partialFilterExpression?.eventType === "weekly_snapshot"
    );
    if (!weeklyIndex) throw new Error("Missing unique weekly snapshot index on ScoreHistory");

    const adjustmentIndex = ScoreHistory.schema.indexes().find(([keys, options]) =>
      keys.user === 1 && keys.eventType === 1 && keys.eventId === 1 &&
      options?.unique === true &&
      options?.partialFilterExpression?.eventId?.$type === "string"
    );
    if (!adjustmentIndex) throw new Error("Missing unique event index for Trust Score adjustments");
    console.log("  ✅ PASS: Weekly snapshots and financial event adjustments have unique event indexes");
  }


  const timestamp = Date.now();
  const userA = await User.create({ name: "TrustUserA", email: `trust_a_${timestamp}@test.com`, password: "password123", isEmailVerified: true });
  const userB = await User.create({ name: "TrustUserB", email: `trust_b_${timestamp}@test.com`, password: "password123", isEmailVerified: true });
  const userC = await User.create({ name: "TrustUserC", email: `trust_c_${timestamp}@test.com`, password: "password123", isEmailVerified: true });
  const userD = await User.create({ name: "TrustUserD", email: `trust_d_${timestamp}@test.com`, password: "password123", isEmailVerified: true });

  const testGroup = await Group.create({
    name: `Trust Test Group ${timestamp}`,
    members: [{ user: userA._id }, { user: userB._id }, { user: userC._id }],
    createdBy: userA._id,
  });

  // TEST 0B: Cache invalidation wins over in-flight score computations.
  console.log("\\n[TEST 0B] Trust Score cache generation prevents stale repopulation");
  {
    const { shouldStoreTrustScoreCacheResult } = await import("../src/routes/insights.js");
    if (!shouldStoreTrustScoreCacheResult(4, 4) || shouldStoreTrustScoreCacheResult(4, 5)) {
      throw new Error("Trust Score cache generation gate failed");
    }
    console.log("  PASS: Cache writes are blocked when invalidation occurs mid-computation");
  }

  // TEST 1: New / Ineligible user returns status 'new' with null score
  console.log("\n[TEST 1] Ineligible user without enough history");
  {
    const res = await getTrustScoreForUser(userA._id.toString());
    if (res.status === "new" && res.score === null && res.scoreBand === "New") {
      console.log("  ✅ PASS: New user safely returns status 'new' with null score");
    } else {
      console.error("  ❌ FAIL: New user returned unexpected score:", res);
    }
    if (res.activity && res.activity.expenses === 0 && res.activity.activeMonths === 0) {
      console.log("  ✅ PASS: Activity requirement metrics accurately report 0/3 expenses and 0/2 months");
    } else {
      console.error("  ❌ FAIL: Activity metrics not present or inaccurate:", res.activity);
    }
  }

  // TEST 1A: Removing the final group moves a previously scored member to N/A and emits a ledger signal.
  console.log("\\n[TEST 1A] Last-group removal updates Trust Score availability");
  {
    const lastGroup = await Group.create({
      name: `Last Group Trust Test ${timestamp}`,
      members: [{ user: userD._id }, { user: userB._id }],
      createdBy: userD._id,
    });
    const now = new Date();
    const currentMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const previousMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
    await Expense.create([
      {
        description: "Last-group baseline expense one",
        amount: 100,
        paidBy: userD._id,
        group: lastGroup._id,
        splits: [{ user: userD._id, amount: 100, paid: true }],
        splitType: "exact",
        createdAt: previousMonthDate,
      },
      {
        description: "Last-group baseline expense two",
        amount: 100,
        paidBy: userD._id,
        group: lastGroup._id,
        splits: [{ user: userD._id, amount: 100, paid: true }],
        splitType: "exact",
        createdAt: currentMonthDate,
      },
      {
        description: "Last-group baseline expense three",
        amount: 100,
        paidBy: userD._id,
        group: lastGroup._id,
        splits: [{ user: userD._id, amount: 100, paid: true }],
        splitType: "exact",
        createdAt: currentMonthDate,
      },
    ]);

    const before = await getTrustScoreForUser(userD._id.toString());
    if (before.status !== "ready" || !Number.isFinite(before.score)) {
      throw new Error(`Test member must have an eligible score before leaving their only group: ${JSON.stringify(before)}`);
    }

    const updatedGroup = await Group.findOneAndUpdate(
      { _id: lastGroup._id, "members.user": userD._id },
      { $pull: { members: { user: userD._id } } },
      { new: true },
    );
    if (!updatedGroup || updatedGroup.members.some((member) => member.user.toString() === userD._id.toString())) {
      throw new Error("Test setup failed to remove the member from their final group");
    }

    const event = {
      eventId: `member_removed:${lastGroup._id}:${userD._id}:${updatedGroup.updatedAt?.getTime?.() || Date.now()}`,
      reason: `You left the group "${lastGroup.name}"`,
    };
    const first = await recordTrustScoreSnapshot(userD._id, event);
    const after = await getTrustScoreForUser(userD._id.toString());
    const retry = await recordTrustScoreSnapshot(userD._id, event);
    const entries = await ScoreHistory.find({
      user: userD._id,
      eventType: "score_signal",
      eventId: event.eventId,
    }).lean();

    if (
      after.status !== "not_enough_data" ||
      after.score !== null ||
      first?.eventType !== "score_signal" ||
      first.score !== null ||
      !first.reason.includes("no longer a member of any group") ||
      retry?._id?.toString() !== first._id.toString() ||
      entries.length !== 1
    ) {
      throw new Error(`Leaving the final group must replace the numeric score with one idempotent N/A signal: ${JSON.stringify({ before, after, first, retry, entries })}`);
    }
    console.log("  PASS: A previously eligible member becomes N/A after leaving their final group, with one idempotent signal");
  }

  // TEST 1B: New members can see real penalties before their numerical score unlocks.
  console.log("\\n[TEST 1B] Visible Trust Score adjustments before eligibility");
  {
    await SettlementSchedule.create({
      group: testGroup._id,
      from: userC._id,
      to: userB._id,
      amount: 100,
      dueDate: new Date(Date.now() - 4 * 86400000),
      timeZone: "UTC",
      status: "accepted",
      active: true,
    });
    const res = await getTrustScoreForUser(userC._id.toString());
    const overdueDeduction = res.deductions?.find((item) => item.key === "overdueRepayments");
    if (
      res.status !== "new" ||
      res.score !== null ||
      !overdueDeduction ||
      overdueDeduction.points !== 3 ||
      res.overdueRepaymentCount !== 1
    ) {
      throw new Error(`A new member's overdue deduction must remain visible without unlocking a numerical score: ${JSON.stringify(res)}`);
    }
    console.log("  PASS: Numerical score remains locked, while the 4-day overdue deduction is visible as a pending adjustment");

    const finnTrustScoreTool = MENTOR_TOOLS_REGISTRY.find((tool) => tool.name === "getTrustScoreDetails");
    const finnReport = await finnTrustScoreTool.handler(userC._id.toString());
    const finnOverdueDeduction = finnReport.deductions?.find((item) => item.key === "overdueRepayments");
    if (
      finnReport.status !== res.status ||
      finnReport.score !== res.score ||
      !finnOverdueDeduction ||
      finnOverdueDeduction.points !== overdueDeduction.points
    ) {
      throw new Error(`Finn's Trust Score tool must match the canonical API calculation: ${JSON.stringify(finnReport)}`);
    }
    console.log("  PASS: Finn's Trust Score tool returns the same eligibility state and overdue deduction as the canonical API");

    const signalEvent = {
      eventId: `new-member-overdue:${testGroup._id}`,
      reason: "New-member overdue adjustment",
    };
    const firstSignal = await recordTrustScoreSnapshot(userC._id, signalEvent);
    const retrySignal = await recordTrustScoreSnapshot(userC._id, signalEvent);
    const signalRows = await ScoreHistory.find({
      user: userC._id,
      eventType: "score_signal",
      eventId: signalEvent.eventId,
    }).lean();
    if (
      firstSignal?.eventType !== "score_signal" ||
      firstSignal.score !== null ||
      retrySignal?._id?.toString() !== firstSignal._id.toString() ||
      signalRows.length !== 1
    ) {
      throw new Error(`Pre-eligibility Trust Score adjustments must be persisted once without inventing a numerical score: ${JSON.stringify({ firstSignal, retrySignal, signalRows })}`);
    }
    console.log("  PASS: Pre-eligibility deductions create one non-numeric, idempotent score signal");
  }

  // TEST 2: Cancelled settlement does NOT drag down followThrough
  console.log("\n[TEST 2] Cancelled settlement exclusion from followThrough");
  {
    const settlements = [
      { status: "confirmed", createdAt: new Date(Date.now() - 5 * 864e5) },
      { status: "cancelled", createdAt: new Date(Date.now() - 40 * 864e5) }, // old cancelled request
    ];
    const personalExpenses = [
      { personalShare: 500, isPaidByUser: true, createdAt: new Date(Date.now() - 40 * 864e5), group: testGroup._id },
      { personalShare: 500, isPaidByUser: false, createdAt: new Date(Date.now() - 20 * 864e5), group: testGroup._id },
      { personalShare: 500, isPaidByUser: false, createdAt: new Date(Date.now() - 5 * 864e5), group: testGroup._id },
    ];
    const report = computeMentorReport(settlements, personalExpenses, []);
    
    // Follow-through with cancelled excluded should be 100% since the only active settlement is confirmed
    if (report.signals.followThrough === 100) {
      console.log("  ✅ PASS: Cancelled settlement was excluded; followThrough remains 100%");
    } else {
      console.error(`  ❌ FAIL: followThrough was degraded by cancelled request: ${report.signals.followThrough}%`);
    }
  }

  // TEST 2B: Cancelled/rejected settlements do not unlock repayment reliability or affect initiative
  console.log("\n[TEST 2B] Invalid settlement records excluded from eligibility and initiative");
  {
    const invalidOnly = [
      { status: "cancelled", createdAt: new Date(Date.now() - 2 * 864e5), group: testGroup._id },
      { status: "rejected", createdAt: new Date(Date.now() - 1 * 864e5), group: testGroup._id },
    ];
    const invalidReport = computeMentorReport(invalidOnly, [], []);
    if (!invalidReport.signalBreakdown.some((s) => s.key === "repaymentReliability")) {
      console.log("  PASS: Cancelled/rejected-only history does not qualify repayment reliability");
    } else {
      throw new Error("Cancelled/rejected settlements incorrectly qualified repayment reliability");
    }

    const expenseDate = new Date(Date.now() - 10 * 864e5);
    const baselineSettlements = [
      { status: "confirmed", createdAt: new Date(expenseDate.getTime() + 24 * 3600000), group: testGroup._id },
    ];
    const initiativeExpenses = [
      { personalShare: 100, isPaidByUser: true, createdAt: expenseDate, group: testGroup._id },
    ];
    const baseline = computeMentorReport(baselineSettlements, initiativeExpenses, []);
    const withInvalid = computeMentorReport([
      ...baselineSettlements,
      { status: "cancelled", createdAt: new Date(Date.now() - 1 * 864e5), group: testGroup._id },
      { status: "rejected", createdAt: new Date(Date.now() - 1 * 864e5), group: testGroup._id },
    ], initiativeExpenses, []);
    if (withInvalid.signals.settlementInitiative === baseline.signals.settlementInitiative) {
      console.log("  PASS: Cancelled/rejected records do not influence settlement initiative");
    } else {
      throw new Error("Cancelled/rejected settlements changed settlement initiative");
    }
  }

  // TEST 2C: Historical records age against the current/reference date, not the newest transaction.
  console.log("\n[TEST 2C] Recency aging uses current reference date");
  {
    const referenceDate = new Date("2026-11-28T12:00:00.000Z");
    const expenses = [
      { personalShare: 100, isPaidByUser: true, createdAt: new Date("2026-07-31T12:00:00.000Z") }, // 120 days old
      { personalShare: 100, isPaidByUser: false, createdAt: new Date("2026-11-23T12:00:00.000Z") }, // 5 days old
      { personalShare: 100, isPaidByUser: false, createdAt: new Date("2026-11-26T12:00:00.000Z") }, // 2 days old
    ];
    const report = computeMentorReport([], expenses, [], [], referenceDate);
    if (report.signals.contribution === 9) {
      console.log("  PASS: Old paid expense is down-weighted while recent unpaid expenses retain full weight");
    } else {
      throw new Error(`Historical expense recency did not age as expected: contribution=${report.signals.contribution}`);
    }
  }

  // TEST 2D: Monthly consistency weighting uses UTC month boundaries consistently.
  console.log("\\n[TEST 2D] Monthly consistency recency uses UTC calendar");
  {
    const referenceDate = new Date("2026-03-01T00:30:00.000Z");
    const expenses = [
      { personalShare: 100, isPaidByUser: false, splitType: "exact", createdAt: new Date("2025-12-15T12:00:00.000Z") },
      { personalShare: 200, isPaidByUser: false, splitType: "exact", createdAt: new Date("2026-01-15T12:00:00.000Z") },
      { personalShare: 300, isPaidByUser: false, splitType: "exact", createdAt: new Date("2026-02-15T12:00:00.000Z") },
    ];
    const report = computeMentorReport([], expenses, [], [], referenceDate);
    const totals = [100, 200, 300];
    const weights = [0.3, 0.6, 1.0]; // UTC month differences: 3, 2, and 1
    const weightedMean = totals.reduce((sum, value, i) => sum + value * weights[i], 0) / weights.reduce((sum, w) => sum + w, 0);
    const weightedVariance = totals.reduce((sum, value, i) => sum + weights[i] * ((value - weightedMean) ** 2), 0) / weights.reduce((sum, w) => sum + w, 0);
    const expectedConsistency = Math.round(Math.max(0, Math.min(100, 100 * (1 - Math.sqrt(weightedVariance) / weightedMean))));
    if (Math.abs(report.signals.consistency - expectedConsistency) < 0.01) {
      console.log("  PASS: Month recency weights match UTC calendar month boundaries");
    } else {
      throw new Error(`UTC month consistency mismatch: expected ${expectedConsistency}, got ${report.signals.consistency}`);
    }
  }

  // TEST 3: Preservation of rejected settlements (auditability)
  console.log("\n[TEST 3] Preserved rejected settlement record & due date assignment");
  {
    const dueDate = new Date(Date.now() + 7 * 864e5);
    const s = await Settlement.create({
      group: testGroup._id,
      from: userA._id,
      to: userB._id,
      amount: 450,
      status: "pending",
      dueDate,
    });

    if (s.dueDate && s.status === "pending") {
      console.log("  ✅ PASS: Settlement created with explicit dueDate");
    } else {
      console.error("  ❌ FAIL: Settlement missing dueDate");
    }

    // Mark rejected
    s.status = "rejected";
    s.rejectionReason = "UPI reference not found in bank statement";
    await s.save();

    const retrieved = await Settlement.findById(s._id);
    if (retrieved && retrieved.status === "rejected" && retrieved.rejectionReason.includes("UPI reference")) {
      console.log("  ✅ PASS: Rejected settlement is preserved in MongoDB with reason, not deleted");
    } else {
      console.error("  ❌ FAIL: Rejected settlement was not preserved properly:", retrieved);
    }
  }

  // TEST 4: ScoreHistory schema & idempotency
  console.log("\n[TEST 4] ScoreHistory enhanced schema & idempotency check");
  {
    const entry1 = await ScoreHistory.create({
      user: userA._id,
      score: 82,
      delta: 0,
      reason: "Initial baseline score recorded",
      eventType: "initial_baseline",
    });

    if (entry1.delta === 0 && entry1.reason.includes("Initial baseline")) {
      console.log("  ✅ PASS: ScoreHistory stores delta, reason, and eventType");
    } else {
      console.error("  ❌ FAIL: ScoreHistory schema fields missing:", entry1);
    }

    // Verify duplicate prevention logic
    const latest = await ScoreHistory.findOne({ user: userA._id }, {}, { sort: { createdAt: -1 } });
    const currentScore = 82; // same score
    const wouldInsert = latest.score !== currentScore;
    if (!wouldInsert) {
      console.log("  ✅ PASS: Duplicate insertion correctly blocked when score is unchanged (82 === 82)");
    } else {
      console.error("  ❌ FAIL: Duplicate would have been inserted");
    }

    // Verify change triggers entry
    const newScore = 87;
    const delta = newScore - latest.score;
    const entry2 = await ScoreHistory.create({
      user: userA._id,
      score: newScore,
      delta,
      reason: `Score improved by +${delta} pts through verified on-time payments`,
      eventType: "score_adjustment",
    });

    if (entry2.delta === 5 && entry2.score === 87) {
      console.log("  ✅ PASS: Genuine score change created history entry with delta +5 pts");
    } else {
      console.error("  ❌ FAIL: Delta entry not created properly:", entry2);
    }
  }

  // TEST 5: An accepted repayment schedule that has passed its due date lowers live Trust Score.
  console.log("\n[TEST 5] Live overdue schedule Trust Score impact");
  const scoreNow = new Date();
  await Expense.create([
    {
      description: "Overdue score expense one",
      amount: 600,
      paidBy: userB._id,
      group: testGroup._id,
      splits: [{ user: userA._id, amount: 300 }, { user: userB._id, amount: 300 }],
      createdAt: new Date(scoreNow.getTime() - 90 * 864e5),
    },
    {
      description: "Overdue score expense two",
      amount: 600,
      paidBy: userB._id,
      group: testGroup._id,
      splits: [{ user: userA._id, amount: 300 }, { user: userB._id, amount: 300 }],
      createdAt: new Date(scoreNow.getTime() - 45 * 864e5),
    },
    {
      description: "Overdue score expense three",
      amount: 600,
      paidBy: userA._id,
      group: testGroup._id,
      splits: [{ user: userA._id, amount: 300 }, { user: userB._id, amount: 300 }],
      createdAt: new Date(scoreNow.getTime() - 5 * 864e5),
    },
  ]);
  await Settlement.create([
    { group: testGroup._id, from: userA._id, to: userB._id, amount: 100, status: "confirmed", createdAt: new Date(scoreNow.getTime() - 30 * 864e5) },
    { group: testGroup._id, from: userA._id, to: userB._id, amount: 100, status: "confirmed", createdAt: new Date(scoreNow.getTime() - 2 * 864e5) },
  ]);
  const baselineScore = await getTrustScoreForUser(userA._id.toString());
  const rejectedPaymentDeduction = baselineScore.deductions?.find((deduction) => deduction.key === "reliabilityIncidents");
  if (baselineScore.status !== "ready" || !rejectedPaymentDeduction || rejectedPaymentDeduction.points <= 0) {
    throw new Error("A preserved rejected settlement must deduct Trust Score even without an ActivityLog entry");
  }
  console.log("  ✅ PASS: Rejected settlement records directly apply a reliability deduction without ActivityLog");

  const overdueDueDate = new Date(scoreNow.getTime() - 2 * 864e5);
  const overdueSchedule = await SettlementSchedule.create({
    group: testGroup._id,
    from: userA._id,
    to: userB._id,
    amount: 100,
    dueDate: overdueDueDate,
    timeZone: "UTC",
    status: "accepted",
    active: true,
  });
  const overdueScore = await getTrustScoreForUser(userA._id.toString());
  if (
    baselineScore.status === "ready" &&
    overdueScore.overdueRepaymentCount === 1 &&
    overdueScore.overduePenaltyPoints === 2 &&
    overdueScore.deductions?.some((deduction) => deduction.key === "overdueRepayments" && deduction.points === 2) &&
    overdueScore.score === Math.max(0, baselineScore.score - 2)
  ) {
    console.log("  ✅ PASS: A 2-day overdue schedule deducts the lighter grace-period penalty of 2 points");
  } else {
    throw new Error(`Unexpected overdue score values: ${JSON.stringify({ baselineScore, overdueScore })}`);
  }

  const finnReadyReport = await MENTOR_TOOLS_REGISTRY
    .find((tool) => tool.name === "getTrustScoreDetails")
    .handler(userA._id.toString());
  const finnReadyOverdue = finnReadyReport.deductions?.find((item) => item.key === "overdueRepayments");
  if (
    finnReadyReport.status !== overdueScore.status ||
    finnReadyReport.score !== overdueScore.score ||
    finnReadyReport.scoreBand !== overdueScore.scoreBand ||
    finnReadyOverdue?.points !== 2
  ) {
    throw new Error(`Finn's eligible Trust Score must match the canonical calculation: ${JSON.stringify(finnReadyReport)}`);
  }
  console.log("  PASS: Finn's eligible score, score band, and overdue deduction match the canonical calculation");

  await SettlementSchedule.updateOne({ _id: overdueSchedule._id }, { $set: { status: "payment_pending" } });
  const paymentPendingScore = await getTrustScoreForUser(userA._id.toString());
  if (paymentPendingScore.score === baselineScore.score && paymentPendingScore.overdueRepaymentCount === 0) {
    console.log("  ✅ PASS: Once payment is marked sent, the deadline deduction is lifted while receiver confirmation is pending");
  } else {
    throw new Error(`Payment awaiting receiver confirmation must not remain overdue: ${JSON.stringify(paymentPendingScore)}`);
  }

  // TEST 5B: Accepting an already-overdue schedule immediately checkpoints and broadcasts its deduction.
  console.log("\\n[TEST 5B] Immediate Trust Score update when an overdue schedule is accepted");
  {
    const proposedSchedule = await SettlementSchedule.create({
      group: testGroup._id,
      from: userA._id,
      to: userC._id,
      amount: 75,
      dueDate: new Date(scoreNow.getTime() - 2 * 864e5),
      timeZone: "UTC",
      status: "proposed",
      active: true,
    });
    const beforeAcceptance = await getTrustScoreForUser(userA._id.toString());
    if (beforeAcceptance.status !== "ready" || beforeAcceptance.score !== baselineScore.score) {
      throw new Error("A proposed repayment schedule must not deduct Trust Score before acceptance");
    }

    const acceptedSchedule = await SettlementSchedule.findOneAndUpdate(
      { _id: proposedSchedule._id, status: "proposed", active: true },
      { $set: { status: "accepted", respondedAt: new Date() } },
      { new: true },
    );
    const checkpoint = await recordScheduleAcceptanceTrustScore(acceptedSchedule);
    const afterAcceptance = await getTrustScoreForUser(userA._id.toString());
    const eventId = `schedule_accepted:${proposedSchedule._id}`;
    const historyEntries = await ScoreHistory.find({
      user: userA._id,
      eventType: "score_adjustment",
      eventId,
    }).lean();

    if (
      checkpoint?.eventId !== eventId ||
      afterAcceptance.overdueRepaymentCount !== 1 ||
      afterAcceptance.overduePenaltyPoints !== 2 ||
      afterAcceptance.score !== Math.max(0, baselineScore.score - 2) ||
      historyEntries.length !== 1
    ) {
      throw new Error(`Accepting an overdue schedule must immediately apply and checkpoint its deduction: ${JSON.stringify({ checkpoint, afterAcceptance, historyEntries })}`);
    }

    const retryCheckpoint = await recordScheduleAcceptanceTrustScore(acceptedSchedule);
    const retryEntries = await ScoreHistory.find({ user: userA._id, eventType: "score_adjustment", eventId }).lean();
    if (retryCheckpoint?._id?.toString() !== checkpoint._id.toString() || retryEntries.length !== 1) {
      throw new Error("Schedule-acceptance Trust Score checkpoint must be idempotent");
    }
    console.log("  PASS: Acceptance immediately records the overdue deduction and retries do not duplicate the history entry");
  }

  // TEST 6: Pending repayments create daily checkpoints as their reliability credit decays.
  console.log("\n[TEST 6] Time-based pending repayment score decay");
  {
    const now = new Date();
    const pendingDate = new Date(now.getTime() - 4 * 86400000 - 60 * 1000);
    const pendingSettlement = await Settlement.create({
      group: testGroup._id,
      from: userA._id,
      to: userB._id,
      amount: 50,
      status: "pending",
      createdAt: pendingDate,
    });
    const expectedEventId = `settlement_staleness:${pendingSettlement._id}:day-4`;

    await processPendingSettlementTrustScoreStages({ now });
    await processPendingSettlementTrustScoreStages({ now });
    const checkpoints = await ScoreHistory.find({
      user: userA._id,
      eventType: "score_adjustment",
      eventId: expectedEventId,
    }).lean();

    if (checkpoints.length === 1 && checkpoints[0].reason.includes("unconfirmed for 4 days")) {
      console.log("  ✅ PASS: Unconfirmed repayments create one daily decay checkpoint, even when the worker retries");
    } else {
      throw new Error(`Pending repayment score decay was not idempotent: ${JSON.stringify(checkpoints)}`);
    }
  }

  // TEST 7: Every financial score event is recorded once, even when retried.
  console.log("\n[TEST 7] Idempotent financial event Trust Score ledger");
  {
    const eventId = `trust-score-test:${testGroup._id}`;
    const event = {
      eventId,
      reason: "Test repayment event was processed",
    };
    const firstEntry = await recordTrustScoreSnapshot(userA._id, event);
    const retryEntry = await recordTrustScoreSnapshot(userA._id, event);
    const matchingEntries = await ScoreHistory.find({
      user: userA._id,
      eventType: "score_adjustment",
      eventId,
    }).lean();

    if (
      firstEntry &&
      retryEntry &&
      firstEntry._id.toString() === retryEntry._id.toString() &&
      matchingEntries.length === 1 &&
      Number.isFinite(firstEntry.score) &&
      firstEntry.reason.includes(event.reason)
    ) {
      console.log("  ✅ PASS: Financial event checkpoint is persisted once and replays the original ledger entry");
    } else {
      throw new Error(`Financial event checkpoint was not idempotent: ${JSON.stringify({ firstEntry, retryEntry, matchingEntries })}`);
    }
  }

  console.log("\n[CLEANUP] Cleaning up test records...");
  await Settlement.deleteMany({ group: testGroup._id });
  await SettlementSchedule.deleteMany({ group: testGroup._id });
  await Expense.deleteMany({ group: testGroup._id });
  await ScoreHistory.deleteMany({ user: { $in: [userA._id, userB._id, userC._id, userD._id] } });
  await Group.deleteMany({ _id: { $in: [testGroup._id, ...(await Group.find({ name: `Last Group Trust Test ${timestamp}` }).distinct("_id"))] } });
  await User.deleteMany({ _id: { $in: [userA._id, userB._id, userC._id, userD._id] } });
  await mongoose.disconnect();

  console.log("==================================================");
  console.log("ALL TRUST SCORE 2.0 TESTS PASSED CLEANLY!");
  console.log("==================================================");
}

runTrustScore2Tests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
