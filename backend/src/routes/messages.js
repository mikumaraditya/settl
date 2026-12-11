import express from "express";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import rateLimit from "express-rate-limit";
import { createRateLimitStore } from "../config/rateLimitStore.js";
import Group from "../models/Group.js";
import Message from "../models/Message.js";
import protect from "../middleware/auth.js";
import requireVerified from "../middleware/requireVerified.js";
import { emitToGroupMembers } from "../socket.js";

const router = express.Router();

router.use(protect, requireVerified);

// Group chat writes are user-scoped so one member cannot flood a group or
// exhaust another member's allowance. Redis shares the budget across instances.
const messageCreateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: (req) => req.user.id,
  store: createRateLimitStore("messages-create"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "You're sending messages too quickly. Please wait a minute and try again." },
});

const getMemberGroup = async (groupId, userId) => {
  if (!mongoose.Types.ObjectId.isValid(groupId)) {
    return { error: [400, "Invalid group ID"] };
  }

  const group = await Group.findById(groupId);
  if (!group) return { error: [404, "Group not found"] };
  const isMember = group.members.some((member) => member.user?.toString() === userId);
  if (isMember && group.isDeleting) return { error: [409, "Chat is unavailable while this group is being deleted."] };
  return isMember ? { group } : { error: [403, "You are not a member of this group"] };
};

router.get("/group/:groupId", async (req, res) => {
  try {
    const access = await getMemberGroup(req.params.groupId, req.user.id);
    if (access.error) return res.status(access.error[0]).json({ message: access.error[1] });

    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
    const { before, after } = req.query;
    const forward = after !== undefined;
    const paginated = req.query.paginated === "1" || before !== undefined || forward;
    const filter = { group: access.group._id };
    if (before !== undefined && forward) return res.status(400).json({ message: "Use one message cursor at a time" });
    const cursorId = forward ? after : before;
    if (cursorId !== undefined && after !== "start") {
      if (typeof cursorId !== "string" || !mongoose.isObjectIdOrHexString(cursorId)) {
        return res.status(400).json({ message: "Invalid message cursor" });
      }
      const cursor = await Message.findOne({ ...filter, _id: cursorId }).select("createdAt").lean();
      if (!cursor) return res.status(404).json({ message: "Message cursor not found" });
      const comparison = forward ? "$gt" : "$lt";
      filter.$or = [
        { createdAt: { [comparison]: cursor.createdAt } },
        { createdAt: cursor.createdAt, _id: { [comparison]: cursor._id } },
      ];
    }
    const order = forward ? 1 : -1;
    const messages = await Message.find(filter)
      .populate("sender", "name")
      .sort({ createdAt: order, _id: order })
      .limit(paginated ? limit + 1 : limit);
    const currentAccess = await getMemberGroup(req.params.groupId, req.user.id);
    if (currentAccess.error) return res.status(currentAccess.error[0]).json({ message: currentAccess.error[1] });
    res.set("Cache-Control", "private, no-store");
    if (!paginated) return res.json(messages.reverse());
    const page = messages.slice(0, limit);
    if (!forward) page.reverse();
    return res.json({
      messages: page,
      nextCursor: messages.length > limit ? (forward ? page.at(-1) : page[0])._id.toString() : null,
    });
  } catch (error) {
    console.error("Error fetching messages:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

router.post("/", messageCreateLimiter, async (req, res) => {
  let reservation;
  const release = async () => {
    if (!reservation) return;
    const { groupId, token } = reservation;
    await Group.updateOne({ _id: groupId }, { $pull: { chatWriteLeases: { token } } });
    reservation = null;
  };
  try {
    const { groupId, content, clientMessageId } = req.body || {};
    const text = typeof content === "string" ? content.trim() : "";
    if (!text || text.length > 1000) {
      return res.status(400).json({ message: "Message must be between 1 and 1000 characters" });
    }
    if (clientMessageId !== undefined && (typeof clientMessageId !== "string" || !/^[a-f0-9]{32}$/.test(clientMessageId))) {
      return res.status(400).json({ message: "Invalid chat message ID" });
    }

    if (!mongoose.isObjectIdOrHexString(groupId)) return res.status(400).json({ message: "Invalid group ID" });
    const now = new Date();
    const token = randomUUID();
    const group = await Group.findOneAndUpdate({
      _id: groupId, isDeleting: { $ne: true }, "members.user": req.user.id,
    }, [{
      $set: {
        chatWriteLeases: { $concatArrays: [
          { $filter: { input: { $ifNull: ["$chatWriteLeases", []] }, as: "lease", cond: { $gt: ["$$lease.expiresAt", now] } } },
          [{ token, expiresAt: new Date(now.getTime() + 120_000) }],
        ] },
      },
    }], { updatePipeline: true }).select("_id");
    if (!group) {
      const access = await getMemberGroup(groupId, req.user.id);
      const [status, message] = access.error || [409, "The group changed. Please try again."];
      return res.status(status).json({ message });
    }
    reservation = { groupId: group._id, token };

    const identity = { group: group._id, sender: req.user.id, ...(clientMessageId && { clientMessageId }) };
    let message;
    try {
      message = await Message.create({ ...identity, content: text });
    } catch (error) {
      if (!clientMessageId || error.code !== 11000) throw error;
      const existing = await Message.findOne(identity).populate("sender", "name");
      if (!existing) throw error;
      await release();
      if (existing.content !== text) {
        return res.status(409).json({ message: "This chat message ID was already used for different text." });
      }
      return res.status(200).json(existing);
    }

    await message.populate("sender", "name");
    await emitToGroupMembers(group._id, "message_created", message);
    await release();
    return res.status(201).json(message);
  } catch (error) {
    console.error("Error creating message:", error);
    res.status(500).json({ message: "Internal server error" });
  } finally {
    await release().catch(error => console.error("Could not release chat write reservation:", error.message));
  }
});

export default router;
