import express from 'express';
import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import { createRateLimitStore } from '../config/rateLimitStore.js';
import Expense from '../models/Expense.js';
import User from '../models/User.js';
import Group from '../models/Group.js';
import Settlement from '../models/Settlement.js';
import SettlementSchedule from '../models/SettlementSchedule.js';
import ActivityLog from '../models/ActivityLog.js';
import { newGroupActivity, publishGroupActivity, syncPendingActivity } from '../services/groupActivity.js';
import protect from '../middleware/auth.js';
import { canExploreGroup, verificationRequired } from '../middleware/requireVerified.js';
import { emitToGroupMembers } from '../socket.js';
import { reserveGroupMutation, releaseGroupMutation } from '../utils/groupMutation.js';
import { normalizeExpenseInput } from '../utils/expenseInput.js';

const router = express.Router();
const hasUnverifiedSplitMember = (splits, actor) => User.exists({
  _id: { $in: splits.map(split => split.user), $ne: actor }, isEmailVerified: { $ne: true },
});
const unverifiedSplit = { message: "All split members must verify their email before they can be included in an expense." };

router.use(protect);


const requireExpenseDescription = (req, res, next) => {
  if (typeof req.body?.description !== "string" || !req.body.description.trim()) {
    return res.status(400).json({ message: "Expense description is required" });
  }
  next();
};

const hasProtectedFinancialHistory = async (expense) => {
  const legacySourceGuard = () => ({
    sourceExpenseIds: { $exists: false },
    $or: [
      { createdAt: { $gte: expense.createdAt } },
      { createdAt: { $exists: false } },
    ],
  });
  const [hasSettlement, hasActiveSchedule] = await Promise.all([
    Settlement.exists({
      group: expense.group,
      $and: [
        {
          $or: [
            { status: { $in: ["pending", "confirmed"] } },
            { status: { $exists: false } },
          ],
        },
        {
          $or: [
            { sourceExpenseIds: expense._id },
            legacySourceGuard(),
          ],
        },
      ],
    }),
    SettlementSchedule.exists({
      group: expense.group,
      active: true,
      $or: [
        { sourceExpenseIds: expense._id },
        legacySourceGuard(),
      ],
    }),
  ]);
  return Boolean(hasSettlement || hasActiveSchedule);
};

const expenseCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => req.user.id,
  store: createRateLimitStore("expenses-create"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many expenses created. Please try again in 15 minutes." },
});

