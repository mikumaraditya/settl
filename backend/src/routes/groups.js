import express from 'express';
import mongoose from 'mongoose';
import { randomUUID, createHash } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { createRateLimitStore } from '../config/rateLimitStore.js';
import Group from '../models/Group.js';
import User from '../models/User.js';
import Expense from '../models/Expense.js';
import Settlement from '../models/Settlement.js';
import PreparedUpiTransfer from '../models/PreparedUpiTransfer.js';
import ActivityLog from '../models/ActivityLog.js';
import Message from '../models/Message.js';
import SettlementSchedule from '../models/SettlementSchedule.js';
import protect from '../middleware/auth.js';
import requireVerified, { canExploreGroup, verificationRequired } from '../middleware/requireVerified.js';
import { getIO, revokeGroupMemberAccess } from '../socket.js';
import { clearGroupAlerts } from '../services/notifications.js';
import { archiveGroupUpiCredits } from '../services/upiCredits.js';
import { participantId, splitUnconfirmedPayments } from '../utils/expiredPayments.js';
import simplifyDebts, { computeBalances, getPaymentTransactions } from '../utils/debtSimplify.js';

const router = express.Router();

function hasUnresolvedPreparedTransfer(prepared, settlements) {
  const recorded = new Set(settlements.filter(payment => payment.idempotencyKey)
    .map(payment => `${payment.from}:${payment.idempotencyKey}`));
  return prepared.some(transfer => !recorded.has(`${transfer.payer}:${transfer.intentKey}`));
}

const notifyGroupMembersChanged = (groupId, removedUserId = null, addedUserId = null) => {
  try {
    const rooms = [String(groupId)];
    if (removedUserId) {
      revokeGroupMemberAccess(groupId, removedUserId);
      rooms.push(`user:${removedUserId}`);
    }
    if (addedUserId) rooms.push(`user:${addedUserId}`);
    getIO().to(rooms).emit("group_members_updated", {
      groupId: groupId.toString(),
      removedUserId: removedUserId ? String(removedUserId) : null,
    });
  } catch (socketError) {
    console.warn("Group membership refresh could not be broadcast:", socketError.message);
  }
};

const notifyGroupDeleted = (groupId) => {
  try {
    getIO().to(groupId.toString()).emit("group_deleted", { groupId: groupId.toString() });
  } catch (socketError) {
    console.warn("Group deletion refresh could not be broadcast:", socketError.message);
  }
};

router.use(protect);

const groupOwner = group => group.owner ?? group.createdBy;
const memberFields = "name email upiId isEmailVerified";
const groupAdminPopulation = [
  { path: "members.user", select: memberFields },
  { path: "pendingInvitations.user", select: "name email" },
];
const matchGroupOwner = group => group.owner
  ? { owner: group.owner }
  : { owner: null, createdBy: group.createdBy };

const groupCreateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => req.user.id,
  store: createRateLimitStore("groups-create"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many groups created. Please try again in an hour." },
});

export const acquireMembershipMutation = async (groupId) => {
  const now = new Date();
  const token = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + 5 * 60 * 1000);

  const group = await Group.findOneAndUpdate(
    {
      _id: groupId,
      isDeleting: { $ne: true },
      $and: [
        {
          $or: [
            { membershipMutation: { $ne: true } },
            {
              membershipMutation: true,
              membershipMutationExpiresAt: { $type: "date", $lte: now },
            },
            {
              membershipMutation: true,
              $or: [
                { membershipMutationExpiresAt: null },
                { membershipMutationExpiresAt: { $exists: false } },
              ],
            },
          ],
        },
        {
          $or: [
            { financialMutationId: { $in: [null, ""] } },
            { financialMutationExpiresAt: { $type: "date", $lte: now } },
          ],
        },
        {
          $or: [
            { activeMutations: 0 },
            { activeMutations: { $exists: false } },
            {
              activeMutations: { $gt: 0 },
              mutationExpiresAt: { $type: "date", $lte: now },
            },
          ],
        },
      ],
    },
    {
      $set: {
        membershipMutation: true,
        membershipMutationId: token,
        membershipMutationExpiresAt: leaseExpiresAt,
        activeMutations: 0,
        mutationExpiresAt: null,
      },
    },
    { returnDocument: "after" },
  ).select("+pendingInvitations");

  return group ? { group, token } : null;
};

export const releaseMembershipMutation = async (groupId, token) => {
  if (!groupId || !token) return;
  await Group.updateOne(
    {
      _id: groupId,
      membershipMutation: true,
      membershipMutationId: token,
    },
    {
      $set: {
        membershipMutation: false,
        membershipMutationId: null,
        membershipMutationExpiresAt: null,
      },
    },
  );
};

