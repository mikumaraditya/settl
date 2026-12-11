import express from 'express';
import mongoose from 'mongoose';
import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import Expense from '../models/Expense.js';
import Group from '../models/Group.js';
import Settlement, { PENDING_SETTLEMENT_MAX_AGE_MS } from '../models/Settlement.js';
import PreparedUpiTransfer from '../models/PreparedUpiTransfer.js';
import SettlementSchedule from '../models/SettlementSchedule.js';
import User from '../models/User.js';
import ActivityLog from '../models/ActivityLog.js';
import protect from '../middleware/auth.js';
import requireVerified, { canExploreGroup, verificationRequired } from '../middleware/requireVerified.js';
import { allocateAgedPayments, computeBalances, getAgedDebtByRecipient, getPaymentTransactions } from '../utils/debtSimplify.js';
import getExpenseSourceIds from "../utils/expenseSourceLinks.js";
import { emitToGroupMembers, getIO } from '../socket.js';
import { reserveGroupMutation, releaseGroupMutation } from '../utils/groupMutation.js';
import { publishPaymentAlert, publishPaymentRequestClosed } from '../services/notifications.js';
import { newGroupActivity, publishGroupActivity, syncGroupActivity, syncPendingActivity } from '../services/groupActivity.js';
import { findRecordedUpiReference, fingerprintUpiCredit, isDuplicateUpiCredit } from '../services/upiCredits.js';
import { participantId, paymentPair, splitUnconfirmedPayments } from '../utils/expiredPayments.js';
const safeEmit = emitToGroupMembers;
const upiIntentAudience = "settl-upi-payment";
const upiDraftLifetimeSeconds = 7 * 24 * 60 * 60;
const hashPaymentDetails = details => createHash("sha256").update(JSON.stringify(details)).digest("hex");
const hashUpiToken = token => createHash("sha256").update(token).digest("hex");

const prepareUpiView = draft => draft ? {
  to: { _id: draft.recipient, name: draft.recipientName, upiId: draft.upiId },
  amount: draft.amount,
  scheduleId: draft.scheduleId,
  upiIntent: draft.upiIntent,
  persisted: true,
  requiresReceipt: draft.expiresAt <= new Date(),
} : null;

async function findOpenUpiDraft(group, payer) {
  const draft = await PreparedUpiTransfer.findOne({ group, payer }).lean();
  if (!draft || await Settlement.exists({ from: payer, idempotencyKey: draft.intentKey })) return null;
  return draft;
}

const reserveGroupWrite = async (groupId, userId) => {
  const reservation = await reserveGroupMutation(groupId, userId);
  if (!reservation) return null;
  reservation.group.$locals.financialMutationToken = reservation.token;
  return reservation.group;
};

const releaseGroupWrite = async (groupId, token) => {
  await releaseGroupMutation(groupId, token);
};

const groupWriteFailure = async (groupId, userId) => {
  const group = await Group.findById(groupId).select(
    "isDeleting membershipMutation membershipMutationExpiresAt financialMutationId financialMutationExpiresAt activeMutations mutationExpiresAt members.user",
  );
  if (!group) return { status: 404, message: "Group not found" };
  if (group.isDeleting) {
    return { status: 409, message: "This group is being deleted and cannot accept payment changes" };
  }
  if (group.membershipMutation || group.financialMutationId) {
    return { status: 409, message: "This group is being updated. Please try again in a moment." };
  }
  if (!group.members.some(member => member.user.toString() === userId)) {
    return { status: 403, message: "Not a member of this group" };
  }
  return { status: 409, message: "This group is being updated. Please try again in a moment." };
};
const safeEmitUser = (userId, event, payload) => {
  try { if (userId) getIO()?.to(`user:${userId}`)?.emit(event, payload); } catch { /* ignore */ }
};
const safeEmitSchedule = (schedule, event) => {
  if (!schedule) return;
  const groupId = schedule.group?._id?.toString?.() || schedule.group?.toString?.();
  const fromId = schedule.from?._id?.toString?.() || schedule.from?.toString?.();
  const toId = schedule.to?._id?.toString?.() || schedule.to?.toString?.();
  if (groupId) safeEmit(groupId, event, { group: groupId, scheduleId: schedule._id?.toString?.() });
  safeEmitUser(fromId, event, schedule);
  safeEmitUser(toId, event, schedule);
};

