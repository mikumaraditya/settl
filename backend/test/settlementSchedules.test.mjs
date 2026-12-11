import test, { before, after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createHash, randomUUID } from "node:crypto";
import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import settlementsRouter from "../src/routes/settlements.js";
import expensesRouter from "../src/routes/expenses.js";
import groupsRouter from "../src/routes/groups.js";
import notificationsRouter from "../src/routes/notifications.js";
import User from "../src/models/User.js";
import Group from "../src/models/Group.js";
import Expense from "../src/models/Expense.js";
import Settlement from "../src/models/Settlement.js";
import PreparedUpiTransfer from "../src/models/PreparedUpiTransfer.js";
import SettlementSchedule from "../src/models/SettlementSchedule.js";
import ActivityLog from "../src/models/ActivityLog.js";
import Notification from "../src/models/Notification.js";
import { processSettlementScheduleReminders } from "../src/services/settlementReminderWorker.js";
import { connectTestDatabase, disconnectTestDatabase } from "./testDbHelper.mjs";
import { reserveGroupMutation, releaseGroupMutation } from "../src/utils/groupMutation.js";

const app = express();
app.use(express.json());
app.use("/api/settlements", settlementsRouter);
app.use("/api/expenses", expensesRouter);
app.use("/api/groups", groupsRouter);
app.use("/api/notifications", notificationsRouter);

const JWT_SECRET = process.env.JWT_SECRET || "default_super_secret_jwt_key_123";
const tokenFor = (user) => jwt.sign(
  { id: user._id.toString(), email: user.email },
  JWT_SECRET,
  { expiresIn: "1h" },
);

let userA;
let userB;
let userC;
let userD;
let tokenA;
let tokenB;
let tokenC;
let tokenD;
let group;
let groupId;
let scheduleId;
let initialExpense;

before(async () => {
  const testDbName = await connectTestDatabase();
  await Promise.all([Settlement.syncIndexes(), SettlementSchedule.syncIndexes(), Notification.syncIndexes()]);

  const stamp = Date.now();
  [userA, userB, userC, userD] = await User.create([
    { name: "Schedule Payer", email: `schedule_payer_${stamp}@example.com`, password: "password123", isEmailVerified: true },
    { name: "Schedule Receiver", email: `schedule_receiver_${stamp}@example.com`, password: "password123", isEmailVerified: true },
    { name: "Schedule Group Member", email: `schedule_member_${stamp}@example.com`, password: "password123", isEmailVerified: true },
    { name: "Schedule Outsider", email: `schedule_outsider_${stamp}@example.com`, password: "password123", isEmailVerified: true },
  ]);
  tokenA = tokenFor(userA);
  tokenB = tokenFor(userB);
  tokenC = tokenFor(userC);
  tokenD = tokenFor(userD);

  group = await Group.create({
    name: `Schedule Test Group ${stamp}`,
    members: [{ user: userA._id }, { user: userB._id }, { user: userC._id }],
    createdBy: userA._id,
  });
  groupId = group._id.toString();

  initialExpense = await Expense.create({
    description: "Schedule test expense",
    amount: 1000,
    paidBy: userB._id,
    group: group._id,
    splits: [
      { user: userA._id, amount: 500 },
      { user: userB._id, amount: 500 },
    ],
  });

  console.log(`Settlement schedule tests connected to isolated database: ${testDbName}`);
});

after(async () => {
  if (group?._id) {
    await Promise.all([
      Group.deleteMany({ _id: group._id }),
      Expense.deleteMany({ group: group._id }),
      Settlement.deleteMany({ group: group._id }),
      SettlementSchedule.deleteMany({ group: group._id }),
      ActivityLog.deleteMany({ group: group._id }),
      Notification.deleteMany({ group: group._id }),
    ]);
  }
  if (userA?._id) {
    await User.deleteMany({ _id: { $in: [userA._id, userB._id, userC._id, userD._id] } });
  }
  await disconnectTestDatabase();
});

test("settlement actions release the group before success and safely replay by exact settlement id", async (t) => {
  const retryGroup = await Group.create({
    name: `Targeted settlement lifecycle group ${Date.now()}`,
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  const updateGroup = Group.updateOne;
  t.mock.method(Group, "updateOne", async function (filter, update, ...options) {
    if (String(filter._id) === retryGroup.id && update.$set?.financialMutationId === null) {
      // A slow database should not let the response race the unlock.
      await delay(75);
    }
    return updateGroup.call(this, filter, update, ...options);
  });
  try {
    await Expense.create({
      description: "Targeted settlement lifecycle debt",
      amount: 1000,
      paidBy: userB._id,
      group: retryGroup._id,
      splits: [
        { user: userA._id, amount: 500 },
        { user: userB._id, amount: 500 },
      ],
    });

    const groupPayload = { groupId: retryGroup._id.toString() };
    const createPayment = async () => {
      const created = await request(app)
        .post("/api/settlements/settle")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          ...groupPayload,
          toUserId: userB._id.toString(),
          amount: 100,
        });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body;
    };

    const first = await createPayment();
    const confirmPayload = { ...groupPayload, settlementId: first._id };
    const confirmed = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send(confirmPayload);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.status, "confirmed");

    const confirmedReplay = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send(confirmPayload);
    assert.equal(confirmedReplay.status, 200, JSON.stringify(confirmedReplay.body));
    assert.equal(confirmedReplay.body._id, first._id);

    const second = await createPayment();
    const staleReplay = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send(confirmPayload);
    assert.equal(staleReplay.status, 200, JSON.stringify(staleReplay.body));
    assert.equal(staleReplay.body._id, first._id);
    assert.equal(staleReplay.body.status, "confirmed");
    assert.equal(
      (await Settlement.findById(second._id).lean()).status,
      "pending",
      "replaying an older confirmation must never confirm a newer payment",
    );

    const secondConfirmed = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ ...groupPayload, settlementId: second._id });
    assert.equal(secondConfirmed.status, 200);
    assert.equal(secondConfirmed.body.status, "confirmed");

    const third = await createPayment();
    const cancelPayload = { ...groupPayload, settlementId: third._id };
    const cancelled = await request(app)
      .delete("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(cancelPayload);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.settlement.status, "cancelled");
    const cancelReplay = await request(app)
      .delete("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .send(cancelPayload);
    assert.equal(cancelReplay.status, 200, JSON.stringify(cancelReplay.body));
    assert.equal(cancelReplay.body.settlement._id, third._id);
    assert.equal(cancelReplay.body.settlement.status, "cancelled");

    const fourth = await createPayment();
    const rejectPayload = { ...groupPayload, settlementId: fourth._id };
    const rejected = await request(app)
      .post("/api/settlements/reject")
      .set("Authorization", `Bearer ${tokenB}`)
      .send(rejectPayload);
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.settlement.status, "rejected");
    const rejectReplay = await request(app)
      .post("/api/settlements/reject")
      .set("Authorization", `Bearer ${tokenB}`)
      .send(rejectPayload);
    assert.equal(rejectReplay.status, 200, JSON.stringify(rejectReplay.body));
    assert.equal(rejectReplay.body.settlement._id, fourth._id);
    assert.equal(rejectReplay.body.settlement.status, "rejected");
    assert.equal(await Settlement.countDocuments({ group: retryGroup._id }), 4);
  } finally {
    await Promise.all([
      Settlement.deleteMany({ group: retryGroup._id }),
      SettlementSchedule.deleteMany({ group: retryGroup._id }),
      Expense.deleteMany({ group: retryGroup._id }),
      ActivityLog.deleteMany({ group: retryGroup._id }),
      Group.deleteOne({ _id: retryGroup._id }),
    ]);
  }
});