export async function activateVerifiedGroupInvitations(userId) {
  try {
    const groupIds = await Group.distinct("_id", { "pendingInvitations.user": userId, isDeleting: { $ne: true } });
    if (!groupIds.length) return;
    const user = await User.findOne({ _id: userId, isEmailVerified: true }).select("name email").lean();
    if (!user) return;
    for (const groupId of groupIds) {
      const reservation = await acquireMembershipMutation(groupId);
      if (!reservation) continue;
      try {
        const { group, token } = reservation;
        const invite = group.pendingInvitations?.find(item => String(item.user) === String(userId));
        if (!invite) continue;
        const isMember = group.members.some(member => String(member.user) === String(userId));
        const promoted = await Group.updateOne({
          _id: groupId, isDeleting: { $ne: true }, membershipMutationId: token,
          "pendingInvitations.user": userId,
        }, {
          $pull: { pendingInvitations: { user: userId } },
          ...(!isMember && { $push: { members: { user: userId, role: "member" } }, $unset: { privateUntilVerified: 1 } }),
        });
        if (promoted.modifiedCount && !isMember) {
          void recordMemberAdded(groupId, invite.invitedBy, user);
          notifyGroupMembersChanged(groupId, null, userId);
        }
      } finally {
        await releaseMembershipMutation(groupId, reservation.token);
      }
    }
  } catch (error) {
    // The invitation stays queued if verification finishes during a group write or outage.
    console.error("Could not activate pending group invitations:", error.message);
  }
}

const membershipMutationConflict = async (groupId) => {
  const current = await Group.findById(groupId).select("isDeleting membershipMutation membershipMutationExpiresAt activeMutations mutationExpiresAt");
  if (!current) {
    return { status: 404, message: "Group not found" };
  }
  if (current.isDeleting) {
    return { status: 409, message: "This group is being deleted and cannot be changed" };
  }
  return {
    status: 409,
    message: "This group is being updated. Please wait a moment and try again.",
  };
};

// CREATE GROUP
const prepareGroupCreateRequest = async (req, res, next) => {
  try {
    const rawName = req.body?.name;
    const rawDescription = req.body?.description;
    const name = typeof rawName === "string" ? rawName.trim() : "";
    const description = typeof rawDescription === "string" ? rawDescription.trim() : "";

    if (!name) return res.status(400).json({ message: "Group name is required" });
    if (name.length > 80) {
      return res.status(400).json({ message: "Group name cannot exceed 80 characters" });
    }
    if (description.length > 280) {
      return res.status(400).json({ message: "Group description cannot exceed 280 characters" });
    }

    const rawIdempotencyKey = req.get("Idempotency-Key");
    const idempotencyKey = typeof rawIdempotencyKey === "string"
      ? rawIdempotencyKey.trim()
      : null;
    if (idempotencyKey && !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
      return res.status(400).json({ message: "Invalid group idempotency key" });
    }

    const idempotencyHash = idempotencyKey
      ? createHash("sha256").update(JSON.stringify({ name, description })).digest("hex")
      : null;
    req.groupCreatePayload = { name, description, idempotencyKey, idempotencyHash };

    // Replay before rate limiting: a retry is not a new group creation.
    if (idempotencyKey) {
      const existing = await Group.findOne({
        createdBy: req.user.id,
        idempotencyKey,
      }).select("+privateUntilVerified");
      if (existing) {
        if (!canExploreGroup(req, existing)) return res.status(403).json(verificationRequired);
        if (existing.idempotencyHash !== idempotencyHash) {
          return res.status(409).json({
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "This group creation request key was already used for different details.",
          });
        }
        return res.status(200).json(existing);
      }
    }

    return groupCreateLimiter(req, res, next);
  } catch (error) {
    console.error("Could not prepare group creation request:", error);
    return res.status(500).json({ message: "We could not create this group. Please try again." });
  }
};

router.post("/", prepareGroupCreateRequest, async (req, res) => {
  const { name, description, idempotencyKey, idempotencyHash } = req.groupCreatePayload;

  try {
    let group;
    try {
      group = await Group.create({
        name,
        description,
        createdBy: req.user.id,
        privateUntilVerified: !req.sessionAccount.isEmailVerified,
        members: [{ user: req.user.id, role: "admin" }],
        ...(idempotencyKey ? { idempotencyKey, idempotencyHash } : {}),
      });
    } catch (createError) {
      // Concurrent identical requests can both pass the initial lookup.
      // The unique index makes the second writer replay the first record.
      if (idempotencyKey && createError?.code === 11000) {
        const existing = await Group.findOne({
          createdBy: req.user.id,
          idempotencyKey,
        }).select("+privateUntilVerified");
        if (existing) {
          if (!canExploreGroup(req, existing)) return res.status(403).json(verificationRequired);
          if (existing.idempotencyHash !== idempotencyHash) {
            return res.status(409).json({
              code: "IDEMPOTENCY_KEY_REUSED",
              message: "This group creation request key was already used for different details.",
            });
          }
          return res.status(200).json(existing);
        }
      }
      throw createError;
    }

    ActivityLog.create({
      group: group._id,
      actor: req.user.id,
      type: "group_created",
      meta: { groupName: group.name },
    }).catch(error => console.error("Could not record group-created activity:", error));

    return res.status(201).json(group);
  } catch (error) {
    console.error("Error creating group:", error);
    if (error.name === "ValidationError" || error.name === "CastError") {
      return res.status(400).json({ message: "Please check the group details and try again" });
    }
    return res.status(500).json({ message: "We could not create this group. Please try again." });
  }
});

