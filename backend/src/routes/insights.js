import express from "express";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import Expense from "../models/Expense.js";
import Group from "../models/Group.js";
import Settlement from "../models/Settlement.js";
import SettlementSchedule from "../models/SettlementSchedule.js";
import protect from "../middleware/auth.js";
import requireVerified from "../middleware/requireVerified.js";
import { computeMentorReport, computeWhatIfProjection, getIsoWeekKey } from "../utils/financialMentor.js";
import { getUserFinancialSummary } from "../services/mentorTools.js";
import ScoreHistory from "../models/ScoreHistory.js";
import UserFinancialProfile from "../models/UserFinancialProfile.js";
import rateLimit from "express-rate-limit";
import { createRateLimitStore } from "../config/rateLimitStore.js";
import { getIO } from "../socket.js";

const router = express.Router();

// ── Mentor cache (4 h, full AI report) ───────────────────────────────────────
const MENTOR_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const mentorCache = new Map();

// ── Trust-score cache (20 min, lightweight score/band per user) ───────────────
// Keyed on targetUserId — score is viewer-independent, so one cached entry
// correctly serves every group member viewing the same user simultaneously.
const TRUST_SCORE_CACHE_TTL_MS = 20 * 60 * 1000;
const trustScoreCache = new Map();
// Cache generations prevent an in-flight computation from repopulating stale data
// after a mutation invalidates the score cache.
const trustScoreCacheGeneration = new Map();
export const shouldStoreTrustScoreCacheResult = (startedGeneration, currentGeneration) =>
  startedGeneration === currentGeneration;

/**
 * Evict a user's cached trust score immediately.
 * Call this whenever a settlement or expense affecting the user is
 * created/confirmed so the group list reflects the change without
 * waiting for the 20-minute TTL to expire.
 */
export function clearTrustScoreCache(userId) {
  const key = String(userId);
  trustScoreCache.delete(key);
  trustScoreCacheGeneration.set(key, (trustScoreCacheGeneration.get(key) || 0) + 1);
}

export function clearMentorCache(userId) {
  mentorCache.delete(String(userId));
}

export function clearInsightCaches(userIds) {
  for (const userId of new Set(userIds.filter(Boolean).map(String))) {
    clearTrustScoreCache(userId);
    clearMentorCache(userId);
    userTipsCache.delete(String(userId));
  }
}

const round = (value) => Math.round(value * 100) / 100;