test("retrying completed settlement actions repairs linked schedule transitions after interruption", async () => {
  const retryGroup = await Group.create({
    name: `Linked schedule recovery group ${Date.now()}`,
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  try {
    await Expense.create({
      description: "Linked schedule recovery debt",
      amount: 1000,
      paidBy: userB._id,
      group: retryGroup._id,
      splits: [
        { user: userA._id, amount: 500 },
        { user: userB._id, amount: 500 },
      ],
    });

    const groupPayload = { groupId: retryGroup._id.toString() };
    const dueDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const createAcceptedSchedule = async () => {
      const proposed = await SettlementSchedule.create({
        group: groupPayload.groupId,
        from: userA._id,
        to: userB._id,
        amount: 40,
        dueDate: new Date(dueDate + "T12:00:00.000Z"),
      });
      const accepted = await request(app)
        .post(`/api/settlements/schedule/${proposed._id.toString()}/respond`)
        .set("Authorization", `Bearer ${tokenB}`)
        .send({ action: "accept" });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      return proposed;
    };
    const createScheduledPayment = async (schedule) => {
      const payment = await request(app)
        .post("/api/settlements/settle")
        .set("Authorization", `Bearer ${tokenA}`)
        .send({
          ...groupPayload,
          toUserId: userB._id.toString(),
          amount: 40,
          scheduleId: schedule._id,
        });
      assert.equal(payment.status, 201, JSON.stringify(payment.body));
      return payment.body;
    };

    // Simulate the settlement status being saved before the linked schedule
    // update, then verify a confirmation retry repairs the schedule.
    const confirmedSchedule = await createAcceptedSchedule();
    const confirmedPayment = await createScheduledPayment(confirmedSchedule);
    await Settlement.updateOne({ _id: confirmedPayment._id }, { $set: { status: "confirmed" } });
    const confirmReplay = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ ...groupPayload, settlementId: confirmedPayment._id });
    assert.equal(confirmReplay.status, 200, JSON.stringify(confirmReplay.body));
    const completed = await SettlementSchedule.findById(confirmedSchedule._id).lean();
    assert.equal(completed.status, "completed");
    assert.equal(completed.active, false);

    // Simulate a payer cancellation committed before the accepted schedule
    // was restored. Replaying the same cancellation repairs that agreement.
    const cancelledSchedule = await createAcceptedSchedule();
    const cancelledPayment = await createScheduledPayment(cancelledSchedule);
    await Settlement.updateOne({ _id: cancelledPayment._id }, { $set: { status: "cancelled" } });
    const cancelReplay = await request(app)
      .delete("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ ...groupPayload, settlementId: cancelledPayment._id });
    assert.equal(cancelReplay.status, 200, JSON.stringify(cancelReplay.body));
    const restoredAfterCancel = await SettlementSchedule.findById(cancelledSchedule._id).lean();
    assert.equal(restoredAfterCancel.status, "accepted");
    assert.equal(restoredAfterCancel.paymentSettlement, null);
    await SettlementSchedule.updateOne(
      { _id: cancelledSchedule._id },
      { $set: { status: "cancelled", active: false } },
    );

    // The receiver's rejection retry must perform the same recovery.
    const rejectedSchedule = await createAcceptedSchedule();
    const rejectedPayment = await createScheduledPayment(rejectedSchedule);
    await Settlement.updateOne({ _id: rejectedPayment._id }, { $set: { status: "rejected" } });
    const rejectReplay = await request(app)
      .post("/api/settlements/reject")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ ...groupPayload, settlementId: rejectedPayment._id });
    assert.equal(rejectReplay.status, 200, JSON.stringify(rejectReplay.body));
    const restoredAfterReject = await SettlementSchedule.findById(rejectedSchedule._id).lean();
    assert.equal(restoredAfterReject.status, "accepted");
    assert.equal(restoredAfterReject.paymentSettlement, null);
  } finally {
    await Promise.all([
      Settlement.deleteMany({ group: retryGroup._id }),
      SettlementSchedule.deleteMany({ group: retryGroup._id }),
      Expense.deleteMany({ group: retryGroup._id }),
      ActivityLog.deleteMany({ group: retryGroup._id }),
      Group.deleteOne({ _id: retryGroup._id }),
    ]);
  }
});

test("payer-provided UPI references are validated and visible only to settlement participants", async () => {
  const invalidShort = await request(app)
    .post("/api/settlements/settle")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      groupId,
      toUserId: userB._id.toString(),
      amount: 100,
      upiReference: "123",
    });
  assert.equal(invalidShort.status, 400);

  const invalidCharacters = await request(app)
    .post("/api/settlements/settle")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      groupId,
      toUserId: userB._id.toString(),
      amount: 100,
      upiReference: "UPI 123456",
    });
  assert.equal(invalidCharacters.status, 400);

  const payment = await request(app)
    .post("/api/settlements/settle")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({
      groupId,
      toUserId: userB._id.toString(),
      amount: 100,
      upiReference: "123456789012",
    });
  assert.equal(payment.status, 201, JSON.stringify(payment.body));
  assert.equal(payment.body.upiReference, "123456789012");

  const saved = await Settlement.findById(payment.body._id).lean();
  assert.equal(saved.upiReference, "123456789012");

  const payerView = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  const receiverView = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenB}`);
  const otherMemberView = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenC}`);

  assert.equal(payerView.body.pendingRequests[0].upiReference, "123456789012");
  assert.equal(receiverView.body.pendingRequests[0].upiReference, "123456789012");
  assert.equal(
    Object.hasOwn(otherMemberView.body.pendingRequests[0], "upiReference"),
    false,
    "non-participating group members must not receive the reference",
  );

  const rejected = await request(app)
    .post("/api/settlements/reject")
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ groupId, settlementId: payment.body._id, reason: "Reference does not match receipt" });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.settlement.upiReference, "123456789012");

  const balance = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(balance.body.transactions[0].amount, 500, "rejecting an unverified reference must not clear any debt");
});