// GET ALL GROUPS FOR LOGGED IN USER
router.get("/", async (req, res) => {
  try {
    if (req.sessionAccount.isEmailVerified) await activateVerifiedGroupInvitations(req.user.id);
    const groups = await Group.find({
      "members.user": req.user.id,
      ...(!req.sessionAccount.isEmailVerified && { privateUntilVerified: true, members: { $size: 1 } }),
      $or: [
        { isDeleting: { $ne: true } },
        { owner: req.user.id },
        { owner: null, createdBy: req.user.id },
      ],
    }).select("+privateUntilVerified").populate("members.user", memberFields);

    res.json(groups.filter(group => canExploreGroup(req, group)));
  } catch (error) {
    console.error("Error fetching groups:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// GET SINGLE GROUP
router.get("/:id", async (req, res) => {
  try {
    const group = await Group.findById(req.params.id).select("+pendingInvitations +privateUntilVerified").populate("members.user", memberFields);

    if (group?.isDeleting && String(groupOwner(group)) === req.user.id) {
      return res.status(409).set("Cache-Control", "no-store").json({
        code: "GROUP_DELETION_PENDING", name: group.name,
        message: "This group is still being deleted. Resume deletion to finish.",
      });
    }
    if (!group || group.isDeleting) {
      return res.status(404).json({ message: "Group not found" });
    }

    const membership = group.members.find(
      (member) => member.user?._id?.toString() === req.user.id,
    );
    if (!membership) {
      return res.status(403).json({ message: "You are not a member of this group" });
    }
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);

    if (membership.role === "admin") {
      await group.populate("pendingInvitations.user", "name email");
      return res.json(group);
    }
    const response = group.toObject();
    delete response.pendingInvitations;
    res.json(response);
  } catch (error) {
    console.error("Error fetching single group:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

router.get("/:id/statement", async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid group ID" });
    const group = await Group.findById(id).select("name members isDeleting owner createdBy +privateUntilVerified").lean();
    if (!group) return res.status(404).json({ message: "Group not found" });
    const memberIds = new Set(group.members.filter(member => member.user).map(member => String(member.user)));
    if (!memberIds.has(req.user.id)) {
      return res.status(403).json({ message: "Only group members can view this statement" });
    }
    if (!canExploreGroup(req, group)) return res.status(403).json(verificationRequired);
    if (group.isDeleting) return res.status(409).json({ message: "The statement is unavailable while this group is being deleted." });

    const [expenses, allPayments] = await Promise.all([
      Expense.find({ group: id }).select("description amount paidBy splits createdAt").sort({ createdAt: -1, _id: -1 }).lean(),
      Settlement.find({ group: id })
        .select("amount from to status createdAt updatedAt").sort({ updatedAt: -1, _id: -1 }).lean(),
    ]);
    const payments = allPayments.filter(payment => !payment.status || payment.status === "confirmed");
    const { pending: pendingPayments, expired: expiredPayments } = splitUnconfirmedPayments(allPayments);
    const heldPayments = [...pendingPayments, ...expiredPayments];
    const balances = computeBalances(expenses, payments);
    const { payableTransactions } = getPaymentTransactions(expenses, payments, heldPayments);
    const available = {};
    for (const { from, to, amount } of payableTransactions) {
      const paise = Math.round(amount * 100);
      available[from] = (available[from] || 0) - paise;
      available[to] = (available[to] || 0) + paise;
    }
    const userIds = new Set([...memberIds, ...Object.keys(balances)]);
    for (const { from, to } of heldPayments) {
      userIds.add(String(from));
      userIds.add(String(to));
    }
    const people = await User.find({ _id: { $in: [...userIds] } }).select("name").lean();
    if (!await Group.exists({ _id: id, isDeleting: { $ne: true }, "members.user": req.user.id })) {
      return res.status(409).json({ message: "The statement is unavailable because the group changed." });
    }
    const names = new Map(people.map(person => [String(person._id), person.name]));
    const name = userId => names.get(String(userId)) || "Former member";

    const paymentRow = (payment, date) => ({
      id: payment._id, amount: payment.amount, from: name(payment.from),
      to: name(payment.to), fromId: payment.from, toId: payment.to, date,
    });
    res.set("Cache-Control", "private, no-store");
    return res.json({
      groupName: group.name,
      expenses: expenses.map(expense => ({
        id: expense._id, description: expense.description, amount: expense.amount,
        payer: name(expense.paidBy), payerId: expense.paidBy, date: expense.createdAt,
      })),
      payments: payments.map(payment => paymentRow(payment, payment.updatedAt || payment.createdAt)),
      pendingPayments: pendingPayments.map(payment => paymentRow(payment, payment.createdAt)),
      expiredPayments: expiredPayments.map(payment => paymentRow(payment, payment.createdAt)),
      balances: [...userIds].filter(userId => memberIds.has(userId) || balances[userId]).map(userId => ({
        id: userId, name: name(userId), paise: balances[userId] || 0, availablePaise: available[userId] || 0,
      })),
    });
  } catch (error) {
    console.error("Error fetching group statement:", error);
    return res.status(500).json({ message: "Could not load the group statement" });
  }
});

function recordMemberAdded(group, actor, user) {
  return ActivityLog.create({
    group, actor, type: "member_added",
    meta: { memberName: user.name, memberEmail: user.email },
  }).catch(error => console.error("Could not record member-added activity:", error));
}

async function addGroupMember({ group, token }, requesterId, email) {
  const requester = group.members.find(member => member.user.toString() === requesterId);
  if (!requester || requester.role !== "admin") {
    return { status: 403, body: { message: "Only group admins can add members" } };
  }

  const userToAdd = await User.findOne({ email }).select("name email isEmailVerified").lean();
  if (!userToAdd) {
    return { status: 404, body: { message: "No Settl account was found with that email. Ask them to register first." } };
  }

  if (group.members.some(member => member.user.toString() === userToAdd._id.toString())) {
    return { status: 409, body: { message: "This person is already a member of the group" } };
  }

  const needsVerification = userToAdd.isEmailVerified !== true;
  if (needsVerification && group.pendingInvitations?.some(invite => String(invite.user) === String(userToAdd._id))) {
    return { status: 202, body: await group.populate(groupAdminPopulation), pendingUserId: userToAdd._id };
  }

  // The membership lock serializes group edits; the query also checks the
  // target is not already present so duplicate requests cannot add twice.
  const updated = await Group.findOneAndUpdate(
    {
      _id: group._id,
      isDeleting: { $ne: true },
      membershipMutation: true,
      membershipMutationId: token,
      "members.user": { $ne: userToAdd._id },
      members: {
        $elemMatch: { user: requesterId, role: "admin" },
      },
    },
    needsVerification
      ? { $push: { pendingInvitations: { user: userToAdd._id, invitedBy: requesterId } } }
      : {
        $push: { members: { user: userToAdd._id, role: "member" } },
        $pull: { pendingInvitations: { user: userToAdd._id } },
        $unset: { privateUntilVerified: 1 },
      },
    { returnDocument: "after" },
  ).select("+pendingInvitations").populate(groupAdminPopulation);

  if (!updated) {
    const latest = await Group.findById(group._id);
    if (!latest) {
      return { status: 404, body: { message: "Group not found" } };
    }
    if (latest.isDeleting) {
      return { status: 409, body: { message: "This group is being deleted and can no longer accept members" } };
    }
    if (latest.members.some(member => member.user.toString() === userToAdd._id.toString())) {
      return { status: 409, body: { message: "This person is already a member of the group" } };
    }
    return { status: 403, body: { message: "Your admin permission changed. Refresh the group and try again." } };
  }

  if (needsVerification) {
    notifyGroupMembersChanged(group._id);
    return { status: 202, body: updated, pendingUserId: userToAdd._id };
  }
  void recordMemberAdded(group._id, requesterId, userToAdd);
  notifyGroupMembersChanged(group._id, null, userToAdd._id);
  return { status: 201, body: updated };
}

// ADD MEMBER TO GROUP (admin only)
router.post("/:id/members", requireVerified, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid group id" });
    }

    const rawEmail = req.body?.email;
    if (typeof rawEmail !== "string") {
      return res.status(400).json({ message: "Enter the email address of the person to add" });
    }
    const email = rawEmail.trim().toLowerCase();
    if (
      !email ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return res.status(400).json({ message: "Enter a valid email address" });
    }

    const reservation = await acquireMembershipMutation(req.params.id);
    if (!reservation) {
      const conflict = await membershipMutationConflict(req.params.id);
      return res.status(conflict.status).json({ message: conflict.message });
    }
    let result;
    try {
      result = await addGroupMember(reservation, req.user.id, email);
    } finally {
      await releaseMembershipMutation(reservation.group._id, reservation.token);
    }
    if (result.pendingUserId) void activateVerifiedGroupInvitations(result.pendingUserId);
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("Error adding member to group:", error);
    if (error.name === "CastError" || error.name === "ValidationError") {
      return res.status(400).json({ message: "Please check the member details and try again" });
    }
    return res.status(500).json({ message: "We could not add this member. Please try again." });
  }
});

router.patch("/:id/ownership", requireVerified, async (req, res) => {
  const { id } = req.params;
  const { memberId } = req.body || {};
  if (!mongoose.isObjectIdOrHexString(id) || typeof memberId !== "string" || !mongoose.isObjectIdOrHexString(memberId)) {
    return res.status(400).json({ message: "Choose a valid group member." });
  }
  const nextOwnerId = memberId.toLowerCase();
  try {
    const reservation = await acquireMembershipMutation(id);
    if (!reservation) {
      const conflict = await membershipMutationConflict(id);
      return res.status(conflict.status).json({ message: conflict.message });
    }
    const { group, token } = reservation;
    let updated;
    let nextOwner;
    try {
      const owner = group.members.find(member => String(member.user) === req.user.id);
      if (String(groupOwner(group)) !== req.user.id || owner?.role !== "admin") {
        return res.status(403).json({ message: "Only the group owner can transfer ownership." });
      }
      if (nextOwnerId === req.user.id || !group.members.some(member => String(member.user) === nextOwnerId)) {
        return res.status(400).json({ message: "Choose another current group member." });
      }
      nextOwner = await User.findOne({ _id: nextOwnerId, isEmailVerified: true }).select("name").lean();
      if (!nextOwner) {
        return res.status(409).json({ message: "This member must verify their email before taking ownership." });
      }
      updated = await Group.findOneAndUpdate({
        _id: group._id, ...matchGroupOwner(group), membershipMutation: true, membershipMutationId: token,
      }, {
        $set: {
          owner: nextOwner._id, "members.$[former].role": "member", "members.$[next].role": "admin",
          membershipMutation: false, membershipMutationId: null, membershipMutationExpiresAt: null,
        },
      }, {
        returnDocument: "after",
        arrayFilters: [{ "former.user": owner.user }, { "next.user": nextOwner._id }],
      });
    } finally {
      if (!updated) await releaseMembershipMutation(group._id, token);
    }
    if (!updated) {
      return res.status(409).json({ message: "Group ownership changed. Refresh the group and try again." });
    }
    await ActivityLog.create({
      group: group._id, actor: req.user.id, type: "ownership_transferred",
      meta: { newOwnerId: nextOwner._id, newOwnerName: nextOwner.name },
    }).catch(error => console.error("Could not record ownership transfer:", error.message));
    notifyGroupMembersChanged(group._id);
    await updated.populate("members.user", memberFields);
    return res.json(updated);
  } catch (error) {
    console.error("Could not transfer group ownership:", error.message);
    return res.status(500).json({ message: "Could not transfer ownership. Refresh the group and try again." });
  }
});

// REMOVE MEMBER FROM GROUP
// - Admins can remove another member.
// - Any member can leave voluntarily.
// - The target must have no unpaid balance or unresolved payment activity.
router.delete("/:id/members/:userId", requireVerified, async (req, res) => {
  let reservedGroupId = null;
  let reservedMembershipLease = null;
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.userId)) {
      return res.status(400).json({ message: "Invalid group or member id" });
    }

    const reservation = await acquireMembershipMutation(req.params.id);
    if (!reservation) {
      const conflict = await membershipMutationConflict(req.params.id);
      return res.status(conflict.status).json({ message: conflict.message });
    }
    const { group, token } = reservation;
    reservedGroupId = group._id;
    reservedMembershipLease = token;

    const requester = group.members.find(member => member.user.toString() === req.user.id);
    if (!requester) {
      return res.status(403).json({ message: "You are not a member of this group" });
    }

    const targetId = req.params.userId;
    const isSelf = req.user.id === targetId;

    if (!isSelf && requester.role !== "admin") {
      return res.status(403).json({ message: "Only admins can remove other members" });
    }

    const targetMember = group.members.find(member => member.user.toString() === targetId);
    if (req.query.pending === "1") {
      if (targetMember || !group.pendingInvitations?.some(invite => String(invite.user) === targetId)) {
        return res.status(409).json({ message: "This invitation is no longer pending. Refresh the group to see its status." });
      }
      const updated = await Group.findOneAndUpdate({
        _id: group._id, membershipMutationId: reservedMembershipLease, isDeleting: { $ne: true },
      }, { $pull: { pendingInvitations: { user: targetId } } }, { returnDocument: "after" })
        .select("+pendingInvitations").populate(groupAdminPopulation);
      if (!updated) return res.status(409).json({ message: "Group membership changed. Refresh and try again." });
      await releaseMembershipMutation(reservedGroupId, reservedMembershipLease);
      reservedGroupId = null;
      notifyGroupMembersChanged(group._id);
      return res.json(updated);
    }
    if (!targetMember) {
      return res.status(404).json({ message: "Member not found in group" });
    }

    const admins = group.members.filter(member => member.role === "admin");
    if (targetMember.role === "admin" && admins.length === 1) {
      return res.status(409).json({
        message: isSelf
          ? "You are the only admin. Assign another admin before leaving this group."
          : "The only admin cannot be removed. Assign another admin first.",
      });
    }

    const [expenses, settlements, activeSchedule, preparedTransfers] = await Promise.all([
      Expense.find({ group: group._id })
        .populate("paidBy", "name")
        .populate("splits.user", "name"),
      Settlement.find({ group: group._id }).lean(),
      SettlementSchedule.exists({
        group: group._id,
        active: true,
        $or: [{ from: targetId }, { to: targetId }],
      }),
      PreparedUpiTransfer.find({
        group: group._id, $or: [{ payer: targetId }, { recipient: targetId }],
      }).select("payer intentKey").lean(),
    ]);

    const { pending, expired } = splitUnconfirmedPayments(settlements);
    const involvesTarget = payment => participantId(payment.from) === targetId || participantId(payment.to) === targetId;
    if (hasUnresolvedPreparedTransfer(preparedTransfers, settlements)) {
      await releaseMembershipMutation(reservedGroupId, reservedMembershipLease);
      reservedGroupId = null;
      return res.status(409).json({
        code: "PREPARED_UPI_UNRESOLVED",
        message: "A prepared UPI transfer involves this member. The payer must record it in Settle Up or discard it if unpaid before the member can leave.",
      });
    }
    if (expired.some(involvesTarget)) {
      await releaseMembershipMutation(reservedGroupId, reservedMembershipLease);
      reservedGroupId = null;
      return res.status(409).json({
        message: isSelf
          ? "You have an expired transfer to review in Settle Up before leaving."
          : "This member has an expired transfer to review in Settle Up before removal.",
      });
    }
    if (pending.some(involvesTarget)) {
      return res.status(409).json({
        message: isSelf
          ? "You have a payment awaiting confirmation. Finish or cancel it before leaving."
          : "This member has a payment awaiting confirmation. Finish or cancel it before removal.",
      });
    }

    if (activeSchedule) {
      return res.status(409).json({
        message: isSelf
          ? "You have an active payment schedule. Complete or cancel it before leaving."
          : "This member has an active payment schedule. Complete or cancel it before removal.",
      });
    }

    const confirmedSettlements = settlements.filter(
      settlement => !settlement.status || settlement.status === "confirmed",
    );
    const pendingTransactions = simplifyDebts(expenses, confirmedSettlements);
    const hasPendingBalance = pendingTransactions.some(
      transaction => transaction.from === targetId || transaction.to === targetId,
    );

    if (hasPendingBalance) {
      return res.status(409).json({
        message: isSelf
          ? "You still have an unpaid balance in this group. Settle all dues before leaving."
          : "This member still has an unpaid balance. Settle all dues before removal.",
      });
    }

    // Group deletion is restricted to the owner. If the owner leaves or
    // is removed from a legacy/multi-admin group, transfer ownership in the
    // same atomic membership update so the remaining group is still manageable.
    const ownerIsLeaving = String(groupOwner(group)) === targetId;
    const successorAdmin = ownerIsLeaving
      ? group.members.find(member => member.user.toString() !== targetId && member.role === "admin")
      : null;
    if (ownerIsLeaving && !successorAdmin) {
      return res.status(409).json({
        message: "Assign another admin before the group owner can leave or be removed.",
      });
    }

    const updateQuery = {
      _id: group._id,
      isDeleting: { $ne: true },
      membershipMutation: true,
      membershipMutationId: reservedMembershipLease,
      "members.user": targetId,
    };
    if (isSelf) {
      updateQuery["members.user"] = req.user.id;
    } else {
      updateQuery.members = {
        $elemMatch: { user: req.user.id, role: "admin" },
      };
    }
    if (ownerIsLeaving) Object.assign(updateQuery, matchGroupOwner(group));

    const membershipUpdate = { $pull: { members: { user: targetId } } };
    if (successorAdmin) {
      membershipUpdate.$set = { owner: successorAdmin.user };
    }

    const updated = await Group.findOneAndUpdate(
      updateQuery,
      membershipUpdate,
      { returnDocument: "after" },
    );

    if (!updated) {
      return res.status(409).json({
        message: "The group membership changed while this request was being processed. Refresh and try again.",
      });
    }

    notifyGroupMembersChanged(group._id, targetId);
    await clearGroupAlerts(group._id, targetId).catch(error => {
      console.error("Could not clear alerts for former group member:", error.message);
    });

    if (isSelf) {
      ActivityLog.create({
        group: group._id,
        actor: req.user.id,
        type: "member_left",
        meta: successorAdmin
          ? { ownershipTransferredTo: successorAdmin.user.toString() }
          : {},
      }).catch(error => console.error("Could not record member-left activity:", error));
      try {
        await releaseMembershipMutation(reservedGroupId, reservedMembershipLease);
      } catch (releaseError) {
        console.error("Could not release group membership lock before response:", releaseError);
      }
      reservedGroupId = null;
      reservedMembershipLease = null;
      return res.json({ message: "You have left the group" });
    }

    ActivityLog.create({
      group: group._id,
      actor: req.user.id,
      type: "member_removed",
      meta: {
        removedId: targetId,
        ...(successorAdmin ? { ownershipTransferredTo: successorAdmin.user.toString() } : {}),
      },
    }).catch(error => console.error("Could not record member-removed activity:", error));

    try {
      await releaseMembershipMutation(reservedGroupId, reservedMembershipLease);
    } catch (releaseError) {
      console.error("Could not release group membership lock before response:", releaseError);
    }
    reservedGroupId = null;
    reservedMembershipLease = null;
    await updated.populate("members.user", memberFields);
    return res.json(updated);
  } catch (error) {
    console.error("Error removing member from group:", error);
    if (error.name === "CastError" || error.name === "ValidationError") {
      return res.status(400).json({ message: "Please check the member details and try again" });
    }
    return res.status(500).json({ message: "We could not update the group membership. Please try again." });
  } finally {
    if (reservedGroupId) {
      try {
        await releaseMembershipMutation(reservedGroupId, reservedMembershipLease);
      } catch (releaseError) {
        console.error("Could not release group membership lock:", releaseError);
      }
    }
  }
});

