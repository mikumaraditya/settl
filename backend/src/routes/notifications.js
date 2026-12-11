import express from "express";
import mongoose from "mongoose";
import Notification from "../models/Notification.js";
import Group from "../models/Group.js";
import protect from "../middleware/auth.js";
import requireVerified from "../middleware/requireVerified.js";
import { serializeNotification, syncPaymentAlerts } from "../services/notifications.js";

const router = express.Router();

router.use(protect, requireVerified);

const accessibleGroupIds = userId => Group.distinct("_id", {
  "members.user": userId,
  isDeleting: { $ne: true },
});

const pageSize = 30;

// Only the authenticated user's alerts can be materialized or retrieved here.
router.get("/", async (req, res) => {
  try {
    const { before, unread } = req.query;
    if (unread !== undefined && unread !== "1") {
      return res.status(400).json({ message: "Invalid unread filter" });
    }
    let boundary;
    if (before !== undefined) {
      const parts = typeof before === "string" && /^(\d{1,15})\.([a-f0-9]{24})$/.exec(before);
      if (!parts || !Number.isFinite(new Date(Number(parts[1])).getTime())) {
        return res.status(400).json({ message: "Invalid alert cursor" });
      }
      const createdAt = new Date(Number(parts[1]));
      boundary = [
        { createdAt: { $lt: createdAt } },
        { createdAt, _id: { $lt: parts[2] } },
      ];
    }

    const groupIds = await accessibleGroupIds(req.user.id);
    const filter = { user: req.user.id, group: { $in: groupIds }, deletedAt: null };
    await syncPaymentAlerts(req.user.id, groupIds);
    const [notifications, unreadCount] = await Promise.all([
      Notification.find({
        ...filter,
        ...(unread === "1" && { readAt: null }),
        ...(boundary && { $or: boundary }),
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(pageSize + 1)
        .lean(),
      Notification.countDocuments({ ...filter, readAt: null }),
    ]);

    const page = notifications.slice(0, pageSize);
    const last = page.at(-1);
    res.set("Cache-Control", "no-store").json({
      unreadCount,
      groupIds: groupIds.map(String),
      notifications: page.map(serializeNotification),
      nextCursor: notifications.length > pageSize ? `${last.createdAt.getTime()}.${last._id}` : null,
    });
  } catch (error) {
    console.error("Error fetching notifications:", error);
    res.status(500).json({ message: "Unable to fetch notifications" });
  }
});

router.patch("/:notificationId/read", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.notificationId)) {
      return res.status(400).json({ message: "Invalid notification ID" });
    }

    const notification = await Notification.findOneAndUpdate(
      {
        _id: req.params.notificationId,
        user: req.user.id,
        group: { $in: await accessibleGroupIds(req.user.id) },
        deletedAt: null,
      },
      { $set: { readAt: new Date() } },
      { returnDocument: "after" },
    );

    if (!notification) {
      return res.status(404).json({ message: "Notification not found" });
    }

    res.json({ success: true });
  } catch (error) {
    console.error("Error marking notification read:", error);
    res.status(500).json({ message: "Unable to update notification" });
  }
});

router.patch("/read-all", async (req, res) => {
  try {
    await Notification.updateMany(
      { user: req.user.id, readAt: null, deletedAt: null },
      { $set: { readAt: new Date() } },
    );
    res.json({ success: true });
  } catch (error) {
    console.error("Error marking notifications read:", error);
    res.status(500).json({ message: "Unable to update notifications" });
  }
});

router.delete("/", async (req, res) => {
  try {
    await Notification.updateMany(
      { user: req.user.id, deletedAt: null },
      { $set: { deletedAt: new Date(), readAt: new Date() } },
    );
    res.json({ success: true });
  } catch (error) {
    console.error("Error clearing notifications:", error);
    res.status(500).json({ message: "Unable to clear notifications" });
  }
});

export default router;