test("settlement idempotency replays the same pending payment and rejects a changed amount", async () => {
  const retryGroup = await Group.create({
    name: `Settlement idempotency group ${Date.now()}`,
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  try {
    const sourceExpense = await Expense.create({
      description: "Settlement idempotency debt",
      amount: 1000,
      paidBy: userB._id,
      group: retryGroup._id,
      splits: [
        { user: userA._id, amount: 500 },
        { user: userB._id, amount: 500 },
      ],
    });

    const payload = {
      groupId: retryGroup._id.toString(),
      toUserId: userB._id.toString(),
      amount: 120,
      upiReference: "123456789012",
    };
    const key = `settlement-retry-${Date.now()}`;
    const first = await request(app)
      .post("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", key)
      .send(payload);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual(first.body.sourceExpenseIds.map(String), [sourceExpense._id.toString()]);

    const replay = await request(app)
      .post("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", key)
      .send(payload);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body._id, first.body._id);
    assert.equal(replay.body.upiReference, payload.upiReference);
    assert.equal(await Settlement.countDocuments({ group: retryGroup._id, status: "pending" }), 1);

    const changedAmount = await request(app)
      .post("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", key)
      .send({ ...payload, amount: 130 });
    assert.equal(changedAmount.status, 409);
    assert.equal(changedAmount.body.code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(await Settlement.countDocuments({ group: retryGroup._id }), 1);
  } finally {
    await Promise.all([
      Settlement.deleteMany({ group: retryGroup._id }),
      Expense.deleteMany({ group: retryGroup._id }),
      SettlementSchedule.deleteMany({ group: retryGroup._id }),
      ActivityLog.deleteMany({ group: retryGroup._id }),
      Group.deleteOne({ _id: retryGroup._id }),
    ]);
  }
});

test("retrying an accepted-schedule payment reuses its existing settlement link", async () => {
  const retryGroup = await Group.create({
    name: `Settlement schedule retry group ${Date.now()}`,
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  try {
    await Expense.create({
      description: "Scheduled settlement retry debt",
      amount: 1000,
      paidBy: userB._id,
      group: retryGroup._id,
      splits: [
        { user: userA._id, amount: 500 },
        { user: userB._id, amount: 500 },
      ],
    });

    const dueDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const proposed = await SettlementSchedule.create({
      group: retryGroup._id,
      from: userA._id,
      to: userB._id,
      amount: 100,
      dueDate: new Date(dueDate + "T12:00:00.000Z"),
    });

    const accepted = await request(app)
      .post(`/api/settlements/schedule/${proposed._id.toString()}/respond`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ action: "accept" });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

    const paymentPayload = {
      groupId: retryGroup._id.toString(),
      toUserId: userB._id.toString(),
      amount: 100,
      scheduleId: proposed._id.toString(),
    };
    const key = `scheduled-payment-retry-${Date.now()}`;
    const first = await request(app)
      .post("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", key)
      .send(paymentPayload);
    assert.equal(first.status, 201, JSON.stringify(first.body));

    const replay = await request(app)
      .post("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", key)
      .send(paymentPayload);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body._id, first.body._id);

    const storedSchedule = await SettlementSchedule.findById(proposed._id.toString()).lean();
    assert.equal(storedSchedule.status, "payment_pending");
    assert.equal(String(storedSchedule.paymentSettlement), first.body._id);
    assert.equal(await Settlement.countDocuments({ group: retryGroup._id }), 1);
  } finally {
    await Promise.all([
      Settlement.deleteMany({ group: retryGroup._id }),
      Expense.deleteMany({ group: retryGroup._id }),
      SettlementSchedule.deleteMany({ group: retryGroup._id }),
      ActivityLog.deleteMany({ group: retryGroup._id }),
      Group.deleteOne({ _id: retryGroup._id }),
    ]);
  }
});

test("new shared proposals are retired without writing a schedule", async () => {
  const before = await SettlementSchedule.countDocuments({ group: groupId });
  const response = await request(app)
    .post("/api/settlements/schedule")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ groupId, toUserId: userB._id.toString(), amount: 300 });
  assert.equal(response.status, 410);
  assert.equal(await SettlementSchedule.countDocuments({ group: groupId }), before);
});

test("existing proposals are private and do not change group debt", async () => {
  const due = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const unrelatedExpense = await Expense.create({
    description: "Unrelated member-only expense",
    amount: 25,
    paidBy: userC._id,
    group: group._id,
    splits: [{ user: userC._id, amount: 25 }],
  });

  const proposal = await SettlementSchedule.create({
    group: groupId,
    from: userA._id,
    to: userB._id,
    amount: 300,
    dueDate: new Date(due + "T12:00:00.000Z"),
    sourceExpenseIds: [initialExpense._id, unrelatedExpense._id],
  });
  scheduleId = proposal._id.toString();
  await ActivityLog.create({
    group: groupId,
    actor: userA._id,
    type: "schedule_proposed",
    meta: { fromId: userA._id.toString(), toId: userB._id.toString(), amount: 300 },
  });

  const privateScheduleList = await request(app)
    .get(`/api/settlements/schedules/${groupId}`)
    .set("Authorization", `Bearer ${tokenC}`);
  assert.equal(privateScheduleList.status, 200);
  assert.deepEqual(privateScheduleList.body.schedules, [], "other group members must not see a participant's schedule");

  const outsiderList = await request(app)
    .get(`/api/settlements/schedules/${groupId}`)
    .set("Authorization", `Bearer ${tokenD}`);
  assert.equal(outsiderList.status, 403, "non-members cannot read schedules");

  const groupActivity = await request(app)
    .get(`/api/settlements/group/${groupId}/activity?limit=100`)
    .set("Authorization", `Bearer ${tokenC}`);
  assert.equal(groupActivity.status, 200);
  assert.equal(
    groupActivity.body.logs.filter((log) => String(log.type).startsWith("schedule_")).length,
    0,
    "non-participating group members must not see schedule activity details",
  );

  const snapshot = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.transactions[0].amount, 500, "a schedule proposal must not reserve or clear debt");
  assert.equal(snapshot.body.pendingRequests.length, 0);
  assert.equal(snapshot.body.scheduleRequests.length, 1);
  assert.equal(snapshot.body.scheduleRequests[0].status, "proposed");

});