// DELETE GROUP (only when all balances and pending payment activity are clear)
router.delete("/:id", async (req, res) => {
  let deletionMutationId = null;
  let cleanupStarted = false;
  let lockedGroupId = null;

  const releaseDeletionReservation = async ({ keepGroupLocked }) => {
    if (!lockedGroupId || !deletionMutationId) return;
    const update = keepGroupLocked
      ? {
          $set: {
            deletionMutationId: null,
            deletionMutationExpiresAt: null,
          },
        }
      : {
          $set: {
            isDeleting: false,
            deletionCleanupStarted: false,
            deletionMutationId: null,
            deletionMutationExpiresAt: null,
            activeMutations: 0,
            mutationExpiresAt: null,
          },
        };
    await Group.updateOne(
      {
        _id: lockedGroupId,
        isDeleting: true,
        deletionMutationId,
        ...(keepGroupLocked ? { deletionCleanupStarted: true } : { deletionCleanupStarted: { $ne: true } }),
      },
      update,
    );
    deletionMutationId = null;
    lockedGroupId = null;
  };

  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid group id" });
    }

    const existingGroup = await Group.findById(req.params.id).select("+privateUntilVerified");
    if (!existingGroup) {
      return res.status(404).json({ message: "Group not found" });
    }

    if (String(groupOwner(existingGroup)) !== req.user.id) {
      return res.status(403).json({ message: "Only the group owner can delete it" });
    }
    if (!canExploreGroup(req, existingGroup)) return res.status(403).json(verificationRequired);

    const resume = req.query.resume === "1";
    if (resume && !existingGroup.isDeleting) {
      return res.status(409).json({ code: "DELETION_NOT_PENDING", message: "This group no longer has a deletion to resume." });
    }

    // Acquire the deletion reservation BEFORE reading balances or payment state.
    // Financial and membership writes check isDeleting and cannot begin after
    // this atomic transition succeeds.
    const now = new Date();
    const token = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + 15 * 60 * 1000);
    const legacyCleanupRetry = existingGroup.isDeleting && !existingGroup.deletionMutationId;
    const lock = await Group.findOneAndUpdate(
      {
        _id: existingGroup._id,
        ...matchGroupOwner(existingGroup),
        ...(resume && { isDeleting: true }),
        chatWriteLeases: { $not: { $elemMatch: { expiresAt: { $gt: now } } } },
        $and: [
          {
            $or: [
              { isDeleting: { $ne: true } },
              { isDeleting: true, deletionMutationId: { $in: [null, ""] } },
              {
                isDeleting: true,
                deletionMutationExpiresAt: { $type: "date", $lte: now },
              },
            ],
          },
          {
            $or: [
              { isDeleting: true },
              { membershipMutation: { $ne: true } },
              {
                membershipMutation: true,
                membershipMutationExpiresAt: { $type: "date", $lte: now },
              },
            ],
          },
          {
            $or: [
              { isDeleting: true },
              { financialMutationId: { $in: [null, ""] } },
              { financialMutationExpiresAt: { $type: "date", $lte: now } },
            ],
          },
          {
            $or: [
              { isDeleting: true },
              { activeMutations: 0 },
              { activeMutations: { $exists: false } },
              {
                activeMutations: { $gt: 0 },
                mutationExpiresAt: { $type: "date", $lte: now },
              },
            ],
          },
        ],
      },
      {
        $set: {
          isDeleting: true,
          deletionMutationId: token,
          deletionMutationExpiresAt: leaseExpiresAt,
          deletionCleanupStarted: legacyCleanupRetry || existingGroup.deletionCleanupStarted === true,
          activeMutations: 0,
          mutationExpiresAt: null,
          financialMutationId: null,
          financialMutationExpiresAt: null,
          membershipMutation: false,
          membershipMutationId: null,
          membershipMutationExpiresAt: null,
        },
      },
      { returnDocument: "after" },
    );

    if (!lock) {
      return res.status(409).json({
        message: "This group is being updated or deleted right now. Please wait a moment and try again.",
      });
    }

    deletionMutationId = token;
    lockedGroupId = lock._id;
    cleanupStarted = lock.deletionCleanupStarted === true;

    if (!cleanupStarted) {
      // The group is now frozen. Read the current financial state under the
      // reservation, not from the stale snapshot used to start the request.
      const [expenses, settlements, activeSchedule, preparedTransfers] = await Promise.all([
        Expense.find({ group: lock._id })
          .populate("paidBy", "name")
          .populate("splits.user", "name"),
        Settlement.find({ group: lock._id }).lean(),
        SettlementSchedule.exists({ group: lock._id, active: true }),
        PreparedUpiTransfer.find({ group: lock._id }).select("payer intentKey").lean(),
      ]);

      const confirmedSettlements = settlements.filter(
        settlement => !settlement.status || settlement.status === "confirmed",
      );
      const pendingTransactions = simplifyDebts(expenses, confirmedSettlements);
      const { pending, expired } = splitUnconfirmedPayments(settlements);

      let blocker = null;
      const preparedTransferBlocked = hasUnresolvedPreparedTransfer(preparedTransfers, settlements);
      if (preparedTransferBlocked) {
        blocker = "A prepared UPI transfer is unresolved. Ask the payer to record it in Settle Up or discard it if unpaid before deleting this group.";
      } else if (expired.length) {
        blocker = "Review the expired transfers in Settle Up before deleting this group.";
      } else if (pendingTransactions.length > 0) {
        blocker = "This group still has unpaid balances. Settle all dues before deleting it.";
      } else if (pending.length) {
        blocker = "A payment is still awaiting confirmation. Finish or cancel it before deleting this group.";
      } else if (activeSchedule) {
        blocker = "This group has an active payment schedule. Complete or cancel it before deleting the group.";
      }

      if (blocker) {
        await releaseDeletionReservation({ keepGroupLocked: false });
        return res.status(409).json({
          ...(preparedTransferBlocked && { code: "PREPARED_UPI_UNRESOLVED" }),
          message: blocker,
        });
      }

      // Persist the transition to destructive cleanup using the owner token.
      // A second delete request cannot pass the same preflight concurrently.
      const markedForCleanup = await Group.updateOne(
        {
          _id: lock._id,
          ...matchGroupOwner(lock),
          isDeleting: true,
          deletionMutationId: token,
          deletionCleanupStarted: { $ne: true },
        },
        { $set: { deletionCleanupStarted: true } },
      );
      if (markedForCleanup.modifiedCount !== 1) {
        return res.status(409).json({
          message: "The group deletion state changed. Refresh and try again.",
        });
      }
      cleanupStarted = true;
    }

    try {
      getIO().to(String(lock._id)).emit("group_deletion_started", { groupId: String(lock._id) });
    } catch (error) {
      console.warn("Could not broadcast group deletion start:", error.message);
    }

    // Each operation is idempotent. Once cleanup has started, a failure keeps
    // the group closed to new writes so the creator can safely retry it.
    await archiveGroupUpiCredits(lock._id);
    const cleanup = await Promise.allSettled([
      Expense.deleteMany({ group: lock._id }),
      Settlement.deleteMany({ group: lock._id }),
      SettlementSchedule.deleteMany({ group: lock._id }),
      ActivityLog.deleteMany({ group: lock._id }),
      Message.deleteMany({ group: lock._id }),
      PreparedUpiTransfer.deleteMany({ group: lock._id }),
      clearGroupAlerts(lock._id),
    ]);
    const failedCleanup = cleanup.find(result => result.status === "rejected");
    if (failedCleanup) throw failedCleanup.reason;

    const deleted = await Group.deleteOne({
      _id: lock._id,
      ...matchGroupOwner(lock),
      isDeleting: true,
      deletionMutationId: token,
      deletionCleanupStarted: true,
    });

    if (deleted.deletedCount !== 1) {
      return res.status(409).json({
        message: "The group changed while it was being deleted. Refresh and try again.",
      });
    }

    notifyGroupDeleted(lock._id);
    deletionMutationId = null;
    lockedGroupId = null;
    return res.json({ message: "Group deleted" });
  } catch (error) {
    console.error("Error deleting group:", error);
    if (deletionMutationId && lockedGroupId) {
      try {
        // Preflight failures are reversible; cleanup failures are not. Keep
        // only the latter frozen and release their token for an immediate retry.
        await releaseDeletionReservation({ keepGroupLocked: cleanupStarted });
      } catch (releaseError) {
        console.error("Could not release group deletion reservation:", releaseError);
      }
    }
    return res.status(500).json({
      ...(cleanupStarted && { code: "GROUP_DELETION_PENDING" }),
      message: cleanupStarted
        ? "We could not finish deleting this group. Your group is locked against new writes; retry the deletion to finish cleanup."
        : "We could not verify that this group is safe to delete. The group remains available; please try again.",
    });
  }
});

export default router;