// ─────────────────────────────────────────────────────────────────────────────
// ADD EXPENSE
router.post("/", expenseCreateLimiter, requireExpenseDescription, async (req, res) => {
  const body = req.body || {};
  const targetGroupId = body.groupId || body.group;
  let reservedGroupId = null;
  let reservedMutationToken = null;

  try {
    const rawIdempotencyKey = req.get("Idempotency-Key");
    const idempotencyKey = typeof rawIdempotencyKey === "string"
      ? rawIdempotencyKey.trim()
      : null;
    if (idempotencyKey && !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
      return res.status(400).json({ message: "Invalid expense idempotency key" });
    }

    if (!mongoose.isValidObjectId(targetGroupId)) {
      return res.status(400).json({ message: "A valid group is required" });
    }

    const reservation = await reserveGroupMutation(targetGroupId, req.user.id);
    if (!reservation) {
      const existingGroup = await Group.findById(targetGroupId).select(
        "isDeleting membershipMutation financialMutationId members.user",
      );
      if (!existingGroup) {
        return res.status(404).json({ message: "Group not found" });
      }
      if (existingGroup.isDeleting) {
        return res.status(409).json({ message: "This group is being deleted and can no longer accept expenses" });
      }
      if (existingGroup.membershipMutation || existingGroup.financialMutationId) {
        return res.status(409).json({ message: "This group is being updated. Please try again in a moment." });
      }
      return res.status(403).json({ message: "You are not a member of this group" });
    }

    const { group } = reservation;
    reservedGroupId = group._id;
    reservedMutationToken = reservation.token;
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);

    const existingExpense = idempotencyKey && await Expense.findOne({
      createdBy: req.user.id,
      idempotencyKey,
    }).select("_id idempotencyHash");
    // A replay still requires group access. The saved hash verifies the original
    // split even if group membership has changed since the expense was saved.
    const normalized = normalizeExpenseInput(body, group, req.user.id, Boolean(existingExpense));
    if (!normalized.ok) {
      await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.status(normalized.status).json({ message: normalized.message });
    }
    if (!existingExpense && await hasUnverifiedSplitMember(normalized.value.splits, req.user.id)) {
      await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.status(400).json(unverifiedSplit);
    }
    const {
      description,
      totalPaise,
      paidBy,
      splits: finalSplits,
      splitType,
      category,
    } = normalized.value;

    const hashExpenseRequest = (splits) => createHash("sha256").update(JSON.stringify({
        groupId: targetGroupId.toString(),
        createdBy: req.user.id,
        description,
        amountPaise: totalPaise,
        paidBy: paidBy.toString(),
        splitType,
        category,
        splits: splits
          .map(split => ({
            user: split.user.toString(),
            amountPaise: Math.round(split.amount * 100),
          }))
          .sort((a, b) => a.user.localeCompare(b.user)),
      })).digest("hex");
    const idempotencyHash = idempotencyKey ? hashExpenseRequest(finalSplits) : null;

    const respondWithExistingExpense = async (existingExpense) => {
      // Older equal splits assigned all leftover paise to the first member.
      const remainder = totalPaise % finalSplits.length;
      const legacyHash = splitType === "equal" && remainder > 1 && hashExpenseRequest(finalSplits.map((split, index) => ({
        ...split,
        amount: (Math.floor(totalPaise / finalSplits.length) + (index === 0 ? remainder : 0)) / 100,
      })));
      if (existingExpense.idempotencyHash !== idempotencyHash && existingExpense.idempotencyHash !== legacyHash) {
        return res.status(409).json({
          code: "IDEMPOTENCY_KEY_REUSED",
          message: "This expense request key was already used for different details. Start a new expense request.",
        });
      }

      const replayedExpense = await Expense.findById(existingExpense._id)
        .populate("paidBy", "name email")
        .populate("splits.user", "name email upiId");
      await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      reservedMutationToken = null;
      return res.status(200).json(replayedExpense || existingExpense);
    };

    if (existingExpense) return await respondWithExistingExpense(existingExpense);

    let expense;
    try {
      expense = await Expense.create({
        description,
        amount: totalPaise / 100,
        paidBy,
        group: targetGroupId,
        splits: finalSplits,
        splitType,
        category,
        ...(idempotencyKey ? {
          createdBy: req.user.id,
          idempotencyKey,
          idempotencyHash,
        } : {}),
      });
    } catch (createError) {
      // The unique index closes the race when identical keys arrive through
      // different group requests at the same time.
      if (!idempotencyKey || createError.code !== 11000) throw createError;

      const existingExpense = await Expense.findOne({
        createdBy: req.user.id,
        idempotencyKey,
      });
      if (!existingExpense) throw createError;
      return await respondWithExistingExpense(existingExpense);
    }

    let responseExpense = expense;
    try {
      responseExpense = await Expense.findById(expense._id)
        .populate("paidBy", "name email")
        .populate("splits.user", "name email upiId") || expense;
    } catch (populateError) {
      console.error("Expense was saved but could not be populated:", populateError);
    }

    // Activity history is best-effort: a log outage must not make a successful
    // expense creation look failed and cause the client to submit it twice.
    ActivityLog.create({
      group: targetGroupId,
      actor: req.user.id,
      type: "expense_added",
      meta: {
        description: expense.description,
        amount: expense.amount,
        category: expense.category,
        splitType: expense.splitType,
      },
    }).catch(error => console.error("Could not record expense-added activity:", error));

    await emitToGroupMembers(targetGroupId, "expense_added", responseExpense);

    await releaseGroupMutation(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    reservedMutationToken = null;
    return res.status(201).json(responseExpense);
  } catch (error) {
    console.error("Error creating expense:", error);
    if (error.name === "ValidationError" || error.name === "CastError") {
      return res.status(400).json({ message: "Please check the expense details and try again" });
    }
    return res.status(500).json({ message: "We could not save this expense. Please try again." });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release the group expense-create guard:", releaseError);
      }
    }
  }
});