test("only the receiver can accept; accepted schedule remains separate from payment", async () => {
  const outsider = await request(app)
    .post(`/api/settlements/schedule/${scheduleId}/respond`)
    .set("Authorization", `Bearer ${tokenC}`)
    .send({ action: "accept" });
  assert.equal(outsider.status, 404);

  const accepted = await request(app)
    .post(`/api/settlements/schedule/${scheduleId}/respond`)
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ action: "accept" });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, "accepted");

  // The worker sends one persistent reminder to each participant the day before.
  const today = new Date().toISOString().slice(0, 10);
  const dueDate = new Date(`${today}T12:00:00.000Z`);
  dueDate.setUTCDate(dueDate.getUTCDate() + 1);
  const dueDateOnly = dueDate.toISOString().slice(0, 10);
  await SettlementSchedule.updateOne(
    { _id: scheduleId },
    {
      $set: { dueDate },
    },
  );

  const dayBeforeCount = await processSettlementScheduleReminders({
    now: new Date(`${today}T10:00:00.000Z`),
  });
  assert.equal(dayBeforeCount, 2, "payer and receiver should each get a day-before notification");

  const duplicateDayBeforeCount = await processSettlementScheduleReminders({
    now: new Date(`${today}T10:15:00.000Z`),
  });
  assert.equal(duplicateDayBeforeCount, 0, "repeated scans must not duplicate reminders");

  const payerNotifications = await request(app)
    .get("/api/notifications")
    .set("Authorization", `Bearer ${tokenA}`);
  const receiverNotifications = await request(app)
    .get("/api/notifications")
    .set("Authorization", `Bearer ${tokenB}`);
  const otherMemberNotifications = await request(app)
    .get("/api/notifications")
    .set("Authorization", `Bearer ${tokenC}`);

  assert.equal(payerNotifications.status, 200);
  assert.equal(receiverNotifications.status, 200);
  const scheduleAlerts = response => response.body.notifications.filter(item => item.scheduleId === String(scheduleId));
  assert.equal(scheduleAlerts(payerNotifications).length, 1);
  assert.equal(scheduleAlerts(receiverNotifications).length, 1);
  assert.equal(scheduleAlerts(otherMemberNotifications).length, 0, "non-participants must not see schedule reminders");
  assert.equal(scheduleAlerts(payerNotifications)[0].type, "settlement_schedule_reminder");
  const markAllPayerRead = await request(app)
    .patch("/api/notifications/read-all")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(markAllPayerRead.status, 200);
  assert.equal(
    await Notification.countDocuments({ user: userA._id, readAt: null }),
    0,
    "mark-all-read must persist for the current user",
  );
  const dayBeforeRows = await Notification.find({ schedule: scheduleId }).lean();
  assert.equal(dayBeforeRows.length, 2);
  assert.ok(dayBeforeRows.every((item) => item.reminderStage === "day_before"));

  const receiverReminderId = scheduleAlerts(receiverNotifications)[0].id;
  const unauthorizedRead = await request(app)
    .patch(`/api/notifications/${receiverReminderId}/read`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(unauthorizedRead.status, 404, "a participant cannot modify another user's notification");

  const markRead = await request(app)
    .patch(`/api/notifications/${receiverReminderId}/read`)
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(markRead.status, 200);
  const receiverReminder = await Notification.findById(receiverReminderId).lean();
  assert.ok(receiverReminder.readAt, "notification read state should persist in MongoDB");

  // The due-date scan creates a separate reminder stage for both participants.
  const dueTodayCount = await processSettlementScheduleReminders({
    now: new Date(`${dueDateOnly}T10:00:00.000Z`),
  });
  assert.equal(dueTodayCount, 2);

  const payerNotificationsAfterDue = await request(app)
    .get("/api/notifications")
    .set("Authorization", `Bearer ${tokenA}`);
  const receiverNotificationsAfterDue = await request(app)
    .get("/api/notifications")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(scheduleAlerts(payerNotificationsAfterDue).length, 2);
  assert.equal(
    scheduleAlerts(receiverNotificationsAfterDue).filter((item) => item.type === "settlement_schedule_reminder").length,
    2,
  );
  const allReminderRows = await Notification.find({ schedule: scheduleId }).lean();
  assert.equal(allReminderRows.length, 4);
  assert.equal(allReminderRows.filter((item) => item.reminderStage === "day_before").length, 2);
  assert.equal(allReminderRows.filter((item) => item.reminderStage === "due_today").length, 2);

  const clearReceiverNotifications = await request(app)
    .delete("/api/notifications")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(clearReceiverNotifications.status, 200);
  const receiverFeedAfterClear = await request(app)
    .get("/api/notifications")
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(receiverFeedAfterClear.body.notifications.length, 0);
  const scanAfterClear = await processSettlementScheduleReminders({
    now: new Date(`${dueDateOnly}T10:15:00.000Z`),
  });
  assert.equal(scanAfterClear, 0, "clearing a notification must not allow the worker to recreate it");
  assert.equal(
    await Notification.countDocuments({ schedule: scheduleId, deletedAt: { $ne: null } }),
    2,
  );

  const snapshot = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenB}`);
  assert.equal(snapshot.body.transactions[0].amount, 500, "reminders must not change group balances");
  assert.equal(snapshot.body.pendingRequests.length, 0);
  assert.equal(snapshot.body.scheduleRequests[0].status, "accepted");
  assert.equal(snapshot.body.scheduleRequests[0].dueDateOnly, dueDateOnly);
  assert.equal(snapshot.body.scheduleRequests[0].dueStatus, "due_tomorrow");
});

test("scheduled payment completes only after receiver confirms; rejection restores accepted schedule", async () => {
  const laterLedgerExpense = await Expense.create({
    description: "Expense added after the schedule was agreed",
    amount: 25,
    paidBy: userC._id,
    group: group._id,
    splits: [{ user: userC._id, amount: 25 }],
  });

  const mismatch = await request(app)
    .post("/api/settlements/settle")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ groupId, toUserId: userB._id.toString(), amount: 250, scheduleId });
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.body.message, /match/i);

  const payment = await request(app)
    .post("/api/settlements/settle")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ groupId, toUserId: userB._id.toString(), amount: 300, scheduleId });
  assert.equal(payment.status, 201, JSON.stringify(payment.body));
  assert.equal(payment.body.status, "pending");

  let schedule = await SettlementSchedule.findById(scheduleId);
  const paymentSourceIds = new Set(payment.body.sourceExpenseIds.map(String));
  assert.equal(
    schedule.sourceExpenseIds.every((expenseId) => paymentSourceIds.has(expenseId.toString())),
    true,
    "a scheduled payment must retain the source ledger snapshot from its accepted schedule",
  );
  assert.equal(
    paymentSourceIds.has(laterLedgerExpense._id.toString()),
    true,
    "the payment also captures ledger rows present when the payment itself is recorded",
  );
  assert.equal(schedule.status, "payment_pending");
  assert.equal(schedule.paymentSettlement.toString(), payment.body._id);

  let snapshot = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(snapshot.body.confirmedSettlements.length, 0);
  assert.equal(snapshot.body.pendingRequests.length, 1);
  assert.equal(snapshot.body.scheduleRequests[0].status, "payment_pending");

  const rejected = await request(app)
    .post("/api/settlements/reject")
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ groupId, settlementId: payment.body._id, reason: "Payment not received" });
  assert.equal(rejected.status, 200);
  schedule = await SettlementSchedule.findById(scheduleId);
  assert.equal(schedule.status, "accepted");
  assert.equal(schedule.paymentSettlement, null);

  snapshot = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(snapshot.body.transactions[0].amount, 500);
  assert.equal(snapshot.body.confirmedSettlements.length, 0);

  const retry = await request(app)
    .post("/api/settlements/settle")
    .set("Authorization", `Bearer ${tokenA}`)
    .send({ groupId, toUserId: userB._id.toString(), amount: 300, scheduleId });
  assert.equal(retry.status, 201, JSON.stringify(retry.body));

  const confirmed = await request(app)
    .post("/api/settlements/confirm")
    .set("Authorization", `Bearer ${tokenB}`)
    .send({ groupId, settlementId: retry.body._id });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.status, "confirmed");

  schedule = await SettlementSchedule.findById(scheduleId);
  assert.equal(schedule.status, "completed");
  assert.equal(schedule.active, false);
  assert.ok(schedule.completedAt);

  snapshot = await request(app)
    .get(`/api/settlements/simplify/${groupId}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(snapshot.body.confirmedSettlements.length, 1);
  assert.equal(snapshot.body.transactions.length, 1);
  assert.equal(snapshot.body.transactions[0].amount, 200);
  assert.equal(snapshot.body.scheduleRequests.length, 0);
});