const getTrustScoreAdjustments = (report) => ({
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

const getDateInTimeZone = (timeZone, now = new Date()) => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: typeof timeZone === "string" && timeZone.length <= 64 ? timeZone : "UTC",
      year: "numeric", month: "2-digit", day: "2-digit",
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

const fallbackMentorCopy = (score, scoreBand, signalBreakdown, scoreTrend = null, whatIf = null) => {
  let explanation = `Your Trust Score is ${score}/100, placing you in the '${scoreBand}' category.`;
  if (scoreTrend && scoreTrend.delta > 0) {
    explanation += ` Your score is up ${scoreTrend.delta} point${scoreTrend.delta !== 1 ? 's' : ''} since last time — nice work.`;
  } else if (scoreTrend && scoreTrend.delta < 0) {
    explanation += ` Your score dipped ${Math.abs(scoreTrend.delta)} point${Math.abs(scoreTrend.delta) !== 1 ? 's' : ''} since last time — let's get it back up.`;
  } else {
    explanation += ` Your recent group activity shows some areas for potential improvement.`;
  }

  const suggestions = [];
  const repaymentSig = signalBreakdown.find((s) => s.key === "repaymentReliability");
  const contributionSig = signalBreakdown.find((s) => s.key === "contribution");
  const consistencySig = signalBreakdown.find((s) => s.key === "consistency");

  if (repaymentSig && repaymentSig.value < 80) {
    const base = "Pay back what you owe to someone in your group as soon as you can, so your group knows they'll get their money.";
    const suffix =
      whatIf && whatIf.dimension === "repaymentReliability" && whatIf.delta > 0
        ? ` Hitting a faster pace on repayments could push your score to around ${whatIf.projectedScore}.`
        : "";
    suggestions.push(base + suffix);
  } else if (contributionSig && contributionSig.value < 80) {
    const base = "Pay for a few more shared expenses upfront when you can — your group will notice.";
    const suffix =
      whatIf && whatIf.dimension === "contribution" && whatIf.delta > 0
        ? ` Paying upfront for just 15% more expenses could push your score to around ${whatIf.projectedScore}.`
        : "";
    suggestions.push(base + suffix);
  } else {
    suggestions.push("Keep paying people back quickly when you owe them money to maintain a high level of trust.");
  }

  if (consistencySig && consistencySig.value < 60) {
    suggestions.push("Try setting a steady monthly budget for shared bills so everyone knows what to expect.");
  } else {
    suggestions.push("Keep your shared bills steady to make it easy for your group to plan upcoming activities.");
  }

  return {
    explanation,
    suggestions: suggestions.slice(0, 2),
    suggestedCheckIn: "weekly",
  };
};

export const getMentorCopy = async (score, scoreBand, signalBreakdown, observations, signals, primaryFocus, scoreTrend = null, whatIf = null) => {
  return fallbackMentorCopy(score, scoreBand, signalBreakdown, scoreTrend, whatIf);
};

export async function getTrustScoreForUser(userId) {
  const groups = await Group.find({ "members.user": userId }).select("name").lean();
  const groupIds = groups.map((group) => group._id);
  if (groupIds.length === 0) {
    return { status: "not_enough_data", score: null, scoreBand: "N/A" };
  }

  const [expenses, settlements, rejections, acceptedSchedules] = await Promise.all([
    Expense.find({
      group: { $in: groupIds },
      $or: [{ "splits.user": userId }, { paidBy: userId }],
    })
      .select("description amount category group splits splitType paidBy createdAt")
      .lean(),
    Settlement.find({ group: { $in: groupIds }, from: userId })
      .select("status amount group createdAt updatedAt")
      .lean(),
    // The rejected settlement itself is authoritative; score penalties must
    // not depend on the best-effort activity-feed write succeeding.
    Settlement.find({
      group: { $in: groupIds },
      from: userId,
      status: "rejected",
    })
      .select("createdAt updatedAt")
      .lean(),
    SettlementSchedule.find({ group: { $in: groupIds }, from: userId, status: "accepted", active: true })
      .select("dueDate timeZone")
      .lean(),
  ]);
  const overdueSchedules = getOverdueRepaymentSchedules(acceptedSchedules);
  const rejectionEvents = rejections.map((rejection) => ({
    createdAt: rejection.updatedAt || rejection.createdAt,
  }));

  const groupNames = new Map(groups.map((group) => [group._id.toString(), group.name]));
  const personalExpenses = expenses
    .map((expense) => {
      const share = expense.splits.find((split) => split.user.toString() === userId);
      return {
        ...expense,
        personalShare: Number(share?.amount || 0),
        isPaidByUser: expense.paidBy ? expense.paidBy.toString() === userId : false,
        groupName: groupNames.get(expense.group.toString()) || "a group",
      };
    })
    .filter((expense) => expense.personalShare > 0 || expense.isPaidByUser);

  const activeMonths = new Set(personalExpenses.map((expense) => expense.createdAt.toISOString().slice(0, 7)));
  const report = computeMentorReport(settlements, personalExpenses, rejectionEvents, overdueSchedules);
  const adjustments = getTrustScoreAdjustments(report);
  if (personalExpenses.length < 3 || activeMonths.size < 2) {
    return {
      status: "new",
      // A numerical score still requires enough history to be comparable, but
      // event-driven deductions and bonuses must remain visible while history builds.
      score: null,
      scoreBand: "New",
      activity: { expenses: personalExpenses.length, activeMonths: activeMonths.size, settlements: settlements.length, groups: groups.length },
      ...adjustments,
      overdueRepaymentCount: report.signals.overdueRepaymentCount,
      overduePenaltyPoints: report.signals.overduePenaltyPoints,
    };
  }

  return {
    status: "ready",
    score: report.score,
    scoreBand: report.scoreBand,
    scoreBandSummary: report.scoreBandSummary,
    signalBreakdown: report.signalBreakdown,
    ...adjustments,
    overdueRepaymentCount: report.signals.overdueRepaymentCount,
    overduePenaltyPoints: report.signals.overduePenaltyPoints,
  };
}

/**
 * Persist an idempotent Trust Score checkpoint after a financial event or a
 * time-based penalty transition. The score itself is always recomputed from
 * the authoritative financial records; this ledger stores the before/after
 * delta and a human-readable reason, not a second source of truth.
 */
export async function recordTrustScoreSnapshot(userId, { eventId, reason, createdAt = new Date() } = {}) {
  if (!userId || typeof eventId !== "string" || !eventId.trim()) return null;

  const userKey = String(userId);
  const stableEventId = eventId.trim().slice(0, 180);
  const existing = await ScoreHistory.findOne({
    user: userKey,
    eventType: "score_adjustment",
    eventId: stableEventId,
  }).lean();
  if (existing) {
    // A retry may land on a different application instance with its own
    // process-local caches. Invalidate locally even though the ledger row exists.
    clearInsightCaches([userKey]);
    return existing;
  }

  const snapshot = await getTrustScoreForUser(userKey);
  if (snapshot.status !== "ready" || !Number.isFinite(snapshot.score)) return null;

  const latest = await ScoreHistory.findOne({ user: userKey })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const delta = latest ? snapshot.score - latest.score : 0;
  const changeText = delta > 0
    ? `Trust Score increased by ${delta} point${delta === 1 ? "" : "s"}`
    : delta < 0
      ? `Trust Score decreased by ${Math.abs(delta)} point${delta === -1 ? "" : "s"}`
      : "Trust Score unchanged";
  const entryReason = [typeof reason === "string" ? reason.trim() : "", changeText].filter(Boolean).join(" — ");

  try {
    const entry = await ScoreHistory.create({
      user: userKey,
      score: snapshot.score,
      delta,
      reason: entryReason,
      eventType: "score_adjustment",
      eventId: stableEventId,
      createdAt,
    });
    clearInsightCaches([userKey]);
    try {
      const groups = await Group.find({ "members.user": userKey }).select("_id").lean();
      for (const group of groups) {
        getIO()?.to(group._id.toString()).emit("trust_score_updated", { userId: userKey });
      }
    } catch (emitError) {
      console.warn("Trust Score update broadcast failed:", emitError.message);
    }
    return entry;
  } catch (error) {
    // A duplicate means another request/worker already recorded this event.
    if (error?.code === 11000) {
      return ScoreHistory.findOne({
        user: userKey,
        eventType: "score_adjustment",
        eventId: stableEventId,
      }).lean();
    }
    throw error;
  }
}

export async function recordTrustScoreSnapshots(userIds, eventId, reason) {
  const uniqueUserIds = [...new Set((userIds || []).filter(Boolean).map(String))];
  return Promise.all(uniqueUserIds.map((userId) =>
    recordTrustScoreSnapshot(userId, { eventId, reason })
  ));
}

// Rate limiter for trust-score — much higher than /mentor (no Gemini cost),
// generous enough for groups with many members all loaded simultaneously.
const trustScoreRateLimiter = rateLimit({
  windowMs: 60 * 1000,         // 1 minute window
  max: 60,                     // 60 req/min per requesting user
  keyGenerator: (req) => req.user.id,
  store: createRateLimitStore("insights-trust-score"),
  message: { message: "Too many requests, please slow down." },
});

// Fetch every visible leaderboard score in one authorized request. Batch the
// calculations to avoid opening an unbounded number of MongoDB queries at once.
router.get("/trust-score/group/:groupId", protect, requireVerified, trustScoreRateLimiter, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.groupId)) {
      return res.status(400).json({ message: "Invalid group id." });
    }
    const group = await Group.findById(req.params.groupId).select("members").lean();
    if (!group) return res.status(404).json({ message: "Group not found." });
    const memberIds = [...new Set((group.members || []).map((member) => member.user?.toString?.()).filter(Boolean))];
    if (!memberIds.includes(req.user.id)) {
      return res.status(403).json({ message: "You are not a member of this group." });
    }

    const bypassCache = req.query.bypassCache === "true";
    const scores = {};
    const batchSize = 10;
    for (let offset = 0; offset < memberIds.length; offset += batchSize) {
      const batch = memberIds.slice(offset, offset + batchSize);
      const results = await Promise.all(batch.map(async (memberId) => {
        const cacheKey = String(memberId);
        const cached = trustScoreCache.get(cacheKey);
        if (!bypassCache && cached && cached.expiresAt > Date.now()) {
          return [memberId, cached.data];
        }

        try {
          const startedGeneration = trustScoreCacheGeneration.get(cacheKey) || 0;
          const result = await getTrustScoreForUser(memberId);
          const currentGeneration = trustScoreCacheGeneration.get(cacheKey) || 0;
          if (shouldStoreTrustScoreCacheResult(startedGeneration, currentGeneration)) {
            trustScoreCache.set(cacheKey, {
              data: result,
              expiresAt: Date.now() + TRUST_SCORE_CACHE_TTL_MS,
            });
          }
          return [memberId, result];
        } catch (scoreError) {
          console.warn(`Group leaderboard score failed for ${memberId}:`, scoreError.message);
          return [memberId, null];
        }
      }));
      for (const [memberId, score] of results) {
        if (score) scores[memberId] = score;
      }
    }

    return res.json({ scores });
  } catch (error) {
    console.error("Error fetching group Trust Scores:", error);
    return res.status(500).json({ message: "Unable to load group Trust Scores." });
  }
});

