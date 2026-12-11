import { PENDING_SETTLEMENT_MAX_AGE_MS } from "../models/Settlement.js";

export const participantId = user => String(user?._id ?? user);
export const paymentPair = payment => `${participantId(payment.from)}:${participantId(payment.to)}`;

const time = date => new Date(date).getTime() || 0;

// A later attempt supersedes an older expired record for the same direction.
function reviewableExpiredPayments(settlements) {
  const latestByPair = new Map();
  for (const payment of settlements) {
    if (!payment.from || !payment.to) continue;
    const pair = paymentPair(payment);
    const previous = latestByPair.get(pair);
    const order = previous ? time(payment.createdAt) - time(previous.createdAt) : 1;
    if (order > 0 || (order === 0 && String(payment._id) > String(previous._id))) {
      latestByPair.set(pair, payment);
    }
  }
  return [...latestByPair.values()].filter(payment => payment.status === "expired");
}
export function splitUnconfirmedPayments(settlements, now = Date.now()) {
  const cutoff = now - PENDING_SETTLEMENT_MAX_AGE_MS;
  const classified = settlements.map(payment => {
    if (payment.status === "pending" && payment.createdAt && new Date(payment.createdAt).getTime() < cutoff) {
      const record = typeof payment.toObject === "function" ? payment.toObject() : payment;
      return { ...record, status: "expired" };
    }
    return payment;
  });
  return {
    pending: classified.filter(payment => payment.status === "pending"),
    expired: reviewableExpiredPayments(classified),
  };
}