test("settlement and schedule transitions respect an active group mutation lock", async () => {
  const settlement = await Settlement.create({
    group: group._id,
    from: userA._id,
    to: userB._id,
    amount: 25,
    status: "pending",
  });
  const schedule = await SettlementSchedule.create({
    group: group._id,
    from: userA._id,
    to: userB._id,
    amount: 25,
    dueDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    status: "proposed",
    active: true,
  });

  await Group.updateOne(
    { _id: group._id },
    {
      $set: {
        membershipMutation: true,
        membershipMutationExpiresAt: new Date(Date.now() + 60_000),
      },
    },
  );

  try {
    const confirm = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ groupId, settlementId: settlement._id.toString() });
    const reject = await request(app)
      .post("/api/settlements/reject")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ groupId, settlementId: settlement._id.toString() });
    const cancel = await request(app)
      .delete("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ groupId, settlementId: settlement._id.toString() });
    const respond = await request(app)
      .post(`/api/settlements/schedule/${schedule._id}/respond`)
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ action: "accept" });
    const cancelSchedule = await request(app)
      .post(`/api/settlements/schedule/${schedule._id}/cancel`)
      .set("Authorization", `Bearer ${tokenA}`);

    for (const response of [confirm, reject, cancel, respond, cancelSchedule]) {
      assert.equal(response.status, 409, JSON.stringify(response.body));
      assert.match(response.body.message, /membership|updated|try again/i);
    }

    const [storedSettlement, storedSchedule] = await Promise.all([
      Settlement.findById(settlement._id).lean(),
      SettlementSchedule.findById(schedule._id).lean(),
    ]);
    assert.equal(storedSettlement.status, "pending", "payment must remain pending while membership is locked");
    assert.equal(storedSchedule.status, "proposed", "schedule must remain proposed while membership is locked");
    assert.equal(storedSchedule.active, true);
  } finally {
    await Group.updateOne(
      { _id: group._id },
      { $set: { membershipMutation: false, membershipMutationExpiresAt: null } },
    );
    await Promise.all([
      Settlement.deleteOne({ _id: settlement._id }),
      SettlementSchedule.deleteOne({ _id: schedule._id }),
    ]);
  }
});

test("group financial mutation leases serialize writes and prevent stale owners from releasing a newer lease", async () => {
  const first = await reserveGroupMutation(groupId, userA._id);
  assert.ok(first, "the first financial mutation should acquire the group lease");

  const blocked = await reserveGroupMutation(groupId, userB._id);
  assert.equal(blocked, null, "a concurrent financial mutation must not acquire the same group");

  const past = new Date(Date.now() - 1_000);
  await Group.updateOne(
    { _id: group._id, financialMutationId: first.token },
    {
      $set: {
        financialMutationExpiresAt: past,
        mutationExpiresAt: past,
      },
    },
  );

  const replacement = await reserveGroupMutation(groupId, userB._id);
  assert.ok(replacement, "a later request should recover an expired lease");
  assert.notEqual(replacement.token, first.token);

  await releaseGroupMutation(groupId, first.token);
  let storedGroup = await Group.findById(group._id).lean();
  assert.equal(
    storedGroup.financialMutationId,
    replacement.token,
    "a stale owner must not clear a replacement owner's lock",
  );
  assert.equal(storedGroup.activeMutations, 1);

  await releaseGroupMutation(groupId, replacement.token);
  storedGroup = await Group.findById(group._id).lean();
  assert.equal(storedGroup.financialMutationId, null);
  assert.equal(storedGroup.activeMutations, 0);
});