router.get("/trust-score/:userId", protect, requireVerified, trustScoreRateLimiter, async (req, res) => {
  try {
    const targetUserId = req.params.userId;

    // Access-control runs on every request, even cache hits.
    // This ensures a user who leaves a shared group loses access immediately
    // rather than seeing stale cached data for up to 20 minutes.
    if (targetUserId !== req.user.id) {
      const sharedGroup = await Group.findOne({
        "members.user": { $all: [req.user.id, targetUserId] }
      });
      if (!sharedGroup) {
        return res.status(403).json({ message: "You do not share any groups with this user." });
      }
    }

    // A caller that just received a financial-event socket update can bypass
    // process-local cache state. This matters when requests are routed across
    // multiple app instances, where another instance cannot evict this Map.
    const bypassCache = req.query.bypassCache === "true";
    const cacheKey = String(targetUserId);
    const cached = trustScoreCache.get(cacheKey);
    if (!bypassCache && cached && cached.expiresAt > Date.now()) {
      return res.json(cached.data);
    }

    // Mutations can invalidate while this request is in-flight, so only store
    // ordinary cacheable reads when the generation remains unchanged.
    const startedGeneration = trustScoreCacheGeneration.get(cacheKey) || 0;
    const result = await getTrustScoreForUser(targetUserId);
    const currentGeneration = trustScoreCacheGeneration.get(cacheKey) || 0;
    if (shouldStoreTrustScoreCacheResult(startedGeneration, currentGeneration)) {
      trustScoreCache.set(cacheKey, {
        data: result,
        expiresAt: Date.now() + TRUST_SCORE_CACHE_TTL_MS,
      });
    }
    return res.json(result);
  } catch (error) {
    console.error("Error fetching user trust score:", error);
    return res.status(500).json({ message: "Unable to load trust score." });
  }
});


const mentorRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 60, // Limit each user to 60 requests per 15 min
  keyGenerator: (req) => req.user.id,
  store: createRateLimitStore("insights-mentor"),
  message: { message: "Daily limit reached for AI mentor. Please try again tomorrow." },
});

