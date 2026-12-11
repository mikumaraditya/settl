import Notification from "../models/Notification.js";
import Group from "../models/Group.js";
import Settlement, { RESOLVED_PAYMENT_REQUEST_STATUSES } from "../models/Settlement.js";
import User from "../models/User.js";
import { getIO } from "../socket.js";

export function serializeNotification(notification) {
  let { title, body } = notification;
  if (notification.type === "confirmed") {
    const amount = /^\s*(₹\s*[\d,.]+) · Payment confirmed$/.exec(body)?.[1];
    const confirmer = /^(.*) confirmed your payment$/.exec(title)?.[1];
    if (amount && confirmer) {
      title = `${amount.replace(/\.00$/, "")} payment confirmed`;
      body = `Confirmed by ${confirmer}`;
    }
  }
  return {
    id: notification._id.toString(),
    type: notification.type,
    icon: notification.icon,
    color: notification.color,
    title,
    body,
    groupId: notification.group?.toString() || "",
    scheduleId: notification.schedule?.toString() || "",
    read: Boolean(notification.readAt),
    time: notification.createdAt?.getTime?.() || Date.now(),
    persistent: true,
  };
}

export function emitNotificationCreated(notification) {
  try {
    getIO().to(`user:${notification.user}`).emit("notification_created", serializeNotification(notification));
  } catch {
    // Signed-out users and clients on other instances can fetch the saved alert.
  }
}

export function clearGroupAlerts(group, user) {
  const now = new Date();
  return Notification.updateMany(
    { group, deletedAt: null, ...(user && { user }) },
    { $set: { deletedAt: now, readAt: now } },
  );
}

export async function getDeliverableNotification(key) {
  const notification = await Notification.findOne({ ...key, deletedAt: null }).lean();
  if (!notification) return null;
  const group = await Group.exists({
    _id: notification.group,
    "members.user": notification.user,
    isDeleting: { $ne: true },
  });
  if (group) return notification;

  // Cleanup may have run while a payment or reminder was saving its alert.
  const now = new Date();
  await Notification.updateOne({ _id: notification._id, deletedAt: null }, {
    $set: { deletedAt: now, readAt: now },
  });
  return null;
}

const paymentAlerts = {
  payment: { pending: "requestAlertPending", recipient: "to", actor: "from", icon: "payments" },
  confirmed: { pending: "confirmationAlertPending", recipient: "from", actor: "to", icon: "check_circle" },
};
const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const paymentAlertKey = (settlement, user, type) => ({ user, dedupeKey: `settlement:${settlement._id}:${type}` });

async function clearResolvedPaymentRequest(settlement) {
  const key = paymentAlertKey(settlement, settlement.to?._id ?? settlement.to, "payment");
  const now = new Date();
  const update = { $set: { deletedAt: now, readAt: now } };
  // Keep a deleted row even if delivery has not started. A sender that already
  // loaded the old request can only upsert the same key and cannot revive it.
  try {
    await Notification.updateOne(key, {
      ...update,
      $setOnInsert: {
        ...key, group: settlement.group, type: "payment",
        title: "Payment request closed", body: "This request no longer requires action.",
      },
    }, { upsert: true, writeConcern: { w: "majority" } });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    await Notification.updateOne(key, update, { writeConcern: { w: "majority" } });
  }
  await Settlement.updateOne({
    _id: settlement._id,
    status: { $in: RESOLVED_PAYMENT_REQUEST_STATUSES },
    requestAlertClearedAt: null,
  }, {
    $set: { requestAlertClearedAt: now }, $unset: { requestAlertPending: 1 },
  }, { timestamps: false });
}

export async function publishPaymentRequestClosed(settlement) {
  try {
    await clearResolvedPaymentRequest(settlement);
  } catch (error) {
    console.error("Could not clear resolved payment alert. It will be retried.", error.message);
  }
  try {
    const recipient = settlement.to?._id ?? settlement.to;
    getIO().to(`user:${recipient}`).emit("payment_request_closed");
  } catch {
    // The next inbox fetch reconciles the request without a live connection.
  }
}

async function savePaymentAlert(settlement, type) {
  const { pending, recipient, actor, icon } = paymentAlerts[type];
  const createdAt = settlement[pending];
  if (!createdAt) return null;

  const user = settlement[recipient];
  const sender = await User.findById(settlement[actor]).select("name").lean();
  const name = sender?.name?.trim().slice(0, 120) || "A group member";
  const amount = money.format(settlement.amount);
  const key = paymentAlertKey(settlement, user, type);
  const values = {
    ...key,
    type,
    icon,
    color: "#4ade80",
    group: settlement.group,
    title: type === "payment" ? `${name} marked a payment as sent` : `${amount.replace(/\.00$/, "")} payment confirmed`,
    body: type === "payment" ? `${amount} · Review in Settle Up` : `Confirmed by ${name}`,
    createdAt,
    updatedAt: createdAt,
  };

  let created = false;
  try {
    const result = await Notification.updateOne(key, { $setOnInsert: values }, { upsert: true, timestamps: false });
    created = result.upsertedCount === 1;
  } catch (error) {
    if (error?.code !== 11000 || !await Notification.exists(key)) throw error;
  }

  await Settlement.updateOne({ _id: settlement._id, [pending]: createdAt }, {
    $unset: { [pending]: 1 },
  }, { timestamps: false });
  return created ? getDeliverableNotification(key) : null;
}

export async function publishPaymentAlert(settlement, type) {
  try {
    const notification = await savePaymentAlert(settlement, type);
    if (notification) emitNotificationCreated(notification);
  } catch (error) {
    // The marker on the payment survives so the inbox can complete the write.
    console.error("Could not save payment alert:", error.message);
  }
}

export async function syncPaymentAlerts(userId, groupIds) {
  if (!groupIds.length) return;
  const resolved = Settlement.find({
    to: userId, group: { $in: groupIds },
    status: { $in: RESOLVED_PAYMENT_REQUEST_STATUSES }, requestAlertClearedAt: null,
  }).select("group to").lean().cursor();
  for await (const settlement of resolved) await clearResolvedPaymentRequest(settlement);

  for (const [type, { pending, recipient }] of Object.entries(paymentAlerts)) {
    const settlements = await Settlement.find({
      [recipient]: userId,
      group: { $in: groupIds },
      [pending]: { $exists: true },
      ...(type === "payment" && { status: { $nin: RESOLVED_PAYMENT_REQUEST_STATUSES } }),
    })
      .select(`group from to amount +${pending}`).lean();
    for (const settlement of settlements) await savePaymentAlert(settlement, type);
  }
}