test("expense creation returns a conflict while another financial write owns the group", async () => {
  const reservation = await reserveGroupMutation(groupId, userA._id);
  assert.ok(reservation);

  try {
    const expensesBefore = await Expense.countDocuments({ group: group._id });
    const schedulesBefore = await SettlementSchedule.countDocuments({ group: group._id });

    const expense = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${tokenC}`)
      .send({
        groupId,
        description: "Concurrent expense should wait",
        amount: 20,
        splitType: "equal",
      });

    assert.equal(expense.status, 409, JSON.stringify(expense.body));
    assert.equal(await Expense.countDocuments({ group: group._id }), expensesBefore);
    assert.equal(await SettlementSchedule.countDocuments({ group: group._id }), schedulesBefore);
  } finally {
    await releaseGroupMutation(groupId, reservation.token);
  }
});

test("UPI checks are current and a prepared transfer can still be recorded after a change", async () => {
  const group = await Group.create({
    name: "UPI preflight and recovery", createdBy: userA.id,
    members: [{ user: userA.id }, { user: userB.id }, { user: userC.id }],
  });
  const expense = await Expense.create({
    group: group.id, description: "Lunch", amount: 200, paidBy: userB.id,
    splits: [{ user: userA.id, amount: 100 }, { user: userB.id, amount: 100 }],
  });
  const payment = { groupId: group.id, toUserId: userB.id, amount: 100 };
  const post = (path, data, token = tokenA) => request(app).post("/api/settlements/" + path)
    .set("Authorization", `Bearer ${token}`).send(data);
  await User.updateOne({ _id: userB.id }, { $set: { upiId: "original@oksbi" } });
  const prepared = await post("prepare-upi", payment).expect(200);
  assert.equal(prepared.body.to.upiId, "original@oksbi");
  assert.equal(await Settlement.countDocuments({ group: group.id }), 0);
  const transfer = { ...payment, upiIntent: prepared.body.upiIntent };
  const freshPayerToken = jwt.sign({ id: userA.id, email: userA.email, jti: "second-test-session" }, JWT_SECRET, { expiresIn: "1h" });
  const loadDraft = token => request(app).get(`/api/settlements/simplify/${group.id}?breakdown=1`)
    .set("Authorization", `Bearer ${token}`).expect(200);
  assert.deepEqual((await loadDraft(freshPayerToken)).body.preparedUpi, prepared.body);
  assert.equal((await loadDraft(tokenB)).body.preparedUpi, null);
  const recheck = await post("prepare-upi", transfer).expect(200);
  assert.equal(recheck.body.upiIntent, transfer.upiIntent);
  assert.equal((await post("settle", transfer).expect(400)).body.code, "UPI_REFERENCE_REQUIRED");
  await post("settle", { ...transfer, toUserId: userC.id, recordSentTransfer: true, upiReference: "BANKTEST123" }).expect(400);
  await post("settle", { ...transfer, amount: 101, recordSentTransfer: true, upiReference: "BANKTEST123" }).expect(400);
  await post("settle", { ...transfer, recordSentTransfer: true, upiReference: "BANKTEST123" }, tokenC).expect(400);
  await post("settle", { ...payment, recordSentTransfer: true, upiReference: "BANKTEST123" }).expect(400);

  await User.updateOne({ _id: userB.id }, { $set: { upiId: "updated@oksbi" } });
  await post("prepare-upi", transfer).expect(409);
  assert.equal((await post("prepare-upi", payment).expect(409)).body.code, "UPI_DRAFT_EXISTS");
  await request(app).put(`/api/expenses/${expense.id}`).set("Authorization", `Bearer ${tokenB}`)
    .send({ description: "Corrected lunch", amount: 120, splitType: "equal", members: [userA.id, userB.id] }).expect(200);
  await post("prepare-upi", transfer).expect(409);
  const conflict = await post("settle", { ...transfer, upiReference: "BANKTEST123" }).expect(409);
  assert.equal(conflict.body.code, "UPI_PAYMENT_CHANGED");
  await post("settle", { ...transfer, recordSentTransfer: true }).expect(400);
  const recovered = { ...transfer, recordSentTransfer: true, upiReference: "BANKTEST123" };
  const recorded = await post("settle", recovered, freshPayerToken).expect(201);
  assert.equal(recorded.body.status, "pending");
  assert.equal(recorded.body.amount, 100);
  assert.equal((await post("settle", recovered).expect(200)).body._id, recorded.body._id);
  await post("settle", { ...recovered, upiReference: "DIFFERENT-REFERENCE" }).expect(409);
  assert.match((await post("prepare-upi", transfer).expect(409)).body.message, /already recorded/);
  assert.equal((await loadDraft(freshPayerToken)).body.preparedUpi, null);
  await post("confirm", { groupId: group.id, settlementId: recorded.body._id }, tokenB).expect(200);
  const statement = await request(app).get(`/api/groups/${group.id}/statement`).set("Authorization", `Bearer ${tokenA}`).expect(200);
  assert.equal(statement.body.payments.length, 1);
  assert.equal(statement.body.balances.find(member => member.id === userA.id).paise, 4000);

  await Expense.create({
    group: group.id, description: "New expense", amount: 200, paidBy: userB.id,
    splits: [{ user: userA.id, amount: 100 }, { user: userB.id, amount: 100 }],
  });
  const currentPayment = { ...payment, amount: 60 };
  const current = await post("prepare-upi", currentPayment).expect(200);
  assert.equal(current.body.to.upiId, "updated@oksbi");
  const anotherReceipt = { ...currentPayment, upiIntent: current.body.upiIntent, recordSentTransfer: true };
  const duplicate = await post("settle", { ...currentPayment, upiIntent: current.body.upiIntent, upiReference: "banktest123" }).expect(409);
  assert.match(duplicate.body.message, /already recorded/);
  const discard = token => request(app).delete(`/api/settlements/prepare-upi/${group.id}`)
    .set("Authorization", `Bearer ${token}`).send({ upiIntent: current.body.upiIntent }).expect(204);
  await discard(tokenC);
  assert.equal((await loadDraft(tokenA)).body.preparedUpi.upiIntent, current.body.upiIntent);
  await discard(freshPayerToken);
  assert.equal((await loadDraft(tokenA)).body.preparedUpi, null);
  await post("settle", { ...anotherReceipt, upiReference: "BANKTEST124" }).expect(409);

  const final = await post("prepare-upi", currentPayment).expect(200);
  const expiresAt = new Date(Date.now() - 60_000);
  const claims = jwt.decode(final.body.upiIntent);
  const expiredIntent = jwt.sign({ ...claims, exp: Math.floor(expiresAt.getTime() / 1000) }, JWT_SECRET);
  await PreparedUpiTransfer.updateOne({ group: group.id, payer: userA.id }, {
    $set: { upiIntent: expiredIntent, expiresAt },
  });
  assert.equal((await loadDraft(freshPayerToken)).body.preparedUpi.requiresReceipt, true);
  const saved = { ...currentPayment, upiIntent: expiredIntent };
  await post("prepare-upi", saved).expect(400);
  await post("settle", saved).expect(400);
  await post("settle", { ...saved, recordSentTransfer: true }).expect(400);
  const afterExpiry = { ...saved, recordSentTransfer: true, upiReference: "BANKTEST124" };
  const recordedAfterExpiry = await post("settle", afterExpiry, freshPayerToken).expect(201);
  assert.equal(recordedAfterExpiry.body.status, "pending");
  assert.equal((await post("settle", afterExpiry).expect(200)).body._id, recordedAfterExpiry.body._id);
  assert.equal(await PreparedUpiTransfer.exists({ group: group.id, payer: userA.id }), null);
});

test("saved UPI recovery after key rotation requires the original draft and records once", async () => {
  const group = await Group.create({
    name: "UPI key rotation", createdBy: userA.id,
    members: [{ user: userA.id }, { user: userB.id }, { user: userC.id }],
  });
  await Expense.create({
    group: group.id, description: "Original expense", amount: 200, paidBy: userB.id,
    splits: [{ user: userA.id, amount: 100 }, { user: userB.id, amount: 100 }],
  });
  await User.updateOne({ _id: userB.id }, { $set: { upiId: "recovery@oksbi" } });
  const fields = { groupId: group.id, toUserId: userB.id, amount: 100 };
  const post = (path, data, token) => request(app).post("/api/settlements/" + path)
    .set("Authorization", `Bearer ${token}`).send(data);
  const prepared = await post("prepare-upi", fields, tokenA).expect(200);
  const previousSecret = process.env.JWT_SECRET;
  const rotated = randomUUID();
  process.env.JWT_SECRET = rotated;
  const session = user => jwt.sign({ id: user.id }, rotated, { expiresIn: "1h" });
  try {
    const newPayer = session(userA);
    const draft = { ...fields, upiIntent: prepared.body.upiIntent };
    const claim = { ...draft, recordSentTransfer: true, upiReference: "ROTATED-UTR-100" };
    await post("settle", draft, newPayer).expect(400);
    await post("settle", { ...claim, amount: 99 }, newPayer).expect(400);
    await post("settle", { ...claim, upiIntent: draft.upiIntent + "x" }, newPayer).expect(400);
    await post("settle", claim, session(userC)).expect(400);
    const recorded = await post("settle", claim, newPayer).expect(201);
    assert.equal(recorded.body.status, "pending");
    assert.equal(recorded.body.preparedUpiTokenHash, undefined);
    assert.equal((await post("settle", claim, newPayer).expect(200)).body._id, recorded.body._id);
    await post("confirm", { groupId: group.id, settlementId: recorded.body._id }, session(userB)).expect(200);
    assert.equal(await Settlement.countDocuments({ group: group.id, status: "confirmed" }), 1);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});

test("repairs missing and unlinked legacy scheduled payments without duplicating them", async () => {
  for (const interruption of ["before-payment", "before-legacy-link"]) {
    const group = await Group.create({
      name: interruption, createdBy: userA.id, members: [{ user: userA.id }, { user: userB.id }],
    });
    await Expense.create({
      group: group.id, description: "Scheduled expense", amount: 100, paidBy: userB.id,
      splits: [{ user: userA.id, amount: 50 }, { user: userB.id, amount: 50 }],
    });
    const schedule = await SettlementSchedule.create({
      group: group.id, from: userA.id, to: userB.id, amount: 50, status: "payment_pending",
      dueDate: new Date(Date.now() + 86400000), active: true,
      paymentSettlement: interruption === "before-payment" ? new mongoose.Types.ObjectId() : null,
    });
    const key = "restart-schedule-" + interruption;
    const requestBody = { groupId: group.id, toUserId: userB.id, amount: 50, scheduleId: schedule.id };
    let previous;
    if (interruption === "before-legacy-link") {
      const idempotencyHash = createHash("sha256").update(JSON.stringify({
        groupId: group.id, from: userA.id, to: userB.id, amountPaise: 5000, scheduleId: schedule.id,
      })).digest("hex");
      previous = await Settlement.create({
        group: group.id, from: userA.id, to: userB.id, amount: 50, status: "pending", idempotencyKey: key, idempotencyHash,
      });
    }
    await request(app).get(`/api/settlements/simplify/${group.id}`)
      .set("Authorization", `Bearer ${tokenA}`).expect(200);
    const repaired = await SettlementSchedule.findById(schedule.id);
    assert.equal(repaired.status, previous ? "payment_pending" : "accepted");
    assert.equal(repaired.paymentSettlement?.toString() ?? null, previous?.id ?? null);

    const record = await request(app).post("/api/settlements/settle").set("Authorization", `Bearer ${tokenA}`)
      .set("Idempotency-Key", key).send(requestBody).expect(previous ? 200 : 201);
    if (previous) assert.equal(record.body._id, previous.id);
    assert.equal(await Settlement.countDocuments({ group: group.id }), 1);
    await request(app).post("/api/settlements/confirm").set("Authorization", `Bearer ${tokenB}`)
      .send({ groupId: group.id, settlementId: record.body._id }).expect(200);
    assert.equal((await SettlementSchedule.findById(schedule.id)).status, "completed");
  }
});

test("an expired transfer is credited in full after the original expense changes", async () => {
  const reviewGroup = await Group.create({
    name: "Changed balance after expiry",
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  const reviewGroupId = reviewGroup.id;
  const expense = await Expense.create({
    group: reviewGroup._id, description: "Shared bill", amount: 200, paidBy: userB._id,
    splits: [{ user: userA._id, amount: 100 }, { user: userB._id, amount: 100 }],
  });
  const auth = token => ({ Authorization: `Bearer ${token}` });
  const original = await request(app).post("/api/settlements/settle").set(auth(tokenA))
    .send({ groupId: reviewGroupId, toUserId: userB.id, amount: 100, upiReference: "TEST-ORIGINAL-123" });
  assert.equal(original.status, 201, JSON.stringify(original.body));
  const settlementId = original.body._id;
  await Settlement.collection.updateOne({ _id: new mongoose.Types.ObjectId(settlementId) }, {
    $set: { createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) },
  });
  const simplify = token => request(app).get(`/api/settlements/simplify/${reviewGroupId}?breakdown=1`).set(auth(token));

  const expired = await simplify(tokenB);
  assert.equal(expired.status, 200, JSON.stringify(expired.body));
  assert.equal(expired.body.expiredAttempts[0]._id, settlementId);
  const edit = await request(app).put(`/api/expenses/${expense.id}`).set(auth(tokenB))
    .send({ description: "Corrected shared bill", amount: 120, splitType: "equal" });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal((await simplify(tokenB)).body.balanceBreakdown.confirmedPaise, 6000);
  const confirm = (token, id = settlementId) => request(app).post("/api/settlements/confirm")
    .set(auth(token)).send({ groupId: reviewGroupId, settlementId: id, reviewExpired: true });
  assert.equal((await confirm(tokenA)).status, 404);
  for (let i = 0; i < 2; i++) {
    const receipt = await confirm(tokenB);
    assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
    assert.equal(receipt.body._id, settlementId);
    assert.equal(receipt.body.amount, 100);
  }

  const expectedBalances = new Map([[userA.id, 4000], [userB.id, -4000]]);
  for (const [token, viewer] of [[tokenA, userA], [tokenB, userB]]) {
    const result = await simplify(token);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.expiredAttempts.length, 0);
    assert.equal(result.body.balanceBreakdown.confirmedPaise, expectedBalances.get(viewer.id));
    assert.deepEqual(result.body.transactions.map(({ from, to, amount }) => [from._id, to._id, amount]),
      [[userB.id, userA.id, 40]]);
    const statement = await request(app).get(`/api/groups/${reviewGroupId}/statement`).set(auth(token));
    assert.equal(statement.status, 200, JSON.stringify(statement.body));
    assert.deepEqual(statement.body.payments.map(({ id, amount }) => [id, amount]), [[settlementId, 100]]);
    assert.equal(statement.body.balances.find(member => member.id === viewer.id).paise, expectedBalances.get(viewer.id));
  }
  assert.equal(await ActivityLog.countDocuments({ group: reviewGroup._id, type: "settlement_confirmed" }), 1);

  const duplicate = await Settlement.create({
    group: reviewGroup._id, from: userA._id, to: userB._id, amount: 100,
    status: "expired", upiReference: "test-original-123",
  });
  const duplicateReceipt = await confirm(tokenB, duplicate.id);
  assert.equal(duplicateReceipt.status, 409, JSON.stringify(duplicateReceipt.body));
  assert.match(duplicateReceipt.body.message, /already confirmed/i);
  assert.equal(await Settlement.countDocuments({ group: reviewGroup._id, status: "confirmed" }), 1);
});

test("the recipient can review and confirm an expired transfer without recording it twice", async () => {
  const expiryGroup = await Group.create({
    name: `Expired confirmation test ${Date.now()}`,
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  const expiryGroupId = expiryGroup._id.toString();

  let payment;
  let schedule;
  try {
    await Expense.create({
      group: expiryGroup._id, description: "Original shared expense", amount: 50, paidBy: userB._id,
      splits: [{ user: userA._id, amount: 25 }, { user: userB._id, amount: 25 }],
    });
    payment = await Settlement.create({
      group: expiryGroup._id,
      from: userA._id,
      to: userB._id,
      amount: 25,
      status: "pending",
    });
    schedule = await SettlementSchedule.create({
      group: expiryGroup._id,
      from: userA._id,
      to: userB._id,
      amount: 25,
      dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      status: "payment_pending",
      active: true,
      paymentSettlement: payment._id,
    });

    await Settlement.collection.updateOne(
      { _id: payment._id },
      { $set: { createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) } },
    );

    const confirm = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ groupId: expiryGroupId, settlementId: payment._id.toString() });

    assert.equal(confirm.status, 409, JSON.stringify(confirm.body));
    assert.match(confirm.body.message, /no longer pending/i);
    const storedPayment = await Settlement.findById(payment._id).lean();
    const storedSchedule = await SettlementSchedule.findById(schedule._id).lean();
    assert.equal(storedPayment.status, "expired");
    assert.equal(storedSchedule.status, "payment_pending");
    assert.equal(storedSchedule.active, true);
    assert.equal(String(storedSchedule.paymentSettlement), payment.id);

    const another = await request(app).post("/api/settlements/settle")
      .set("Authorization", `Bearer ${tokenA}`).send({ groupId: expiryGroupId, toUserId: userB.id, amount: 25 });
    assert.equal(another.status, 409);
    const review = () => request(app).post("/api/settlements/confirm").set("Authorization", `Bearer ${tokenB}`)
      .send({ groupId: expiryGroupId, settlementId: payment.id, reviewExpired: true });
    for (let i = 0; i < 2; i++) {
      const result = await review();
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body._id, payment.id);
    }
    assert.equal(await Settlement.countDocuments({ group: expiryGroup._id, status: "confirmed" }), 1);
    assert.equal((await SettlementSchedule.findById(schedule.id)).status, "completed");

    const superseded = await Settlement.create({
      group: expiryGroup._id, from: userA._id, to: userB._id, amount: 5, status: "expired",
      createdAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
    });
    await Expense.create({
      group: expiryGroup._id, description: "Unrelated new debt", amount: 100, paidBy: userB._id,
      splits: [{ user: userA._id, amount: 50 }, { user: userB._id, amount: 50 }],
    });
    const obsolete = await request(app).post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ groupId: expiryGroupId, settlementId: superseded.id, reviewExpired: true });
    assert.equal(obsolete.status, 409);
    assert.equal((await Settlement.findById(superseded.id)).status, "expired");
  } finally {
    await Promise.all([
      Settlement.deleteMany({ group: expiryGroup._id }),
      SettlementSchedule.deleteMany({ group: expiryGroup._id }),
      Expense.deleteMany({ group: expiryGroup._id }),
      Group.deleteOne({ _id: expiryGroup._id }),
    ]);
  }
});


const addDaysDateOnly = (dateOnly, days) => {
  const date = new Date(`${dateOnly}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

test("overdue reminder day counts follow the schedule timezone at UTC date boundaries", async () => {
  const timezoneGroup = await Group.create({
    name: `Timezone reminder boundary ${Date.now()}`,
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  try {
    // At 20:00 UTC, Kolkata is already on the next calendar day.
    const utcToday = new Date().toISOString().slice(0, 10);
    const now = new Date(`${utcToday}T20:00:00.000Z`);
    const localToday = addDaysDateOnly(utcToday, 1);
    const dueDate = addDaysDateOnly(localToday, -4);
    const schedule = await SettlementSchedule.create({
      group: timezoneGroup._id,
      from: userA._id,
      to: userB._id,
      amount: 250,
      dueDate: new Date(`${dueDate}T12:00:00.000Z`),
      timeZone: "Asia/Kolkata",
      status: "accepted",
      active: true,
    });

    const created = await processSettlementScheduleReminders({ now });
    const reminders = await Notification.find({ schedule: schedule._id, reminderStage: "overdue" }).lean();
    assert.equal(created, 2, "Kolkata-local Day 4 should trigger reminders even while UTC is Day 3");
    assert.equal(reminders.length, 2);
    assert.equal(reminders.every(item => item.dedupeKey.includes("day4")), true);
  } finally {
    await Promise.all([
      Settlement.deleteMany({ group: timezoneGroup._id }),
      SettlementSchedule.deleteMany({ group: timezoneGroup._id }),
      Expense.deleteMany({ group: timezoneGroup._id }),
      ActivityLog.deleteMany({ group: timezoneGroup._id }),
      Notification.deleteMany({ group: timezoneGroup._id }),
      Group.deleteOne({ _id: timezoneGroup._id }),
    ]);
  }
});

test("overdue accepted schedules notify both participants once and cannot be cancelled", async () => {
  const overdueGroup = await Group.create({
    name: `Overdue schedule policy ${Date.now()}`,
    members: [{ user: userA._id }, { user: userB._id }],
    createdBy: userA._id,
  });
  try {
    await Expense.create({
      description: "Overdue policy debt",
      amount: 500,
      paidBy: userB._id,
      group: overdueGroup._id,
      splits: [{ user: userA._id, amount: 250 }, { user: userB._id, amount: 250 }],
    });
    const today = new Date().toISOString().slice(0, 10);
    const schedule = await SettlementSchedule.create({
      group: overdueGroup._id,
      from: userA._id,
      to: userB._id,
      amount: 100,
      dueDate: new Date(`${addDaysDateOnly(today, -4)}T12:00:00.000Z`),
      timeZone: "UTC",
      status: "accepted",
      active: true,
    });

    const cancelAttempt = await request(app)
      .post(`/api/settlements/schedule/${schedule._id}/cancel`)
      .set("Authorization", `Bearer ${tokenA}`);
    assert.equal(cancelAttempt.status, 409);

    const now = new Date(`${today}T15:00:00.000Z`);
    await processSettlementScheduleReminders({ now });
    const alerts = await Notification.find({
      schedule: schedule._id,
      reminderStage: "overdue",
    }).lean();
    assert.equal(alerts.length, 2);
    assert.equal(alerts.some((item) => item.user.toString() === userA._id.toString()), true);
    assert.equal(alerts.some((item) => item.user.toString() === userB._id.toString()), true);
    assert.equal(alerts.every((item) => item.type === "settlement_schedule_overdue"), true);

    await processSettlementScheduleReminders({ now });
    assert.equal(
      await Notification.countDocuments({ schedule: schedule._id, reminderStage: "overdue" }),
      2,
      "Day-4 reminders must be idempotent across repeated scans",
    );

    // Simulate a separate schedule whose Day-4 reminder was missed.
    const day6 = new Date(`${addDaysDateOnly(today, 2)}T15:00:00.000Z`);
    const missedDay4Schedule = await SettlementSchedule.create({
      group: overdueGroup._id,
      from: userB._id,
      to: userA._id,
      amount: 80,
      dueDate: new Date(`${addDaysDateOnly(today, -2)}T12:00:00.000Z`),
      timeZone: "UTC",
      status: "accepted",
      active: true,
    });
    await processSettlementScheduleReminders({ now: day6 });
    const catchupRows = await Notification.find({
      schedule: missedDay4Schedule._id,
      reminderStage: "overdue",
    }).lean();
    assert.equal(catchupRows.length, 2, "Day-6 catch-up should create the missed Day-4 reminders");
    assert.equal(
      catchupRows.every(item => item.dedupeKey.includes("day4")),
      true,
      "the catch-up scan should use the stable Day-4 dedupe key",
    );

    await processSettlementScheduleReminders({ now: day6 });
    assert.equal(
      await Notification.countDocuments({ schedule: missedDay4Schedule._id, reminderStage: "overdue" }),
      2,
      "catch-up reminders must remain idempotent across repeated scans",
    );
  } finally {
    await Promise.all([
      Settlement.deleteMany({ group: overdueGroup._id }),
      SettlementSchedule.deleteMany({ group: overdueGroup._id }),
      Expense.deleteMany({ group: overdueGroup._id }),
      ActivityLog.deleteMany({ group: overdueGroup._id }),
      Notification.deleteMany({ group: overdueGroup._id }),
      Group.deleteOne({ _id: overdueGroup._id }),
    ]);
  }
});