router.get("/mentor", protect, requireVerified, mentorRateLimiter, async (req, res) => {
  try {
    const cached = mentorCache.get(req.user.id);
    if (cached && cached.expiresAt > Date.now() && req.query.bypassCache !== "true") return res.json({ ...cached.data, cached: true });

    const groups = await Group.find({ "members.user": req.user.id }).select("name").lean();
    const groupIds = groups.map((group) => group._id);
    if (groupIds.length === 0) {
      const data = { status: "not_enough_data", reason: "Join a group and add a few shared expenses to unlock your mentor report." };
      mentorCache.set(req.user.id, { data, expiresAt: Date.now() + MENTOR_CACHE_TTL_MS });
      return res.json(data);
    }

    const [expenses, settlements, rejections, pendingCommitmentsRaw, historyRecords, acceptedSchedulesRaw] = await Promise.all([
      Expense.find({
        group: { $in: groupIds },
        $or: [ { "splits.user": req.user.id }, { paidBy: req.user.id } ]
      })
        .select("description amount category group splits splitType paidBy createdAt")
        .lean(),
      Settlement.find({ group: { $in: groupIds }, from: req.user.id })
        .select("status amount group createdAt updatedAt")
        .lean(),
      // Read receiver rejections from the payment record, not from a
      // best-effort ActivityLog entry, so score deductions cannot be skipped.
      Settlement.find({ group: { $in: groupIds }, from: req.user.id, status: "rejected" })
        .select("createdAt updatedAt")
        .lean(),
      Settlement.find({
        group: { $in: groupIds },
        status: "pending",
        $or: [{ from: req.user.id }, { to: req.user.id }],
      })
        .populate("from to", "name email upiId")
        .populate("group", "name")
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      ScoreHistory.find({ user: req.user.id })
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      SettlementSchedule.find({ group: { $in: groupIds }, from: req.user.id, status: "accepted", active: true })
        .populate("to", "name")
        .populate("group", "name")
        .sort({ dueDate: 1 })
        .lean(),
    ]);
    const overdueSchedules = getOverdueRepaymentSchedules(acceptedSchedulesRaw);
    const rejectionEvents = rejections.map((rejection) => ({
      createdAt: rejection.updatedAt || rejection.createdAt,
    }));

    const groupNames = new Map(groups.map((group) => [group._id.toString(), group.name]));

    const pendingCommitments = (pendingCommitmentsRaw || []).map((s) => {
      const isPayer = s.from?._id?.toString() === req.user.id;
      const counterpartName = isPayer ? (s.to?.name || "Member") : (s.from?.name || "Member");
      const ageDays = Math.max(0, Math.round((Date.now() - new Date(s.createdAt).getTime()) / (1000 * 60 * 60 * 24)));
      const isOverdue = ageDays >= 3;
      return {
        id: s._id.toString(),
        amount: s.amount,
        groupName: s.group?.name || "Group",
        counterpartName,
        direction: isPayer ? "outgoing" : "incoming",
        status: s.status,
        ageDays,
        isOverdue,
        dueDate: s.dueDate || new Date(new Date(s.createdAt).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        createdAt: s.createdAt,
      };
    });

    pendingCommitments.push(...overdueSchedules.map((schedule) => ({
      id: schedule._id.toString(),
      amount: schedule.amount,
      groupName: schedule.group?.name || "Group",
      counterpartName: schedule.to?.name || "Member",
      direction: "outgoing",
      status: "overdue",
      ageDays: Math.max(0, Math.round((Date.now() - new Date(schedule.dueDate).getTime()) / 86400000)),
      isOverdue: true,
      dueDate: schedule.dueDate,
      createdAt: schedule.createdAt,
    })));
    const recentHistory = (historyRecords || []).map((h) => ({
      id: h._id.toString(),
      score: h.score,
      delta: h.delta || 0,
      reason: h.reason || (h.delta > 0 ? "Repayment confirmed on time" : h.delta < 0 ? "Pending payment delay" : "Baseline score snapshot"),
      createdAt: h.createdAt,
    }));
    const personalExpenses = expenses.map((expense) => {
      const share = expense.splits.find((split) => split.user.toString() === req.user.id);
      return {
        ...expense,
        personalShare: Number(share?.amount || 0),
        isPaidByUser: expense.paidBy ? expense.paidBy.toString() === req.user.id : false,
        groupName: groupNames.get(expense.group.toString()) || "a group"
      };
    }).filter((expense) => expense.personalShare > 0 || expense.isPaidByUser);

    const activeMonths = new Set(personalExpenses.map((expense) => expense.createdAt.toISOString().slice(0, 7)));
    const report = computeMentorReport(settlements, personalExpenses, rejectionEvents, overdueSchedules);
    const adjustments = getTrustScoreAdjustments(report);
    if (personalExpenses.length < 3 || activeMonths.size < 2) {
      const data = {
        status: "new",
        score: null,
        scoreBand: "New",
        scoreBandSummary: "Your score will appear once there is enough shared activity for a fair comparison.",
        explanation: "Build a fair score by taking part in three shared expenses across at least two different months.",
        suggestions: [
          "Add or join shared expenses until you reach 3 total activities.",
          "Stay active in one more month so your score reflects a real pattern."
        ],
        observations: [],
        signalBreakdown: [],
        ...adjustments,
        overdueRepaymentCount: report.signals.overdueRepaymentCount,
        overduePenaltyPoints: report.signals.overduePenaltyPoints,
        activity: {
          expenses: personalExpenses.length,
          activeMonths: activeMonths.size,
          settlements: settlements.length,
          groups: groups.length,
          neededExpenses: Math.max(0, 3 - personalExpenses.length),
          neededMonths: Math.max(0, 2 - activeMonths.size),
        },
        pendingCommitments,
        recentHistory,
        generatedAt: new Date().toISOString(),
        cached: false,
      };
      mentorCache.set(req.user.id, { data, expiresAt: Date.now() + MENTOR_CACHE_TTL_MS });
      return res.json(data);
    }

    const totalPersonalShare = personalExpenses.reduce((sum, e) => sum + e.personalShare, 0);
    const totalFrontedAmount = personalExpenses.filter(e => e.isPaidByUser).reduce((sum, e) => sum + e.amount, 0);
    
    const observations = [];
    
    // 1. Buying Power & Generosity
    if (totalFrontedAmount > totalPersonalShare * 1.5) {
      observations.push(`You have strong buying power and generosity: you've fronted ₹${round(totalFrontedAmount).toLocaleString("en-IN")} for group expenses, which is significantly higher than your personal share of ₹${round(totalPersonalShare).toLocaleString("en-IN")}.`);
    } else if (totalFrontedAmount > 0) {
      observations.push(`You've paid ₹${round(totalFrontedAmount).toLocaleString("en-IN")} upfront for group expenses so far, while your personal share was ₹${round(totalPersonalShare).toLocaleString("en-IN")}.`);
    }

    // 2. Promptness
    if (report.signals.averageInitiativeHours !== undefined && report.signals.averageInitiativeHours > 0) {
      const avgHours = report.signals.averageInitiativeHours;
      if (avgHours <= 24) {
        observations.push(`Excellent promptness on your own debts: On average, for expenses where someone else paid for you, you initiate settlements to pay them back within ${avgHours} hours.`);
      } else {
        const days = Math.round(avgHours / 24);
        observations.push(`On average, for expenses where someone else paid for you (your own debts), it takes you about ${days} days to initiate settlements to pay them back.`);
      }
    }

    // 3. Reliability
    if (report.signals.overdueRepaymentCount > 0) {
      observations.push(`${report.signals.overdueRepaymentCount} accepted repayment(s) are overdue. Your Trust Score includes a ${report.signals.overduePenaltyPoints}-point missed-deadline deduction until you record the payment as sent.`);
    }
    const rejectionsCount = report.signals.rejectionsCount || 0;
    const totalSettlements = report.signals.totalSettlements || 0;
    if (totalSettlements > 0) {
      if (rejectionsCount === 0) {
        observations.push(`Perfect reliability: Out of ${totalSettlements} settlements you initiated, none were flagged or rejected by receivers.`);
      } else {
        observations.push(`Reliability notice: Out of ${totalSettlements} settlements you initiated, ${rejectionsCount} were rejected by the receiver.`);
      }
    }

    // --- Score History & Trend ---
    // Save a new score entry (fire-and-forget; don't let DB errors break the response)
    let scoreTrend = null;
    try {
      const latestEntry = historyRecords && historyRecords.length > 0 ? historyRecords[0] : null;
      if (latestEntry) {
        const daysAgo = Math.max(0, Math.round((Date.now() - new Date(latestEntry.createdAt).getTime()) / (1000 * 60 * 60 * 24)));
        // Event-driven checkpoints already store the actual delta. When the live
        // calculation matches that checkpoint, keep its movement visible rather
        // than replacing the trend with a misleading 0-point difference.
        const scoreMatchesLatest = Number(latestEntry.score) === report.score;
        const storedDelta = Number.isFinite(Number(latestEntry.delta)) ? Number(latestEntry.delta) : 0;
        const delta = scoreMatchesLatest && latestEntry.eventType === "score_adjustment"
          ? storedDelta
          : report.score - latestEntry.score;
        const previousScore = scoreMatchesLatest && latestEntry.eventType === "score_adjustment"
          ? report.score - delta
          : latestEntry.score;
        scoreTrend = {
          delta,
          previousScore,
          daysAgo,
        };

        // Only insert if score changed or > 7 days passed since last checkpoint.
        if (latestEntry.score !== report.score || daysAgo >= 7) {
          const penalties = report.signalBreakdown
            .filter((signal) => Number(signal.penaltyApplied) > 0)
            .map((signal) => `${signal.label} (-${signal.penaltyApplied} pts)`);
          const bonuses = report.signalBreakdown
            .filter((signal) => Number(signal.bonusApplied) > 0)
            .map((signal) => `${signal.label} (+${signal.bonusApplied} pts)`);
          const reason = delta > 0
            ? `Trust Score improved by +${delta} pt${delta !== 1 ? "s" : ""}${bonuses.length ? `: ${bonuses.join(", ")}` : " through improved repayment and contribution activity"}`
            : delta < 0
              ? `Trust Score decreased by ${Math.abs(delta)} pt${delta !== -1 ? "s" : ""}${penalties.length ? `: ${penalties.join(", ")}` : " due to changes in recent repayment activity"}`
              : "Weekly Trust Score verification";

          const eventType = delta !== 0 ? "score_adjustment" : "weekly_snapshot";
          // Concurrent refreshes seeing the same previous score use the same
          // event key; sequential changes have a new previous-entry identity.
          const eventId = eventType === "weekly_snapshot"
            ? `weekly_snapshot:${getIsoWeekKey(new Date())}`
            : `score_adjustment:${latestEntry._id}:${report.score}`;

          const newlyCreated = await ScoreHistory.create({
            user: req.user.id,
            score: report.score,
            delta,
            reason,
            eventType,
            eventId,
            createdAt: new Date(),
          });

          recentHistory.unshift({
            id: newlyCreated._id.toString(),
            score: newlyCreated.score,
            delta: newlyCreated.delta,
            reason: newlyCreated.reason,
            createdAt: newlyCreated.createdAt,
          });
        }
      } else {
        const baseline = await ScoreHistory.create({
          user: req.user.id,
          score: report.score,
          delta: 0,
          reason: "Initial baseline score recorded",
          eventType: "initial_baseline",
          eventId: "initial_baseline",
          createdAt: new Date(),
        });
        recentHistory.unshift({
          id: baseline._id.toString(),
          score: baseline.score,
          delta: 0,
          reason: baseline.reason,
          createdAt: baseline.createdAt,
        });
      }
    } catch (histErr) {
      console.warn("ScoreHistory write failed (non-fatal):", histErr.message);
    }

    // --- What-If Projection ---
    // Identify the weakest qualifying dimension (lowest value, excluding reliabilityIncidents)
    const qualifyingBreakdown = report.signalBreakdown.filter(s => s.key !== "reliabilityIncidents");
    const weakestEntry = qualifyingBreakdown.reduce((min, s) => (!min || s.value < min.value) ? s : min, null);
    const whatIf = weakestEntry
      ? computeWhatIfProjection(settlements, personalExpenses, rejections, weakestEntry.key, report.score, overdueSchedules)
      : null;

    // --- Why Facts ---
    // Keep explanatory confirmation rates aligned with the score calculation:
    // cancelled and rejected attempts are not repayment-reliability activity.
    const eligibleSettlements = settlements.filter(
      (settlement) => !["cancelled", "rejected"].includes(settlement.status),
    );
    const pendingSettlementsCount = eligibleSettlements.filter((s) => s.status === "pending").length;
    const confirmedSettlementsCount = eligibleSettlements.filter(
      (s) => !s.status || s.status === "confirmed",
    ).length;
    const totalSettlementsForWhy = eligibleSettlements.length;
    const onTimePercent = totalSettlementsForWhy > 0
      ? Math.round((confirmedSettlementsCount / totalSettlementsForWhy) * 100)
      : null;
    const activeMonthsCountForWhy = new Set(personalExpenses.map(e => e.createdAt.toISOString().slice(0, 7))).size;
    const paidByUserCount = personalExpenses.filter(e => e.isPaidByUser).length;
    const contributionRatio = personalExpenses.length > 0
      ? Math.round((paidByUserCount / personalExpenses.length) * 100)
      : 0;
    const rejectionsCountForWhy = rejections.length;

    const whyFacts = [];
    // Pending settlements — only show if > 0 (a zero is not a meaningful fact)
    if (pendingSettlementsCount > 0) {
      whyFacts.push({
        icon: "pending",
        sentiment: "warning",
        text: `${pendingSettlementsCount} pending payment${pendingSettlementsCount !== 1 ? 's' : ''} still to be confirmed`,
      });
    }
    // On-time repayments — show if we have settlement history
    if (onTimePercent !== null && totalSettlementsForWhy >= 2) {
      whyFacts.push({
        icon: onTimePercent >= 80 ? "check_circle" : "warning",
        sentiment: onTimePercent >= 80 ? "good" : "warning",
        text: `${onTimePercent}% of your repayment requests were confirmed by the receiver`,
      });
    }
    // Upfront contribution — show if >= 3 expenses
    if (personalExpenses.length >= 3) {
      whyFacts.push({
        icon: contributionRatio >= 30 ? "payments" : "account_balance_wallet",
        sentiment: contributionRatio >= 30 ? "good" : "neutral",
        text: `You paid upfront for ${contributionRatio}% of shared expenses`,
      });
    }
    // Rejections — only show if any exist
    if (rejectionsCountForWhy > 0) {
      whyFacts.push({
        icon: "cancel",
        sentiment: "warning",
        text: `${rejectionsCountForWhy} payment${rejectionsCountForWhy !== 1 ? 's' : ''} you claimed ${rejectionsCountForWhy !== 1 ? 'were' : 'was'} disputed by the receiver`,
      });
    }
    // Activity duration
    if (activeMonthsCountForWhy >= 1) {
      whyFacts.push({
        icon: "calendar_month",
        sentiment: "neutral",
        text: `Active in ${activeMonthsCountForWhy} month${activeMonthsCountForWhy !== 1 ? 's' : ''} of group expenses`,
      });
    }

    // --- Next Target ---
    // Target score: whichever is closer — +20 from current, or the next score-band boundary.
    // Score bands: <40 At Risk, 40-59 Needs Attention, 60-79 Good, 80-99 Excellent, 100 perfect.
    // "Next boundary" is the lowest band threshold strictly above the current score.
    const BAND_THRESHOLDS = [40, 60, 80, 100]; // the score you need to reach each next band
    const currentScoreForTarget = report.score;
    const nextBoundary = BAND_THRESHOLDS.find(t => t > currentScoreForTarget) ?? 100;
    const plusTwenty = Math.min(100, currentScoreForTarget + 20);
    // Pick whichever target is lower (closer / more achievable), but never below current
    const targetScore = Math.min(nextBoundary, plusTwenty);

    const nextTargetActions = [];
    if (currentScoreForTarget < 100) {
      // Action 1: clear pending payments (only if there are some)
      if (pendingSettlementsCount > 0) {
        nextTargetActions.push(`Pay back your ${pendingSettlementsCount} pending debt${pendingSettlementsCount !== 1 ? 's' : ''}`);
      }
      // Action 2: improve on-time rate (only if it's below 100%)
      if (onTimePercent !== null && onTimePercent < 100) {
        nextTargetActions.push("Keep your payments confirmed on time going forward");
      }
      // Action 3: front more group costs (only if contribution ratio is below 40%)
      if (personalExpenses.length >= 3 && contributionRatio < 40) {
        nextTargetActions.push("Pay upfront for a few more shared group costs");
      }
    }

    const nextTarget = nextTargetActions.length > 0 && currentScoreForTarget < 100
      ? { targetScore, actions: nextTargetActions.slice(0, 3) }
      : null; // hide entirely if no meaningful actions or already at 100

    const mentor = await getMentorCopy(
      report.score, report.scoreBand, report.signalBreakdown,
      observations, report.signals, report.primaryFocus,
      scoreTrend, whatIf
    );
    const data = {
      status: "ready",
      score: report.score,
      scoreBand: report.scoreBand,
      scoreBandSummary: report.scoreBandSummary,
      overdueRepaymentCount: report.signals.overdueRepaymentCount,
      overduePenaltyPoints: report.signals.overduePenaltyPoints,
      signalBreakdown: report.signalBreakdown,
      observations,
      ...mentor,
      scoreTrend,
      whatIf,
      whyFacts,
      nextTarget,
      pendingCommitments,
      recentHistory: recentHistory.slice(0, 10),
      settlementNote: settlements.length === 0 ? "Settlement-based insights will improve once you've completed a payment." : null,
      generatedAt: new Date().toISOString(),
      cached: false,
    };
    mentorCache.set(req.user.id, { data, expiresAt: Date.now() + MENTOR_CACHE_TTL_MS });
    return res.json(data);
  } catch (error) {
    console.error("Error generating financial mentor insight:", error);
    return res.status(500).json({ message: "Unable to generate your financial mentor report right now." });
  }
});

// ── Financial tips cache & fallback ──────────────────────────────────────────
const userTipsCache = new Map();

// Load verified fact bank
let rawFinanceFacts = [];
try {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const factsPath = path.resolve(currentDir, "../data/financeFacts.json");
  rawFinanceFacts = JSON.parse(fs.readFileSync(factsPath, "utf-8"));
} catch (e) {
  try {
    const fallbackPath = path.resolve(process.cwd(), "src/data/financeFacts.json");
    rawFinanceFacts = JSON.parse(fs.readFileSync(fallbackPath, "utf-8"));
  } catch (_err2) {
    console.warn("Could not load financeFacts.json:", e.message);
  }
}

// Facts indexed by topic where verified_on is non-empty
const verifiedFactsByTopic = {};
rawFinanceFacts.forEach((fact) => {
  if (fact.verified_on && fact.verified_on.trim() !== "") {
    if (!verifiedFactsByTopic[fact.topic]) verifiedFactsByTopic[fact.topic] = [];
    verifiedFactsByTopic[fact.topic].push(fact.text);
  }
});

const TIP_CATEGORIES = ["BUDGETING", "INVESTING", "DEBT", "INDIA_FINANCE", "GROUP_HABITS"];
const EXPENSE_CATEGORIES_ENUM = Expense.schema.path("category").enumValues;

const FALLBACK_FINANCIAL_TIPS = [
  {
    category: 'BUDGETING',
    emoji: '💡',
    headline: 'The 50 30 20 Rule',
    explanation: 'The 50 30 20 framework is a common rule of thumb allocating 50 for needs, 30 for wants, and 20 for savings out of every 100 in income.',
    isGeneric: true,
  },
  {
    category: 'INVESTING',
    emoji: '📈',
    headline: 'Systematic Investment Plan',
    explanation: 'A Systematic Investment Plan allows investing a fixed amount regularly into mutual funds to accumulate compounding returns over time.',
    isGeneric: true,
    disclaimer: 'Note: This is educational material, not financial advice.',
  },
  {
    category: 'DEBT',
    emoji: '💳',
    headline: 'Full Credit Card Payment',
    explanation: 'Paying credit card balances in full before the monthly deadline prevents interest charges from accumulating on your account.',
    isGeneric: true,
  },
  {
    category: 'INDIA_FINANCE',
    emoji: '🏦',
    headline: 'Public Provident Fund',
    explanation: 'Public Provident Fund is a long term government backed savings scheme that accumulates compound interest over a 15 year period.',
    isGeneric: true,
  },
  {
    category: 'GROUP_HABITS',
    emoji: '🤝',
    headline: 'Prompt Expense Logging',
    explanation: 'Adding shared bills immediately after they occur maintains accurate record keeping and prevents payment discrepancies.',
    isGeneric: true,
  },
  {
    category: 'BUDGETING',
    emoji: '💡',
    headline: 'Daily Expense Tracking',
    explanation: 'Tracking spending of ₹100 a day adds up to ₹36,500 in a 365-day year.',
    isGeneric: true,
  },
  {
    category: 'BUDGETING',
    emoji: '💡',
    headline: 'Emergency Savings Buffer',
    explanation: 'Maintaining 3 to 6 months of essential living expenses in liquid savings is commonly suggested as a buffer against unexpected expenses.',
    isGeneric: true,
  },
  {
    category: 'DEBT',
    emoji: '💳',
    headline: 'CIBIL Credit Score Range',
    explanation: 'CIBIL credit scores range from 300 to 900. Maintaining a high score indicates responsible credit management to lenders.',
    isGeneric: true,
  },
  {
    category: 'INDIA_FINANCE',
    emoji: '🏦',
    headline: 'Unified Payments Interface',
    explanation: 'Unified Payments Interface enables instant bank to bank money transfers using virtual payment addresses without sharing account details.',
    isGeneric: true,
  },
  {
    category: 'GROUP_HABITS',
    emoji: '🤝',
    headline: 'Equal Split Transparency',
    explanation: 'Dividing shared bills equally among participants establishes clear upfront agreement on personal repayment obligations.',
    isGeneric: true,
  },
];

function calculateJSInputFigures(totalSpending90Days, activeMonthsCount) {
  const monthlySipBase = 500;
  const sipYears = 5;
  const sipMonths = 60;
  const i = 0.01;
  const sipFutureValue5Yr = Math.round(monthlySipBase * (((Math.pow(1 + i, sipMonths) - 1) / i) * (1 + i)));
  const avgMonthlySpendingRupees = activeMonthsCount > 0 ? Math.round(totalSpending90Days / activeMonthsCount) : null;

  return {
    monthlySipBase,
    sipYears,
    sipMonths,
    sipFutureValue5Yr,
    assumedAnnualReturnPercent: 12,
    sipLabel: "illustration only, not a prediction",
    avgMonthlySpendingRupees,
  };
}

function extractNumbersFromString(text) {
  const matches = text.match(/\b\d+(?:,\d+)*(?:\.\d+)?\b/g) || [];
  return matches.map((m) => Math.round(Math.abs(Number(m.replace(/,/g, "")))));
}

const tipsRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user.id,
  store: createRateLimitStore("insights-tips"),
  message: { message: "Too many financial tips requests. Please slow down." },
});