// GET EXPENSES FOR A GROUP — with month-wise pagination
//
// Query params:
//   ?months=3   → how many months to load per page (default: 3)
//   ?page=1     → which page of months (default: 1)
//
// Response:
//   { expenses, totalMonths, loadedMonths, hasMore }
// ─────────────────────────────────────────────────────────────────────────────
router.get("/group/:groupId", async (req, res) => {
  try {
    const group = await Group.findById(req.params.groupId).select("+privateUntilVerified");
    if (!group) {
      return res.status(404).json({ message: "Group not found" });
    }

    const isMember = group.members.some(
      (member) => member.user?.toString() === req.user.id,
    );
    if (!isMember) {
      return res.status(403).json({ message: "You are not a member of this group" });
    }
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);

    // Record-based pagination is used by compact cross-group views (such as
    // the dashboard). Keep the existing month-based pagination unchanged for
    // the full group expense history.
    if (req.query.limit !== undefined) {
      const limit = Number(req.query.limit);
      const skip = req.query.skip === undefined ? 0 : Number(req.query.skip);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return res.status(400).json({ message: "Expense page limit must be between 1 and 100" });
      }
      if (!Number.isSafeInteger(skip) || skip < 0) {
        return res.status(400).json({ message: "Expense page offset must be a non-negative integer" });
      }

      const [expenses, total] = await Promise.all([
        Expense.find({ group: group._id })
          .populate("paidBy", "name email")
          .populate("splits.user", "name email upiId")
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit),
        Expense.countDocuments({ group: group._id }),
      ]);

      return res.json({ expenses, total, hasMore: skip + expenses.length < total });
    }

    const monthsPerPage = Math.min(12, Math.max(1, parseInt(req.query.months) || 3));
    const page         = Math.max(1, parseInt(req.query.page)   || 1);
    const startIdx     = (page - 1) * monthsPerPage;

    const [monthPage] = await Expense.aggregate([
      { $match: { group: group._id } },
      {
        $project: {
          month: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
        },
      },
      { $group: { _id: "$month" } },
      { $sort: { _id: -1 } },
      {
        $facet: {
          visibleMonths: [{ $skip: startIdx }, { $limit: monthsPerPage }],
          total: [{ $count: "count" }],
        },
      },
    ]);

    const totalMonths = monthPage?.total[0]?.count || 0;
    const visibleMonths = monthPage?.visibleMonths.map((month) => month._id) || [];
    const loadedMonths = Math.min(startIdx + visibleMonths.length, totalMonths);
    const hasMore = loadedMonths < totalMonths;

    if (visibleMonths.length === 0) {
      return res.json({ expenses: [], totalMonths, loadedMonths, hasMore });
    }

    const oldestMonth = visibleMonths.at(-1);
    const newestMonth = visibleMonths[0];
    const startDate = new Date(`${oldestMonth}-01T00:00:00.000Z`);
    const [newestYear, newestMonthNumber] = newestMonth.split("-").map(Number);
    const endDate = new Date(Date.UTC(newestYear, newestMonthNumber, 1));

    const expenses = await Expense.find({
      group: group._id,
      createdAt: { $gte: startDate, $lt: endDate },
    })
      .populate("paidBy", "name email")
      .populate("splits.user", "name email upiId")
      .sort({ createdAt: -1 });

    return res.json({ expenses, totalMonths, loadedMonths, hasMore });

    // ── Build an ordered list of unique "YYYY-MM" month keys ─────────────────
    // Ordered unique months (newest first)
    // ── Filter expenses to only the visible months ────────────────────────────
  } catch (error) {
    console.error("Error fetching expenses:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});


/* ─────────────────────────────────────────────────────────────────────────────
 * UPDATE EXPENSE
 * Only the original payer can edit within the same two-hour correction window
 * as deletion. Expenses used by pending/confirmed settlements or active
 * schedules are immutable so historical payment calculations cannot drift.
 */
router.put("/:id", requireExpenseDescription, async (req, res) => {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid expense id" });
    }

    let expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ message: "Expense not found" });
    }
    if (expense.paidBy.toString() !== req.user.id) {
      return res.status(403).json({ message: "Only the person who paid can edit this expense" });
    }

    const reservation = await reserveGroupMutation(expense.group, req.user.id);
    if (!reservation) {
      const existingGroup = await Group.findById(expense.group).select(
        "isDeleting membershipMutation financialMutationId members.user",
      );
      if (!existingGroup) {
        return res.status(409).json({ message: "This expense belongs to a group that no longer exists" });
      }
      if (existingGroup.isDeleting) {
        return res.status(409).json({ message: "This group is being deleted. Refresh the page to see the latest state." });
      }
      if (existingGroup.membershipMutation || existingGroup.financialMutationId) {
        return res.status(409).json({ message: "This group is being updated. Please try again in a moment." });
      }
      return res.status(403).json({ message: "You must be a current group member to edit this expense" });
    }

    const { group } = reservation;
    reservedGroupId = group._id;
    reservedMutationToken = reservation.token;
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);

    // Re-read after acquiring the group lock so a concurrent mutation cannot
    // leave this request editing a stale snapshot.
    expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ message: "Expense not found" });
    }
    if (expense.paidBy.toString() !== req.user.id) {
      return res.status(403).json({ message: "Only the person who paid can edit this expense" });
    }

    const now = Date.now();
    const createdAt = new Date(expense.createdAt).getTime();
    const twoHoursMs = 2 * 60 * 60 * 1000;
    if (!Number.isFinite(createdAt) || createdAt > now || now - createdAt > twoHoursMs) {
      return res.status(403).json({
        message: "Expenses can only be edited within 2 hours of being added. This window has expired.",
      });
    }

    if (await hasProtectedFinancialHistory(expense)) {
      return res.status(409).json({
        message: "This expense is part of a pending or confirmed payment, or an active payment schedule's financial history. To protect the payment history, it cannot be edited. Add a correcting expense instead.",
      });
    }

    const normalized = normalizeExpenseInput(req.body || {}, group, req.user.id);
    if (!normalized.ok) {
      await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.status(normalized.status).json({ message: normalized.message });
    }
    if (await hasUnverifiedSplitMember(normalized.value.splits, req.user.id)) {
      await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.status(400).json(unverifiedSplit);
    }

    const nextFields = {
      description: normalized.value.description,
      amount: normalized.value.amount,
      category: normalized.value.category,
      splitType: normalized.value.splitType,
      splits: normalized.value.splits,
    };
    const snapshot = ({ description, amount, category, splitType, splits }) => ({
      description, amount, category, splitType,
      splits: splits.map(split => ({
        user: split.user.toString(), amount: split.amount, percentage: split.percentage,
      })),
    });
    const activity = newGroupActivity(req.user.id, "expense_updated", {
      expenseId: expense._id, before: snapshot(expense), after: snapshot(nextFields),
    });

    const updatedExpense = await Expense.findOneAndUpdate(
      {
        _id: expense._id,
        paidBy: req.user.id,
        createdAt: expense.createdAt,
        updatedAt: expense.updatedAt,
      },
      { $set: nextFields, $push: { pendingActivity: activity } },
      { returnDocument: "after", runValidators: true },
    )
      .populate("paidBy", "name email")
      .populate("splits.user", "name email upiId");

    if (!updatedExpense) {
      return res.status(409).json({
        message: "This expense has already been changed. Refresh the group and try again.",
      });
    }

    await emitToGroupMembers(updatedExpense.group, "expense_updated", updatedExpense);

    await releaseGroupMutation(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    reservedMutationToken = null;
    await publishGroupActivity(Expense, updatedExpense, activity);
    return res.json(updatedExpense);
  } catch (error) {
    console.error("Error updating expense:", error);
    if (error.name === "ValidationError" || error.name === "CastError") {
      return res.status(400).json({ message: "Please check the expense details and try again" });
    }
    return res.status(500).json({ message: "We could not update this expense. Please try again." });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release the group expense-edit guard:", releaseError);
      }
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// DELETE EXPENSE
// Only the payer can delete, and only within 2 hours of creation.
// Once a payment is pending/confirmed or an active schedule exists, preserve
// the expense as part of the group's financial history.
router.delete("/:id", async (req, res) => {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid expense id" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ message: "Expense not found" });
    }

    if (expense.paidBy.toString() !== req.user.id) {
      return res.status(403).json({ message: "Only the person who paid can delete this expense" });
    }

    const reservation = await reserveGroupMutation(expense.group, req.user.id);
    if (!reservation) {
      const existingGroup = await Group.findById(expense.group).select(
        "isDeleting membershipMutation financialMutationId members.user",
      );
      if (!existingGroup) {
        return res.status(409).json({ message: "This expense belongs to a group that no longer exists" });
      }
      if (existingGroup.isDeleting) {
        return res.status(409).json({ message: "This group is being deleted. Refresh the page to see the latest state." });
      }
      if (existingGroup.membershipMutation || existingGroup.financialMutationId) {
        return res.status(409).json({ message: "This group is being updated. Please try again in a moment." });
      }
      return res.status(403).json({ message: "You must be a current group member to delete this expense" });
    }
    const { group } = reservation;
    reservedGroupId = group._id;
    reservedMutationToken = reservation.token;
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);

    const now = Date.now();
    const createdAt = new Date(expense.createdAt).getTime();
    const twoHoursMs = 2 * 60 * 60 * 1000;
    if (!Number.isFinite(createdAt) || createdAt > now || now - createdAt > twoHoursMs) {
      return res.status(403).json({
        message: "Expenses can only be deleted within 2 hours of being added. This window has expired.",
      });
    }

    const hasProtectedHistory = await hasProtectedFinancialHistory(expense);

    if (hasProtectedHistory) {
      return res.status(409).json({
        message: "This expense is part of a pending or confirmed payment, or an active payment schedule's financial history. To protect the payment history, it cannot be deleted. Add a correcting expense instead.",
      });
    }

    // Preserve queued edits before removing their source document.
    await syncPendingActivity(Expense, { _id: expense._id, group: expense.group });
    // Delete conditionally so two simultaneous delete requests cannot both
    // report success or create duplicate activity entries.
    const deletedExpense = await Expense.findOneAndDelete({
      _id: expense._id,
      paidBy: req.user.id,
      createdAt: { $gte: new Date(now - twoHoursMs), $lte: new Date(now) },
    });

    if (!deletedExpense) {
      return res.status(409).json({ message: "This expense has already been changed or deleted. Refresh the group and try again." });
    }

    ActivityLog.create({
      group: deletedExpense.group,
      actor: req.user.id,
      type: "expense_deleted",
      meta: {
        description: deletedExpense.description,
        amount: deletedExpense.amount,
      },
    }).catch(error => console.error("Could not record expense-deleted activity:", error));

    await emitToGroupMembers(deletedExpense.group, "expense_deleted", { expenseId: deletedExpense._id.toString() });

    // The deletion is committed; release the group mutation lease before
    // score recomputation so other financial writes are not held by bookkeeping.
    await releaseGroupMutation(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    reservedMutationToken = null;
    return res.json({ message: "Expense deleted", expenseId: deletedExpense._id });
  } catch (error) {
    console.error("Error deleting expense:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ message: "Invalid expense id" });
    }
    return res.status(500).json({ message: "We could not delete this expense. Please try again." });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupMutation(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release the group expense-delete guard:", releaseError);
      }
    }
  }
});

export default router;