const completeLinkedSchedule = async (settlement, actorId) => {
  const linkedSchedule = await SettlementSchedule.findOneAndUpdate(
    { paymentSettlement: settlement._id, status: "payment_pending", active: true },
    { $set: { status: "completed", active: false, completedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (linkedSchedule) {
    const fromId = settlement.from?._id?.toString?.() || settlement.from?.toString?.();
    const toId = settlement.to?._id?.toString?.() || settlement.to?.toString?.();
    await ActivityLog.create({
      group: linkedSchedule.group,
      actor: actorId,
      type: "schedule_completed",
      meta: {
        amount: linkedSchedule.amount,
        fromId,
        toId,
      },
    }).catch(error => console.error("Could not record schedule-completed activity:", error));
  }
  return linkedSchedule;
};

const restoreLinkedSchedule = async (settlementId) => SettlementSchedule.updateOne(
  { paymentSettlement: settlementId, status: "payment_pending", active: true },
  { $set: { status: "accepted", paymentSettlement: null } },
);

async function repairPaymentScheduleLinks(groupId, actorId, reserveForRead = false) {
  const filter = { group: groupId, status: "payment_pending", active: true };
  if (!await SettlementSchedule.exists(filter)) return;
  const group = reserveForRead ? await reserveGroupWrite(groupId, actorId) : null;
  if (reserveForRead && !group) return;
  try {
    const schedules = await SettlementSchedule.find(filter).lean();
    for (const schedule of schedules) {
      const match = { ...filter, _id: schedule._id, paymentSettlement: schedule.paymentSettlement ?? null };
      const paymentFilter = { group: schedule.group, from: schedule.from, to: schedule.to, amount: schedule.amount };
      let payment;
      if (schedule.paymentSettlement) {
        payment = await Settlement.findOne({
          _id: schedule.paymentSettlement, group: schedule.group, from: schedule.from, to: schedule.to,
        });
        if (payment) continue;
      } else {
        // Older writes stored the payment first and filled in the schedule link later.
        const hash = hashPaymentDetails({
          groupId: String(schedule.group), from: String(schedule.from), to: String(schedule.to),
          amountPaise: Math.round(schedule.amount * 100), scheduleId: String(schedule._id),
        });
        payment = await Settlement.findOne({
          ...paymentFilter, idempotencyHash: hash,
          ...(schedule.updatedAt && { createdAt: { $gte: schedule.updatedAt } }),
        }).sort({ createdAt: -1, _id: -1 });
        if (!payment && schedule.updatedAt) {
          const legacy = await Settlement.find({
            ...paymentFilter, idempotencyHash: { $exists: false },
            createdAt: { $gte: schedule.updatedAt }, status: { $in: ["pending", "expired"] },
          }).limit(2);
          if (legacy.length === 1) payment = legacy[0];
        }
      }
      if (!payment || ["rejected", "cancelled"].includes(payment.status)) {
        await SettlementSchedule.updateOne(match, { $set: { status: "accepted", paymentSettlement: null } });
      } else {
        await SettlementSchedule.updateOne(match, { $set: { paymentSettlement: payment._id } });
        if (payment.status === "confirmed") await completeLinkedSchedule(payment, payment.to);
      }
    }
  } finally {
    if (group) await releaseGroupWrite(group._id, group.$locals.financialMutationToken);
  }
}
const getDateInTimeZone = (timeZone) => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: typeof timeZone === "string" && timeZone.length <= 64 ? timeZone : "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
};
const addDaysToDateOnly = (dateOnly, days) => {
  const date = new Date(`${dateOnly}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const router = express.Router();

router.use(protect);

export async function autoExpirePendingSettlements(groupId = null) {
  try {
    const thresholdDate = new Date(Date.now() - PENDING_SETTLEMENT_MAX_AGE_MS);

    const query = {
      status: "pending",
      createdAt: { $lt: thresholdDate },
    };
    if (groupId) {
      query.group = groupId;
    }

    const expiredItems = await Settlement.find(query).select("_id");
    if (expiredItems.length === 0) return 0;

    let expiredCount = 0;
    for (const item of expiredItems) {
      // Compare-and-set the lifecycle state. A receiver may confirm or reject
      // this payment after the initial query, so never save a stale document.
      const expired = await Settlement.findOneAndUpdate(
        { _id: item._id, status: "pending", createdAt: { $lt: thresholdDate } },
        { $set: { status: "expired" } },
        { returnDocument: "after" },
      );
      if (!expired) continue;
      expiredCount += 1;

      await ActivityLog.create({
        group: expired.group,
        actor: expired.from,
        type: "settlement_expired",
        meta: {
          amount: expired.amount,
          fromId: expired.from,
          toId: expired.to,
          reason: "Auto-expired after 7 days",
        },
      }).catch(error => console.error("Could not record settlement-expired activity:", error));

      await safeEmit(expired.group, "settlement_undone", {
        fromId: String(expired.from), toId: String(expired.to),
      });
    }
    return expiredCount;
  } catch (err) {
    console.error("Error auto-expiring pending settlements:", err);
    return 0;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// GET SIMPLIFIED DEBTS FOR A GROUP
// ─────────────────────────────────────────────────────────────────────────────
function getRejectedAttempts(settlements, outgoing, payerId) {
  const latestByRecipient = new Map();
  const payerSettlements = settlements
    .filter(settlement => settlement.from?._id?.toString() === payerId)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id));

  for (const settlement of payerSettlements) {
    const recipientId = settlement.to?._id?.toString();
    const amount = Math.round(settlement.amount * 100);
    if (settlement.status === "rejected") {
      // A rejected retry describes the same outstanding balance.
      latestByRecipient.set(recipientId, { settlement, remainingPaise: amount });
    } else if (latestByRecipient.has(recipientId) &&
               (!settlement.status || ["pending", "confirmed"].includes(settlement.status))) {
      const attempt = latestByRecipient.get(recipientId);
      attempt.remainingPaise = Math.max(0, attempt.remainingPaise - amount);
    }
  }

  return outgoing.flatMap(row => {
    const attempt = latestByRecipient.get(row.to?._id?.toString());
    if (!attempt?.remainingPaise) return [];
    const { settlement, remainingPaise } = attempt;
    return [{
      _id: settlement._id,
      recipientId: row.to._id,
      recipientName: row.to.name,
      amount: settlement.amount,
      outstandingPaise: Math.min(Math.round(row.amount * 100), remainingPaise),
      recordedAt: settlement.createdAt,
      upiReference: settlement.upiReference,
      reason: settlement.rejectionReason,
    }];
  });
}

function getBalanceBreakdown(expenses, confirmedSettlements, transactions, viewerId) {
  const entries = [
    ...expenses.map(expense => ({
      id: expense.id,
      kind: "expense",
      title: expense.description,
      date: expense.createdAt,
      person: expense.paidBy?.name,
      changePaise: computeBalances([expense])[viewerId] || 0,
    })),
    ...confirmedSettlements.map(payment => {
      const sent = payment.from?._id?.toString() === viewerId;
      return {
        id: payment.id,
        kind: sent ? "payment_sent" : "payment_received",
        title: sent ? "Confirmed payment sent" : "Confirmed payment received",
        date: payment.updatedAt || payment.createdAt,
        person: (sent ? payment.to : payment.from)?.name,
        changePaise: computeBalances([], [payment])[viewerId] || 0,
      };
    }),
  ].filter(entry => entry.changePaise)
    .sort((a, b) => (b.date || 0) - (a.date || 0));
  const confirmedPaise = entries.reduce((sum, entry) => sum + entry.changePaise, 0);
  const availablePaise = transactions.reduce((sum, row) => {
    const amount = Math.round(row.amount * 100);
    if (row.from?._id?.toString() === viewerId) return sum - amount;
    if (row.to?._id?.toString() === viewerId) return sum + amount;
    return sum;
  }, 0);
  return { entries, confirmedPaise, pendingAdjustmentPaise: availablePaise - confirmedPaise };
}

router.get("/simplify/:groupId", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.groupId)) {
      return res.status(400).json({ message: "Invalid group id" });
    }

    const group = await Group.findById(req.params.groupId).select("+privateUntilVerified");
    if (!group || group.isDeleting) {
      return res.status(404).json({ message: "Group not found" });
    }

    const isMember = group.members.some(
      (member) => member.user?.toString() === req.user.id,
    );
    if (!isMember) {
      return res.status(403).json({ message: "You are not a member of this group" });
    }
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);

    await autoExpirePendingSettlements(group._id);
    await repairPaymentScheduleLinks(group._id, req.user.id, true);
    const includeDetails = req.query.breakdown === "1";
    const [expenses, allSettlements, scheduleRequests, upiDraft] = await Promise.all([
      Expense.find({ group: req.params.groupId })
        .populate("paidBy", "name email upiId")
        .populate("splits.user", "name email upiId"),
      Settlement.find({ group: req.params.groupId })
        .populate("from", "name email upiId")
        .populate("to",   "name email upiId"),
      SettlementSchedule.find({
        group: req.params.groupId,
        active: true,
        $or: [{ from: req.user.id }, { to: req.user.id }],
      })
        .populate("from", "name email upiId")
        .populate("to", "name email upiId")
        .sort({ dueDate: 1 }),
      includeDetails ? findOpenUpiDraft(group._id, req.user.id) : null,
    ]);

    // Keep date labels consistent with the viewer's calendar without emitting
    // reminders from a read request; the background worker owns delivery.
    const today = getDateInTimeZone(req.query.timeZone);
    const tomorrow = addDaysToDateOnly(today, 1);
    const scheduleRequestsWithStatus = scheduleRequests.map((schedule) => {
      const dueDateOnly = schedule.dueDate.toISOString().slice(0, 10);
      const dueStatus = dueDateOnly < today
        ? "overdue"
        : dueDateOnly === today
          ? "due_today"
          : dueDateOnly === tomorrow
            ? "due_tomorrow"
            : "upcoming";
      return { ...schedule.toObject(), dueDateOnly, dueStatus };
    });

    // Keep payer-provided UPI references visible only to the two participants.
    // Other group members still receive pending amounts/status for debt context.
    const settlementsForViewer = allSettlements.map((settlement) => {
      const safeSettlement = settlement.toObject();
      safeSettlement.status ||= "confirmed";
      const payerId = settlement.from?._id?.toString();
      const receiverId = settlement.to?._id?.toString();
      if (payerId !== req.user.id && receiverId !== req.user.id) delete safeSettlement.upiReference;
      return safeSettlement;
    });

    const confirmedSettlements = settlementsForViewer.filter((s) => s.status === "confirmed");
    const { pending: pendingRequests, expired: expiredReviews } = splitUnconfirmedPayments(settlementsForViewer);
    const heldPayments = [...pendingRequests, ...expiredReviews];
    const expiredAttempts = expiredReviews.filter(payment =>
      participantId(payment.from) === req.user.id || participantId(payment.to) === req.user.id);

    const { confirmedTransactions, payableTransactions } = getPaymentTransactions(expenses, confirmedSettlements, heldPayments);

    const members  = group.members.map((m) => m.user.toString());
    const allUsers = await User.find({ _id: { $in: members } }).select(
      "name email upiId",
    );

    const getUserDetails = (userId) =>
      allUsers.find((u) => u._id.toString() === userId);

    const transactions = payableTransactions
      .map(t => ({ from: getUserDetails(t.from), to: getUserDetails(t.to), amount: t.amount }));

    const outgoing = transactions.filter(row => row.from?._id?.toString() === req.user.id && row.to?._id);
    const rejectedAttempts = getRejectedAttempts(allSettlements, outgoing, req.user.id);
    const rejectedUnpaidAmount = rejectedAttempts.reduce((total, attempt) => total + attempt.outstandingPaise, 0) / 100;
    const payableByRecipient = new Map(outgoing.map(row => [String(row.to._id), Math.round(row.amount * 100)]));
    const rejectedByRecipient = new Map(rejectedAttempts.map(row => [String(row.recipientId), row.outstandingPaise]));
    const agedEdges = allocateAgedPayments(
      getAgedDebtByRecipient(expenses, confirmedSettlements, req.user.id),
      confirmedTransactions.filter(row => row.from === req.user.id),
    );
    let agedUnpaidPaise = 0;
    let agedReminderPaise = 0;
    for (const { to, totalPaise, agedPaise } of agedEdges) {
      const payablePaise = payableByRecipient.get(to) || 0;
      const availableAged = Math.max(0, agedPaise - (totalPaise - payablePaise));
      agedUnpaidPaise += availableAged;
      agedReminderPaise += Math.max(0, availableAged - (rejectedByRecipient.get(to) || 0));
    }

    res.set("Cache-Control", "private, no-store").json({
      transactions,
      agedUnpaidAmount: agedUnpaidPaise / 100,
      agedReminderAmount: agedReminderPaise / 100,
      rejectedUnpaidAmount,
      rejectedAttempts,
      confirmedSettlements,
      pendingRequests,
      expiredAttempts,
      scheduleRequests: scheduleRequestsWithStatus,
      ...(includeDetails && {
        preparedUpi: prepareUpiView(upiDraft),
        balanceBreakdown: getBalanceBreakdown(expenses, confirmedSettlements, transactions, req.user.id),
      }),
    });
  } catch (error) {
    console.error("Error fetching settlements/transactions:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// REQUEST SETTLEMENT (payer marks as paid — awaits receiver confirmation)
// ─────────────────────────────────────────────────────────────────────────────
const duplicateUpiReference = { message: "This UPI reference is already recorded for a payment between you and this member." };
const duplicateUpiConfirmation = { message: "A payment with this UPI reference is already confirmed between you and this member." };

async function prepareOrRecordSettlement(req, res, preparingUpi) {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  try {
    const body = req.body || {};
    const { groupId, toUserId, scheduleId } = body;
    const rawIdempotencyKey = req.get("Idempotency-Key");
    let idempotencyKey = typeof rawIdempotencyKey === "string"
      ? rawIdempotencyKey.trim()
      : null;
    if (idempotencyKey && (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey) || idempotencyKey.startsWith("upi:"))) {
      return res.status(400).json({ message: "Invalid settlement idempotency key" });
    }

    let upiReference = null;
    if (body.upiReference !== undefined && body.upiReference !== null) {
      if (typeof body.upiReference !== "string") {
        return res.status(400).json({ message: "UPI reference must be text." });
      }
      upiReference = body.upiReference.trim();
      if (upiReference && !/^[A-Za-z0-9][A-Za-z0-9/_-]{5,63}$/.test(upiReference)) {
        return res.status(400).json({
          message: "UPI reference must be 6–64 characters and contain only letters, numbers, /, _ or -.",
        });
      }
      if (!upiReference) upiReference = null;
    }

    if (!groupId || !toUserId || body.amount === undefined) {
      return res.status(400).json({ message: 'groupId, toUserId and amount are required' });
    }
    if (!mongoose.isValidObjectId(groupId) || !mongoose.isValidObjectId(toUserId)) {
      return res.status(400).json({ message: 'Invalid group or recipient id' });
    }
    if (scheduleId !== undefined && scheduleId !== null && !mongoose.isValidObjectId(scheduleId)) {
      return res.status(400).json({ message: "Invalid payment schedule id" });
    }

    const amount = Math.round(Number(body.amount) * 100) / 100;
    if (!Number.isSafeInteger(Math.round(amount * 100)) || amount <= 0 || body.amount !== amount) {
      return res.status(400).json({ message: 'Amount must be positive and have at most two decimal places' });
    }

    const amountInPaise = Math.round(amount * 100);
    const paymentDetails = {
      groupId: String(groupId), from: req.user.id, to: String(toUserId),
      amountPaise: amountInPaise, scheduleId: scheduleId ? String(scheduleId) : null,
    };
    const recordingSentTransfer = body.recordSentTransfer === true;
    const invalidUpiCheck = { code: "UPI_CHECK_INVALID", message: "This UPI check has expired or does not match the original payment." };
    let upiIntent;
    let recoverFromSavedDraft = false;
    if (body.upiIntent !== undefined) {
      try {
        upiIntent = jwt.verify(body.upiIntent, process.env.JWT_SECRET, {
          audience: upiIntentAudience, algorithms: ["HS256"],
          // A previously sent transfer can still be recorded after its payment
          // link expires. The saved draft and bank reference are required below.
          ignoreExpiration: recordingSentTransfer && !preparingUpi,
        });
        if (!upiIntent.persisted && upiIntent.exp * 1000 <= Date.now()) throw new Error();
        if (Object.entries(paymentDetails).some(([field, value]) => upiIntent[field] !== value)) throw new Error();
      } catch {
        if (!recordingSentTransfer || preparingUpi || !upiReference || typeof body.upiIntent !== "string") {
          return res.status(400).json(invalidUpiCheck);
        }
        recoverFromSavedDraft = true;
        upiIntent = null;
      }
      if (upiIntent) idempotencyKey = `upi:${upiIntent.jti}`;
    }
    if (recordingSentTransfer && (preparingUpi || (!upiIntent && !recoverFromSavedDraft) || !upiReference)) {
      return res.status(400).json({ message: "Use the original UPI payment details and enter the bank or UPI reference to record a sent transfer." });
    }

    const group = await reserveGroupWrite(groupId, req.user.id);
    if (!group) {
      const failure = await groupWriteFailure(groupId, req.user.id);
      return res.status(failure.status).json({ message: failure.message });
    }
    reservedGroupId = group._id;
    reservedMutationToken = group.$locals.financialMutationToken;

    if (toUserId === req.user.id) {
      return res.status(400).json({ message: 'You cannot settle a payment with yourself' });
    }
    const recipientIsMember = group.members.some(m => m.user.toString() === toUserId);
    if (!recipientIsMember) {
      return res.status(400).json({ message: 'Settlement recipient must be a member of this group' });
    }

    if (recoverFromSavedDraft) {
      const draft = await PreparedUpiTransfer.findOne({
        group: groupId, payer: req.user.id, recipient: toUserId, amount,
        scheduleId: scheduleId || null, upiIntent: body.upiIntent,
      }).lean();
      if (draft) {
        idempotencyKey = draft.intentKey;
      } else {
        const recorded = await Settlement.findOne({
          group: groupId, from: req.user.id, to: toUserId, amount,
          preparedUpiTokenHash: hashUpiToken(body.upiIntent), idempotencyHash: hashPaymentDetails(paymentDetails),
        }).select("idempotencyKey");
        if (!recorded) return res.status(400).json(invalidUpiCheck);
        idempotencyKey = recorded.idempotencyKey;
      }
      upiIntent = { persisted: true };
    }
    const idempotencyHash = idempotencyKey ? hashPaymentDetails(paymentDetails) : null;
    await repairPaymentScheduleLinks(group._id, req.user.id);

    const respondWithExistingSettlement = async (existingSettlement) => {
      if (existingSettlement.idempotencyHash !== idempotencyHash) {
        return res.status(409).json({
          code: "IDEMPOTENCY_KEY_REUSED",
          message: "This settlement request key was already used for different payment details.",
        });
      }
      if (upiIntent && upiReference && existingSettlement.upiReference &&
          upiReference.toLowerCase() !== existingSettlement.upiReference.toLowerCase()) {
        return res.status(409).json({ message: "This transfer was already recorded with a different bank or UPI reference." });
      }
      // An older payment may have been recorded before a reference was required.
      if (upiReference && !existingSettlement.upiReference) {
        if (await findRecordedUpiReference({
          from: req.user.id, to: toUserId, upiReference,
          status: { $in: ["pending", "confirmed", "expired"] }, exclude: existingSettlement._id,
        })) return res.status(409).json(duplicateUpiReference);
        const isConfirmed = !existingSettlement.status || existingSettlement.status === "confirmed";
        await Settlement.updateOne(
          { _id: existingSettlement._id, from: req.user.id, upiReference: null },
          { $set: {
            upiReference,
            ...(isConfirmed && { upiCreditFingerprint: fingerprintUpiCredit(req.user.id, toUserId, upiReference) }),
          } },
        );
      }
      const replayed = await Settlement.findById(existingSettlement._id)
        .populate("from", "name email upiId")
        .populate("to", "name email upiId");
      if (upiIntent?.persisted) {
        await PreparedUpiTransfer.deleteOne({ group: groupId, payer: req.user.id, intentKey: idempotencyKey });
      }
      await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.status(200).json(replayed || existingSettlement);
    };

    // Replay before expiry, debt and active-schedule checks: a successful first
    // request may already have changed those states.
    if (idempotencyKey) {
      const existingSettlement = await Settlement.findOne({
        from: req.user.id,
        idempotencyKey,
      }).lean();
      if (existingSettlement) {
        if (preparingUpi) {
          return res.status(409).json({ message: "This transfer was already recorded. Check Settle Up before paying again." });
        }
        return await respondWithExistingSettlement(existingSettlement);
      }
    }

    if (!preparingUpi && upiIntent && !upiReference) {
      return res.status(400).json({
        code: "UPI_REFERENCE_REQUIRED",
        message: "Enter the bank or UPI reference from the completed transfer.",
      });
    }

    if (upiIntent?.persisted || preparingUpi) {
      const draft = await findOpenUpiDraft(groupId, req.user.id);
      if (upiIntent?.persisted && draft?.upiIntent !== body.upiIntent) {
        return res.status(409).json({ message: "This prepared transfer was discarded or expired. Check Settle Up for current transfers." });
      }
      if (preparingUpi && draft && draft.upiIntent !== body.upiIntent) {
        return res.status(409).json({ code: "UPI_DRAFT_EXISTS", message: "A prepared transfer already exists. Return to Settle Up to review it before preparing another." });
      }
    }

    await autoExpirePendingSettlements(groupId);

    // Require a simplified-debt edge from req.user.id to toUserId
    const [expenses, allSettlements] = await Promise.all([
      Expense.find({ group: groupId }),
      Settlement.find({ group: groupId }),
    ]);

    const { pending, expired } = splitUnconfirmedPayments(allSettlements);
    const pair = `${req.user.id}:${toUserId}`;
    if (expired.some(payment => paymentPair(payment) === pair)) {
      await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.status(409).json({ message: "Review the previous transfer before recording another payment." });
    }

    const recipient = preparingUpi || (upiIntent && !recordingSentTransfer)
      ? await User.findById(toUserId).select("name upiId").lean()
      : null;
    if ((preparingUpi || (upiIntent && !recordingSentTransfer)) &&
        (!recipient?.upiId || (upiIntent && upiIntent.upiId !== recipient.upiId))) {
      return res.status(409).json({
        code: "UPI_PAYMENT_CHANGED",
        message: "The recipient’s UPI ID is unavailable or has changed. Check the original transfer before paying again.",
      });
    }
    const confirmedSettlements = allSettlements.filter(s => !s.status || s.status === 'confirmed');
    const { confirmedTransactions, payableTransactions } = getPaymentTransactions(expenses, confirmedSettlements, [...pending, ...expired]);
    const debtEdge = confirmedTransactions.find(t => paymentPair(t) === pair);

    const payableEdge = payableTransactions.find(t => paymentPair(t) === pair);
    if (upiIntent && !preparingUpi && !recordingSentTransfer && amountInPaise > Math.round((payableEdge?.amount || 0) * 100)) {
      return res.status(409).json({ code: "UPI_PAYMENT_CHANGED", message: "The payable balance changed. If the transfer already went through, record the original receipt." });
    }

    if (!recordingSentTransfer && !debtEdge) {
      const myEdge = payableTransactions.find(t => t.from === req.user.id);
      if (myEdge) {
        const intendedUser = group.members.find(m => m.user.toString() === myEdge.to);
        const intendedUserObj = intendedUser ? await User.findById(myEdge.to).select("name").lean() : null;
        const recipientName = intendedUserObj?.name || "another member";
        return res.status(400).json({ message: `Invalid settlement recipient: simplified debts require you to pay ${recipientName} (₹${myEdge.amount}) instead of this member` });
      }
      return res.status(400).json({ message: 'Invalid settlement direction: you do not owe money in this group' });
    }

    if (!recordingSentTransfer && amountInPaise > Math.round(debtEdge.amount * 100)) {
      return res.status(400).json({ message: 'Settlement amount exceeds the outstanding debt to this member' });
    }

    if (pending.some(payment => paymentPair(payment) === pair)) {
      return res.status(400).json({
        message: 'Settlement request already sent. Waiting for receiver to confirm.',
      });
    }

    if (!recordingSentTransfer && amountInPaise > Math.round((payableEdge?.amount || 0) * 100)) {
      await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.status(409).json({ message: "Part of this balance is tied to a payment awaiting confirmation or review. Check Settle Up before paying again." });
    }

    if (!preparingUpi && upiReference && await findRecordedUpiReference({
      from: req.user.id, to: toUserId, upiReference, status: { $in: ["pending", "confirmed", "expired"] },
    })) {
      return res.status(409).json(duplicateUpiReference);
    }

    const activeSchedule = await SettlementSchedule.findOne({
      group: groupId,
      from: req.user.id,
      to: toUserId,
      active: true,
    });
    if (!recordingSentTransfer && activeSchedule?.status === "proposed") {
      return res.status(409).json({
        message: "This payment schedule is awaiting the receiver's response. Cancel it before making an immediate payment.",
      });
    }
    if (!recordingSentTransfer && activeSchedule?.status === "accepted" && !scheduleId) {
      return res.status(409).json({
        message: "Use the accepted payment schedule to record this payment.",
      });
    }
    const matchingSchedule = scheduleId && activeSchedule?._id.toString() === String(scheduleId)
      && activeSchedule.status === "accepted";
    const matchingScheduleAmount = matchingSchedule && Math.round(activeSchedule.amount * 100) === amountInPaise;
    if (scheduleId && !recordingSentTransfer && !matchingScheduleAmount) {
      if (!matchingSchedule) {
        return res.status(409).json({ message: "This payment schedule is not available for payment." });
      }
      return res.status(400).json({
        message: "Payment amount must exactly match the accepted schedule amount. Update or cancel the schedule first.",
      });
    }

    if (preparingUpi) {
      const intentId = upiIntent?.jti ?? randomUUID();
      const exp = upiIntent?.exp ?? Math.floor(Date.now() / 1000) + upiDraftLifetimeSeconds;
      const intent = upiIntent?.persisted ? body.upiIntent : jwt.sign({
        ...paymentDetails, upiId: recipient.upiId, persisted: true, exp,
      }, process.env.JWT_SECRET, { audience: upiIntentAudience, algorithm: "HS256", jwtid: intentId });
      const draft = await PreparedUpiTransfer.findOneAndUpdate({ group: groupId, payer: req.user.id }, {
        $set: {
          recipient: toUserId, recipientName: recipient.name, upiId: recipient.upiId,
          amount, scheduleId: scheduleId || null, expiresAt: new Date(exp * 1000),
          intentKey: `upi:${intentId}`, upiIntent: intent,
        },
      }, { upsert: true, returnDocument: "after" });
      await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      reservedGroupId = null;
      return res.set("Cache-Control", "no-store").json(prepareUpiView(draft));
    }

    let linkedSchedule = null;
    const settlementId = new mongoose.Types.ObjectId();
    if (matchingScheduleAmount) {
      linkedSchedule = await SettlementSchedule.findOneAndUpdate(
        { _id: scheduleId, group: groupId, from: req.user.id, to: toUserId, status: "accepted", active: true },
        { $set: { status: "payment_pending", paymentSettlement: settlementId } },
        { returnDocument: "after" },
      );
      if (!linkedSchedule) {
        return res.status(409).json({ message: "This payment schedule has already been used or changed." });
      }
    }

    const defaultDueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    let settlement;
    try {
      settlement = await Settlement.create({
        _id: settlementId,
        group: groupId,
        from: req.user.id,
        to: toUserId,
        amount,
        status: "pending",
        requestAlertPending: new Date(),
        dueDate: defaultDueDate,
        upiReference,
        // Preserve the accepted schedule's ledger snapshot and include any
        // additional group ledger rows present when this payment is recorded.
        sourceExpenseIds: [...new Set([
          ...(linkedSchedule && Array.isArray(activeSchedule?.sourceExpenseIds)
            ? activeSchedule.sourceExpenseIds
            : []),
          ...getExpenseSourceIds(expenses),
        ].map((expenseId) => expenseId.toString()))],
        ...(idempotencyKey ? { idempotencyKey, idempotencyHash } : {}),
        ...(upiIntent?.persisted && { preparedUpiTokenHash: hashUpiToken(body.upiIntent) }),
      });
    } catch (createError) {
      if (linkedSchedule && !await Settlement.exists({ _id: settlementId })) await restoreLinkedSchedule(settlementId);
      if (idempotencyKey && createError.code === 11000) {
        const existingSettlement = await Settlement.findOne({
          from: req.user.id,
          idempotencyKey,
        }).lean();
        if (existingSettlement) {
          return await respondWithExistingSettlement(existingSettlement);
        }
      }
      throw createError;
    }

    const populated = await Settlement.findById(settlement._id)
      .populate("from", "name email upiId")
      .populate("to", "name email upiId");
    if (upiIntent?.persisted) {
      await PreparedUpiTransfer.deleteOne({ group: groupId, payer: req.user.id, intentKey: idempotencyKey })
        .catch(error => console.error("Could not clear a recorded UPI draft:", error.message));
    }

    // Broadcast status only; participants fetch their own view for the UPI reference.
    const settlementEvent = populated.toObject();
    delete settlementEvent.upiReference;
    await safeEmit(groupId, 'settlement_requested', settlementEvent);

    // Log activity
    ActivityLog.create({
      group: groupId,
      actor: req.user.id,
      type: 'settlement_requested',
      meta: { amount, toName: populated.to?.name, toId: toUserId, ...(recordingSentTransfer && { recordedAfterChange: true }) },
    }).catch(error => console.error("Could not record settlement-requested activity:", error));

    // Release the financial write lease before returning the successful payment.
    await releaseGroupWrite(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;

    await publishPaymentAlert(settlement, "payment");
    res.status(201).json(populated);
  } catch (error) {
    if (isDuplicateUpiCredit(error)) return res.status(409).json(duplicateUpiReference);
    console.error("Error creating settlement request:", error);
    if (error?.code === 11000) {
      return res.status(409).json({ message: "Settlement request already sent. Waiting for receiver to confirm." });
    }
    if (error.name === "CastError" || error.name === "ValidationError") {
      return res.status(400).json({ message: "Please check the settlement details and try again" });
    }
    return res.status(500).json({ message: "We could not create this payment request. Please try again." });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release settlement group write reservation:", releaseError);
      }
    }
  }
}

router.post("/prepare-upi", requireVerified, (req, res) => prepareOrRecordSettlement(req, res, true));
router.delete("/prepare-upi/:groupId", requireVerified, async (req, res) => {
  const { groupId } = req.params;
  const { upiIntent } = req.body || {};
  if (!mongoose.isObjectIdOrHexString(groupId) || typeof upiIntent !== "string") {
    return res.status(400).json({ message: "A group and prepared transfer are required." });
  }
  try {
    const group = await reserveGroupWrite(groupId, req.user.id);
    if (!group) {
      const failure = await groupWriteFailure(groupId, req.user.id);
      return res.status(failure.status).json({ message: failure.message });
    }
    try {
      await PreparedUpiTransfer.deleteOne({ group: group._id, payer: req.user.id, upiIntent });
    } finally {
      await releaseGroupWrite(group._id, group.$locals.financialMutationToken);
    }
    return res.sendStatus(204);
  } catch (error) {
    console.error("Error discarding a prepared transfer:", error.message);
    return res.status(500).json({ message: "Could not discard the prepared transfer." });
  }
});
router.post("/settle", requireVerified, (req, res) => prepareOrRecordSettlement(req, res, false));

// ─────────────────────────────────────────────────────────────────────────────
// CONFIRM SETTLEMENT (receiver confirms they received the payment)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/confirm", requireVerified, async (req, res) => {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  try {
    const { groupId, settlementId, reviewExpired } = req.body || {};
    if (!mongoose.isValidObjectId(groupId) || !mongoose.isValidObjectId(settlementId)) {
      return res.status(400).json({ message: "Invalid group or settlement id" });
    }

    const group = await reserveGroupWrite(groupId, req.user.id);
    if (!group) {
      const failure = await groupWriteFailure(groupId, req.user.id);
      return res.status(failure.status).json({ message: failure.message });
    }
    reservedGroupId = group._id;
    reservedMutationToken = group.$locals.financialMutationToken;

    await repairPaymentScheduleLinks(group._id, req.user.id);
    await autoExpirePendingSettlements(groupId);

    const targetSettlement = await Settlement.findOne({
      _id: settlementId,
      group: groupId,
      to: req.user.id,
    }).select("from amount status upiReference").populate("from", "name").lean();
    if (!targetSettlement) {
      return res.status(404).json({ message: "Settlement request not found for this receiver" });
    }

    const fromUserId = participantId(targetSettlement.from);
    const payerIsMember = group.members.some(member => member.user.toString() === fromUserId);
    if (!payerIsMember) {
      return res.status(400).json({ message: "Both users must still be members of this group" });
    }

    const expired = targetSettlement.status === "expired";
    if (expired) {
      if (reviewExpired !== true) {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
        reservedGroupId = null;
        return res.status(409).json({ message: "This request is no longer pending. Open Settle Up to review the original transfer." });
      }
      const latest = await Settlement.findOne({ group: groupId, from: fromUserId, to: req.user.id })
        .sort({ createdAt: -1, _id: -1 }).select("_id").lean();
      if (String(latest?._id) !== String(settlementId)) {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
        reservedGroupId = null;
        return res.status(409).json({ message: "A newer payment attempt exists. Check that attempt and the confirmed payments in the Group Statement." });
      }
      // Confirm the original transfer amount even if the current debt has changed.
      // The ledger applies the full receipt and carries any surplus into the balance.
    }

    const { upiReference } = targetSettlement;
    if ((expired || targetSettlement.status === "pending") && upiReference) {
      const duplicate = await findRecordedUpiReference({
        from: fromUserId, to: req.user.id, upiReference, status: "confirmed", exclude: settlementId,
      });
      if (duplicate) {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
        reservedGroupId = null;
        return res.status(409).json(duplicateUpiConfirmation);
      }
    }

    const activity = newGroupActivity(req.user.id, "settlement_confirmed", {
      amount: targetSettlement.amount, fromName: targetSettlement.from?.name, fromId: targetSettlement.from?._id,
    });
    // Compare-and-set prevents confirm, reject, cancel, or expiry from
    // overwriting one another. Repeating a completed confirmation returns
    // the same record and cannot confirm a later request from this payer.
    const settlement = await Settlement.findOneAndUpdate(
      {
        _id: settlementId,
        group: groupId,
        from: fromUserId,
        to: req.user.id,
        status: expired ? "expired" : "pending",
      },
      {
        $set: {
          status: "confirmed",
          confirmationAlertPending: activity.createdAt,
          ...(upiReference && { upiCreditFingerprint: fingerprintUpiCredit(fromUserId, req.user.id, upiReference) }),
        },
        $unset: { requestAlertPending: 1 },
        $push: { pendingActivity: activity },
      },
      { returnDocument: "after" },
    ).select("+confirmationAlertPending");

    if (!settlement) {
      const current = await Settlement.findOne({
        _id: settlementId,
        group: groupId,
        from: fromUserId,
        to: req.user.id,
      })
        .populate("from", "name email upiId")
        .populate("to", "name email upiId");
      if (current?.status === "confirmed") {
        // Repair the linked schedule if the previous request stopped after
        // confirming the settlement but before completing the schedule.
        await completeLinkedSchedule(current, req.user.id);
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
        reservedGroupId = null;
        await syncPendingActivity(Settlement, { _id: current._id, group: current.group }).catch(error =>
          console.error("Could not recover confirmation activity:", error.message));
        await publishPaymentRequestClosed(current);
        return res.json(current);
      }
      return res.status(409).json({ message: "This settlement is no longer pending and cannot be confirmed" });
    }

    await completeLinkedSchedule(settlement, req.user.id);

    const populated = await Settlement.findById(settlement._id)
      .populate("from", "name email upiId")
      .populate("to", "name email upiId");

    // Keep payer-provided references out of group-wide socket broadcasts.
    const settlementEvent = populated.toObject();
    delete settlementEvent.upiReference;
    await safeEmit(groupId, "settlement_done", settlementEvent);
    await releaseGroupWrite(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    await Promise.all([
      publishGroupActivity(Settlement, settlement, activity),
      publishPaymentRequestClosed(settlement),
      publishPaymentAlert(settlement, "confirmed"),
    ]);
    return res.json(populated);
  } catch (error) {
    if (isDuplicateUpiCredit(error)) return res.status(409).json(duplicateUpiConfirmation);
    console.error("Error confirming settlement:", error);
    return res.status(500).json({ message: "Internal server error" });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release confirmation group write reservation:", releaseError);
      }
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CANCEL / UNDO SETTLEMENT REQUEST (payer only, only while still pending)
// ─────────────────────────────────────────────────────────────────────────────
const handlePayerCancel = async (req, res) => {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  const finishCancellation = async (settlement) => {
    await releaseGroupWrite(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    await publishPaymentRequestClosed(settlement);
    await safeEmit(settlement.group, "settlement_undone", {
      fromId: req.user.id,
      toId: settlement.to.toString(),
    });
    return res.json({ message: "Settlement request cancelled successfully", settlement });
  };
  try {
    const { groupId, settlementId, reviewExpired } = req.body || {};
    if (!mongoose.isValidObjectId(groupId) || !mongoose.isValidObjectId(settlementId)) {
      return res.status(400).json({ message: "Invalid group or settlement id" });
    }

    const group = await reserveGroupWrite(groupId, req.user.id);
    if (!group) {
      const failure = await groupWriteFailure(groupId, req.user.id);
      return res.status(failure.status).json({ message: failure.message });
    }
    reservedGroupId = group._id;
    reservedMutationToken = group.$locals.financialMutationToken;

    await repairPaymentScheduleLinks(group._id, req.user.id);
    await autoExpirePendingSettlements(groupId);
    const targetSettlement = await Settlement.findOne({
      _id: settlementId,
      group: groupId,
    }).select("from");
    if (!targetSettlement || targetSettlement.from.toString() !== req.user.id) {
      return res.status(404).json({ message: "Settlement request not found for this payer" });
    }

    const settlement = await Settlement.findOneAndUpdate(
      {
        _id: settlementId,
        group: groupId,
        from: req.user.id,
        status: reviewExpired === true ? "expired" : "pending",
      },
      { $set: { status: "cancelled" }, $unset: { requestAlertPending: 1 } },
      { returnDocument: "after" },
    );

    if (!settlement) {
      const current = await Settlement.findOne({
        _id: settlementId,
        group: groupId,
        from: req.user.id,
      });
      if (current?.status === "cancelled") {
        await restoreLinkedSchedule(current._id);
        return await finishCancellation(current);
      }
      return res.status(409).json({ message: "This settlement is no longer pending and cannot be cancelled" });
    }

    await restoreLinkedSchedule(settlement._id);

    await ActivityLog.create({
      group: groupId,
      actor: req.user.id,
      type: "settlement_cancelled",
      meta: { amount: settlement.amount, toId: settlement.to },
    }).catch(error => console.error("Could not record settlement-cancelled activity:", error));

    return await finishCancellation(settlement);
  } catch (error) {
    console.error("Error cancelling settlement request:", error);
    return res.status(500).json({ message: "Internal server error" });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release cancellation group write reservation:", releaseError);
      }
    }
  }
};

router.delete("/settle", requireVerified, handlePayerCancel);
router.post("/cancel", requireVerified, handlePayerCancel);

// ─────────────────────────────────────────────────────────────────────────────
// REJECT SETTLEMENT REQUEST (receiver only, only while still pending)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/reject", requireVerified, async (req, res) => {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  try {
    const { groupId, settlementId, reason, reviewExpired } = req.body || {};
    if (!mongoose.isValidObjectId(groupId) || !mongoose.isValidObjectId(settlementId)) {
      return res.status(400).json({ message: "Invalid group or settlement id" });
    }

    const group = await reserveGroupWrite(groupId, req.user.id);
    if (!group) {
      const failure = await groupWriteFailure(groupId, req.user.id);
      return res.status(failure.status).json({ message: failure.message });
    }
    reservedGroupId = group._id;
    reservedMutationToken = group.$locals.financialMutationToken;

    await repairPaymentScheduleLinks(group._id, req.user.id);
    await autoExpirePendingSettlements(groupId);
    const targetSettlement = await Settlement.findOne({
      _id: settlementId,
      group: groupId,
      to: req.user.id,
    }).select("from");
    if (!targetSettlement) {
      return res.status(404).json({ message: "Settlement request not found for this receiver" });
    }

    const fromUserId = targetSettlement.from.toString();
    const payerIsMember = group.members.some(member => member.user.toString() === fromUserId);
    if (!payerIsMember) {
      return res.status(400).json({ message: "Both users must still be members of this group" });
    }

    const settlement = await Settlement.findOneAndUpdate(
      {
        _id: settlementId,
        group: groupId,
        from: fromUserId,
        to: req.user.id,
        status: reviewExpired === true ? "expired" : "pending",
      },
      {
        $set: {
          status: "rejected",
          rejectionReason: String(reason || "Payment not received or amount mismatch").slice(0, 240),
        },
        $unset: { requestAlertPending: 1 },
      },
      { returnDocument: "after" },
    ).populate("from", "name");

    if (!settlement) {
      const current = await Settlement.findOne({
        _id: settlementId,
        group: groupId,
        from: fromUserId,
        to: req.user.id,
      }).populate("from", "name");
      if (current?.status === "rejected") {
        await restoreLinkedSchedule(current._id);
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
        reservedGroupId = null;
        await publishPaymentRequestClosed(current);
        return res.json({ message: "Settlement request rejected", settlement: current });
      }
      return res.status(409).json({ message: "This settlement is no longer pending and cannot be rejected" });
    }

    await restoreLinkedSchedule(settlement._id);

    await ActivityLog.create({
      group: groupId,
      actor: req.user.id,
      type: "settlement_rejected",
      meta: {
        amount: settlement.amount,
        fromId: fromUserId,
        fromName: settlement.from?.name,
        reason: settlement.rejectionReason,
      },
    }).catch(error => console.error("Could not record settlement-rejected activity:", error));

    await releaseGroupWrite(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    await publishPaymentRequestClosed(settlement);
    await safeEmit(groupId, "settlement_undone", {
      fromId: fromUserId,
      toId: req.user.id,
    });
    return res.json({ message: "Settlement request rejected", settlement });
  } catch (error) {
    console.error("Error rejecting settlement request:", error);
    return res.status(500).json({ message: "Internal server error" });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release rejection group write reservation:", releaseError);
      }
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PAYMENT SCHEDULES (a future repayment agreement; does not clear debt)
// ─────────────────────────────────────────────────────────────────────────────
router.get("/schedules/:groupId", requireVerified, async (req, res) => {
  try {
    const group = await Group.findById(req.params.groupId);
    if (!group) return res.status(404).json({ message: "Group not found" });
    const isMember = group.members.some((member) => member.user?.toString() === req.user.id);
    if (!isMember) return res.status(403).json({ message: "You are not a member of this group" });

    await repairPaymentScheduleLinks(group._id, req.user.id, true);
    const schedules = await SettlementSchedule.find({
      group: req.params.groupId,
      active: true,
      $or: [{ from: req.user.id }, { to: req.user.id }],
    })
      .populate("from", "name email upiId")
      .populate("to", "name email upiId")
      .sort({ dueDate: 1, createdAt: -1 });

    const today = getDateInTimeZone(req.query.timeZone);
    const tomorrow = addDaysToDateOnly(today, 1);
    res.json({
      schedules: schedules.map((schedule) => {
        const dueDateOnly = schedule.dueDate.toISOString().slice(0, 10);
        return {
          ...schedule.toObject(),
          dueDateOnly,
          dueStatus: dueDateOnly < today ? "overdue" : dueDateOnly === today ? "due_today" : dueDateOnly === tomorrow ? "due_tomorrow" : "upcoming",
        };
      }),
    });
  } catch (error) {
    console.error("Error fetching payment schedules:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

router.post("/schedule", requireVerified, (_req, res) => {
  res.status(410).json({ message: "New payment proposals have been retired. Use Remind me to pay in Settle Up." });
});

router.post("/schedule/:scheduleId/respond", requireVerified, async (req, res) => {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  try {
    const { action, reason } = req.body || {};
    if (!["accept", "reject"].includes(action)) {
      return res.status(400).json({ message: "Action must be accept or reject" });
    }
    if (!mongoose.isValidObjectId(req.params.scheduleId)) {
      return res.status(400).json({ message: "Invalid payment schedule id" });
    }

    const proposedSchedule = await SettlementSchedule.findOne({
      _id: req.params.scheduleId, to: req.user.id, status: "proposed", active: true,
    });
    if (!proposedSchedule) {
      return res.status(404).json({ message: "No proposed payment schedule found for you to respond to" });
    }

    const group = await reserveGroupWrite(proposedSchedule.group, req.user.id);
    if (!group) {
      const failure = await groupWriteFailure(proposedSchedule.group, req.user.id);
      return res.status(failure.status).json({ message: failure.message });
    }
    reservedGroupId = group._id;
    reservedMutationToken = group.$locals.financialMutationToken;

    const bothParticipantsAreMembers = group.members.some(member => member.user.toString() === proposedSchedule.from.toString())
      && group.members.some(member => member.user.toString() === proposedSchedule.to.toString());
    if (!bothParticipantsAreMembers) {
      return res.status(403).json({ message: "Both participants must remain members of this group" });
    }

    const update = action === "accept"
      ? { $set: { status: "accepted", respondedAt: new Date() } }
      : { $set: { status: "rejected", active: false, respondedAt: new Date(), responseReason: String(reason || "Declined").slice(0, 240) } };
    const schedule = await SettlementSchedule.findOneAndUpdate(
      { _id: proposedSchedule._id, to: req.user.id, status: "proposed", active: true },
      update,
      { returnDocument: "after" },
    ).populate("from to", "name email upiId");
    if (!schedule) {
      return res.status(404).json({ message: "No proposed payment schedule found for you to respond to" });
    }

    safeEmitSchedule(schedule, action === "accept" ? "schedule_accepted" : "schedule_rejected");
    await ActivityLog.create({
      group: schedule.group, actor: req.user.id,
      type: action === "accept" ? "schedule_accepted" : "schedule_rejected",
      meta: { amount: schedule.amount, fromId: schedule.from?._id?.toString(), toId: schedule.to?._id?.toString(), dueDate: schedule.dueDate.toISOString().slice(0, 10) },
    }).catch(error => console.error("Could not record schedule-response activity:", error));
    await releaseGroupWrite(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    return res.json(schedule);
  } catch (error) {
    console.error("Error responding to payment schedule:", error);
    return res.status(500).json({ message: "Internal server error" });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release schedule-response group write reservation:", releaseError);
      }
    }
  }
});

router.post("/schedule/:scheduleId/cancel", requireVerified, async (req, res) => {
  let reservedGroupId = null;
  let reservedMutationToken = null;
  try {
    if (!mongoose.isValidObjectId(req.params.scheduleId)) {
      return res.status(400).json({ message: "Invalid payment schedule id" });
    }
    const cancellableSchedule = await SettlementSchedule.findOne({
      _id: req.params.scheduleId,
      $or: [{ from: req.user.id }, { to: req.user.id }],
      active: true,
      status: { $in: ["proposed", "accepted"] },
    });
    if (!cancellableSchedule) {
      return res.status(404).json({ message: "No cancellable payment schedule found" });
    }
    if (
      cancellableSchedule.status === "accepted" &&
      cancellableSchedule.dueDate.toISOString().slice(0, 10) < getDateInTimeZone(cancellableSchedule.timeZone)
    ) {
      return res.status(409).json({
        message: "An overdue repayment schedule cannot be cancelled. Record the payment once it has been sent.",
      });
    }

    const group = await reserveGroupWrite(cancellableSchedule.group, req.user.id);
    if (!group) {
      const failure = await groupWriteFailure(cancellableSchedule.group, req.user.id);
      return res.status(failure.status).json({ message: failure.message });
    }
    reservedGroupId = group._id;
    reservedMutationToken = group.$locals.financialMutationToken;

    const bothParticipantsAreMembers = group.members.some(member => member.user.toString() === cancellableSchedule.from.toString())
      && group.members.some(member => member.user.toString() === cancellableSchedule.to.toString());
    if (!bothParticipantsAreMembers) {
      return res.status(403).json({ message: "Both participants must remain members of this group" });
    }

    const schedule = await SettlementSchedule.findOneAndUpdate(
      { _id: cancellableSchedule._id, active: true, status: { $in: ["proposed", "accepted"] } },
      { $set: { status: "cancelled", active: false, respondedAt: new Date() } },
      { returnDocument: "after" },
    ).populate("from to", "name email upiId");
    if (!schedule) return res.status(404).json({ message: "No cancellable payment schedule found" });

    safeEmitSchedule(schedule, "schedule_cancelled");
    await ActivityLog.create({
      group: schedule.group, actor: req.user.id, type: "schedule_cancelled",
      meta: { amount: schedule.amount, fromId: schedule.from?._id?.toString(), toId: schedule.to?._id?.toString() },
    }).catch(error => console.error("Could not record schedule-cancelled activity:", error));
    await releaseGroupWrite(reservedGroupId, reservedMutationToken);
    reservedGroupId = null;
    return res.json(schedule);
  } catch (error) {
    console.error("Error cancelling payment schedule:", error);
    return res.status(500).json({ message: "Internal server error" });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseGroupWrite(reservedGroupId, reservedMutationToken);
      } catch (releaseError) {
        console.error("Could not release schedule-cancellation group write reservation:", releaseError);
      }
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET ACTIVITY LOG FOR A GROUP
// ─────────────────────────────────────────────────────────────────────────────
router.get('/group/:groupId/activity', async (req, res) => {
  try {
    const { groupId } = req.params;
    const limit = Math.min(parseInt(req.query.limit) || 30, 100);
    const skip  = parseInt(req.query.skip) || 0;

    const group = await Group.findById(groupId).select("+privateUntilVerified");
    if (!group) return res.status(404).json({ message: 'Group not found' });

    const isMember = group.members.some(m => m.user.toString() === req.user.id);
    if (!isMember) return res.status(403).json({ message: 'Not a member of this group' });
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);
    if (group.isDeleting) return res.status(409).json({ message: "Activity is unavailable while this group is being deleted." });

    await syncGroupActivity(group._id);

    const scheduleActivityTypes = [
      "schedule_proposed",
      "schedule_accepted",
      "schedule_rejected",
      "schedule_cancelled",
      "schedule_completed",
    ];
    const activityVisibilityQuery = {
      group: groupId,
      $or: [
        { type: { $nin: scheduleActivityTypes } },
        {
          type: { $in: scheduleActivityTypes },
          $or: [
            { actor: req.user.id },
            { "meta.fromId": req.user.id },
            { "meta.toId": req.user.id },
          ],
        },
      ],
    };
    if (req.query.view === "important") {
      activityVisibilityQuery.type = { $ne: "expense_added" };
    }

    const [logs, total] = await Promise.all([
      ActivityLog.find(activityVisibilityQuery)
        .populate('actor', 'name email')
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
      ActivityLog.countDocuments(activityVisibilityQuery),
    ]);

    if (!await Group.exists({ _id: group._id, "members.user": req.user.id, isDeleting: { $ne: true } })) {
      return res.status(409).json({ message: "Activity is unavailable because the group changed." });
    }
    res.json({ logs, total, hasMore: skip + limit < total });
  } catch (error) {
    console.error("Error fetching activity log:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

export default router;