router.get("/tips", protect, requireVerified, tipsRateLimiter, async (req, res) => {
  try {
    const isDev = process.env.NODE_ENV === "development";
    const cacheKey = String(req.user.id);
    const cached = userTipsCache.get(cacheKey);

    if (cached && cached.expiresAt > Date.now() && (req.query.bypassCache !== "true" || !isDev)) {
      return res.json({ ...cached.data, cached: true });
    }

    const profile = await UserFinancialProfile.findOne({ user: req.user.id }).select("consentToUseForMentor").lean();
    const consentGranted = Boolean(profile && profile.consentToUseForMentor === true);

    if (!consentGranted) {
      const payload = { tips: FALLBACK_FINANCIAL_TIPS, isGeneric: true, fallbackUsed: true, consentRequired: true };
      userTipsCache.set(cacheKey, { data: payload, expiresAt: Date.now() + 60 * 60 * 1000 });
      return res.json({ ...payload, cached: false });
    }

    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const groups = await Group.find({ "members.user": req.user.id }).select("_id").lean();
    const groupIds = groups.map((g) => g._id);

    const [expenses, settlements, trustScoreObj, summary] = await Promise.all([
      Expense.find({ group: { $in: groupIds }, createdAt: { $gte: ninetyDaysAgo }, "splits.user": req.user.id })
        .select("description amount category group splits splitType paidBy createdAt")
        .lean(),
      Settlement.find({ group: { $in: groupIds }, status: "pending", $or: [{ from: req.user.id }, { to: req.user.id }] })
        .select("_id")
        .lean(),
      getTrustScoreForUser(req.user.id),
      getUserFinancialSummary(req.user.id).catch(() => null),
    ]);

    const netBalance = summary && summary.totalGroups > 0 ? summary.netBalance : null;

    const categoryTotals = {};
    let totalSpending90Days = 0;
    const activeMonthsSet = new Set();

    expenses.forEach((exp) => {
      const mySplit = exp.splits?.find((s) => s.user?.toString() === req.user.id.toString());
      const amt = Number(mySplit?.amount || 0);
      if (amt > 0) {
        let cat = (exp.category || "other").toLowerCase();
        if (!EXPENSE_CATEGORIES_ENUM.includes(cat)) cat = "other";
        categoryTotals[cat] = (categoryTotals[cat] || 0) + amt;
        totalSpending90Days += amt;
        activeMonthsSet.add(exp.createdAt.toISOString().slice(0, 7));
      }
    });

    const monthsOfData = activeMonthsSet.size;

    if (expenses.length < 3 || monthsOfData < 2) {
      const payload = { tips: FALLBACK_FINANCIAL_TIPS, isGeneric: true, fallbackUsed: true };
      userTipsCache.set(cacheKey, { data: payload, expiresAt: Date.now() + 60 * 60 * 1000 });
      return res.json({ ...payload, cached: false });
    }

    const uniqueCategoryCount = Object.keys(categoryTotals).length;
    const topCatPair = uniqueCategoryCount > 1
      ? Object.entries(categoryTotals)
          .filter(([cat]) => cat !== "other" && EXPENSE_CATEGORIES_ENUM.includes(cat))
          .sort((a, b) => b[1] - a[1])[0]
      : null;
    const topCategoryName = topCatPair ? topCatPair[0] : null;

    const dataSnapshot = {};
    if (topCategoryName) {
      dataSnapshot.topCategoryName = topCategoryName;
      dataSnapshot.topCategorySharePercent = Math.round((topCatPair[1] / totalSpending90Days) * 100);
    }
    if (netBalance !== null) dataSnapshot.netBalanceRupees = netBalance;
    dataSnapshot.pendingSettlementsCount = settlements.length;
    dataSnapshot.monthsOfData = monthsOfData;
    if (trustScoreObj && typeof trustScoreObj.score === "number") {
      dataSnapshot.trustScore = trustScoreObj.score;
      dataSnapshot.trustScoreBand = trustScoreObj.scoreBand;
    }

    const calculatedInputs = calculateJSInputFigures(totalSpending90Days, monthsOfData);

    const allowedNumbers = new Set([
      50, 30, 20,
      ...Object.values(dataSnapshot).filter((v) => typeof v === "number").map((v) => Math.round(Math.abs(v))),
      ...Object.values(calculatedInputs).filter((v) => typeof v === "number").map((v) => Math.round(Math.abs(v))),
    ]);

    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.GEMINI_MODEL_LITE || "gemini-3.1-flash-lite";

    const callGeminiWithGuard = async (isRetry = false) => {
      const isNegativeBalanceOrAtRisk = (dataSnapshot.netBalanceRupees !== undefined && dataSnapshot.netBalanceRupees < 0) || dataSnapshot.trustScoreBand === "At Risk";

      const prompt = `Data Snapshot (User's share of group spending):
${JSON.stringify(dataSnapshot, null, 2)}

Calculated Inputs:
${JSON.stringify(calculatedInputs, null, 2)}

INSTRUCTIONS:
Generate 10 concise tips for user group spending habits.
RULES:
1. Figures cover the user's share of group expenses only. Use "group spending" wording, never "your total spending".
2. At least 3 tips MUST reference at least one exact number from Data Snapshot or Calculated Inputs. The rest must be fact-based education with NO numbers.
3. DO NOT invent any numbers, statistics, percentages, or interest rates not listed above.
4. The SIP figure ₹${calculatedInputs.sipFutureValue5Yr} applies ONLY to a standalone monthly amount of ₹500 (monthlySipBase) over 5 years at an assumed 12% yearly return. Present it as a standalone example illustration. NEVER connect or link it to the user's own spending, net balance, or any other user figures.
5. DO NOT use superlatives or absolute guarantees (such as "best way", "always", "guaranteed", "will improve").
6. ${isNegativeBalanceOrAtRisk ? "Since the user has a negative net balance or an 'At Risk' trust score band, DO NOT generate any tips in the INVESTING category. Suggest settling group dues and managing debts first instead." : "Focus on balanced budgeting, habits, and prudent planning."}
7. DO NOT mention specific commercial apps or products.
8. Categories MUST be one of: BUDGETING, INVESTING, DEBT, INDIA_FINANCE, GROUP_HABITS.`;

      const requestBody = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: isRetry ? 0.5 : 0.2,
          maxOutputTokens: 2048,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: "application/json",
          responseSchema: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                category: {
                  type: "STRING",
                  enum: TIP_CATEGORIES,
                },
                emoji: { type: "STRING" },
                headline: { type: "STRING" },
                explanation: { type: "STRING" },
              },
              required: ["category", "emoji", "headline", "explanation"],
            },
          },
        },
      };

      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errBody = await response.text();
        console.error(`Gemini API error (HTTP ${response.status}):`, errBody);
        const httpErr = new Error(`Gemini HTTP ${response.status}`);
        httpErr.isHttpError = true;
        throw httpErr;
      }

      const json = await response.json();
      const candidate = json?.candidates?.[0];

      if (!candidate || candidate.finishReason !== "STOP") {
        console.warn(`Gemini finished with non-STOP reason: ${candidate?.finishReason}`);
      }

      let rawText = candidate?.content?.parts?.[0]?.text ?? "";
      rawText = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();

      let rawTips;
      try {
        rawTips = JSON.parse(rawText);
      } catch (parseErr) {
        console.error("JSON parsing error on Gemini response:", parseErr.message, "Raw text:", rawText);
        return { tips: [], droppedLogs: [`JSON parse error: ${parseErr.message}`] };
      }

      if (!Array.isArray(rawTips)) {
        return { tips: [], droppedLogs: ["Returned JSON is not an array"] };
      }

      const survivingTips = [];
      const droppedLogs = [];
      const usedFactTextsPerResponse = new Set();
      const sipFV = calculatedInputs.sipFutureValue5Yr;

      for (let idx = 0; idx < rawTips.length; idx++) {
        const tip = rawTips[idx];

        if (!TIP_CATEGORIES.includes(tip.category)) {
          droppedLogs.push(`Tip ${idx + 1} dropped: Invalid category "${tip.category}"`);
          continue;
        }

        const textNumbers = extractNumbersFromString(`${tip.headline} ${tip.explanation}`);
        const unallowedNums = textNumbers.filter((num) => !allowedNumbers.has(num));

        if (unallowedNums.length > 0) {
          droppedLogs.push(
            `Tip ${idx + 1} (${tip.headline}) dropped: Contains unallowed number(s) [${unallowedNums.join(", ")}]. Text numbers: [${textNumbers.join(", ")}]. Allowed: [${Array.from(allowedNumbers).join(", ")}]`
          );
          continue;
        }

        if (textNumbers.includes(sipFV)) {
          const allowedSipNumbers = new Set([500, 5, 60, 12, sipFV]);
          const invalidSipNums = textNumbers.filter((num) => !allowedSipNumbers.has(num));
          if (invalidSipNums.length > 0) {
            droppedLogs.push(
              `Tip ${idx + 1} (${tip.headline}) dropped: SIP illustration connected to unallowed number(s) [${invalidSipNums.join(", ")}]. Allowed SIP numbers: [500, 5, 60, 12, ${sipFV}]`
            );
            continue;
          }
        }

        const topicFacts = verifiedFactsByTopic[tip.category] || [];
        let chosenFactText = null;

        for (const factStr of topicFacts) {
          if (!usedFactTextsPerResponse.has(factStr)) {
            chosenFactText = factStr;
            usedFactTextsPerResponse.add(factStr);
            break;
          }
        }

        survivingTips.push({
          category: tip.category,
          emoji: tip.emoji,
          headline: tip.headline,
          explanation: tip.explanation,
          factText: chosenFactText,
          isGeneric: false,
          disclaimer: tip.category === "INVESTING" ? "Note: This is educational material, not financial advice." : null,
          numbersUsed: textNumbers,
        });
      }

      return { tips: survivingTips, droppedLogs };
    };

    let result = null;
    let isHttpErrorOccurred = false;

    try {
      result = await callGeminiWithGuard(false);
    } catch (err) {
      console.error("First Gemini attempt error:", err.message);
      if (err.isHttpError) isHttpErrorOccurred = true;
    }

    if (!isHttpErrorOccurred && (!result || result.tips.length < 6)) {
      try {
        result = await callGeminiWithGuard(true);
      } catch (err) {
        console.error("Retry Gemini attempt error:", err.message);
      }
    }

    if (!result || result.tips.length < 6) {
      const payload = { tips: FALLBACK_FINANCIAL_TIPS, isGeneric: true, fallbackUsed: true };
      userTipsCache.set(cacheKey, { data: payload, expiresAt: Date.now() + 5 * 60 * 1000 });
      return res.json({ ...payload, cached: false, droppedLogs: result?.droppedLogs || [] });
    }

    const payload = { tips: result.tips.slice(0, 10), isGeneric: false, fallbackUsed: false, topCategoryName };
    userTipsCache.set(cacheKey, { data: payload, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
    return res.json({ ...payload, cached: false, droppedLogs: result.droppedLogs });

  } catch (err) {
    console.error("Error in /insights/tips route:", err);
    const payload = { tips: FALLBACK_FINANCIAL_TIPS, isGeneric: true, fallbackUsed: true };
    return res.json({ ...payload, cached: false });
  }
});

export default router;
