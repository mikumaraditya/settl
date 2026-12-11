import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import dotenv from "dotenv";
import request from "supertest";
dotenv.config();

import app from "../src/app.js";
import ActivityLog from "../src/models/ActivityLog.js";
import Expense from "../src/models/Expense.js";
import Group from "../src/models/Group.js";
import Message from "../src/models/Message.js";
import Notification from "../src/models/Notification.js";
import Settlement from "../src/models/Settlement.js";
import User from "../src/models/User.js";
import { publishPaymentAlert } from "../src/services/notifications.js";
import { acquireMembershipMutation, releaseMembershipMutation } from "../src/routes/groups.js";
import { connectTestDatabase, disconnectTestDatabase } from "./testDbHelper.mjs";

describe("MVP core group-to-settlement journey", () => {
  let owner;
  let member;
  let ownerToken;
  let memberToken;
  const groupIds = [];
  const userIds = [];

  before(async () => {
    await connectTestDatabase();
    process.env.JWT_SECRET ||= "settl-mvp-core-journey-test-secret";

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    [owner, member] = await User.create([
      {
        name: "Journey Group Owner",
        email: `journey-owner-${suffix}@example.com`,
        password: "test-password-hash",
        isEmailVerified: true,
      },
      {
        name: "Journey Group Member",
        email: `journey-member-${suffix}@example.com`,
        password: "test-password-hash",
        isEmailVerified: true,
      },
    ]);
    userIds.push(owner._id, member._id);

    const secret = process.env.JWT_SECRET;
    ownerToken = jwt.sign({ id: owner._id.toString() }, secret, { expiresIn: "1h" });
    memberToken = jwt.sign({ id: member._id.toString() }, secret, { expiresIn: "1h" });
  });

  after(async () => {
    if (groupIds.length) {
      const groupFilter = { group: { $in: groupIds } };
      await Promise.all([
        Message.deleteMany(groupFilter),
        Expense.deleteMany(groupFilter),
        Settlement.deleteMany(groupFilter),
        ActivityLog.deleteMany(groupFilter),
        Group.deleteMany({ _id: { $in: groupIds } }),
      ]);
    }
    if (userIds.length) await User.deleteMany({ _id: { $in: userIds } });
    await disconnectTestDatabase();
  });

  it("reminds the payer about only aged unpaid shares and restores them after rejection", async () => {
    const group = await Group.create({
      name: "Aged balances",
      createdBy: owner._id,
      members: [{ user: owner._id, role: "admin" }, { user: member._id, role: "member" }],
    });
    const groupId = group.id;
    groupIds.push(group._id);
    const dayMs = 24 * 60 * 60 * 1000;
    for (const [description, amount, age] of [["Old expense", 20, 8], ["New expense", 12, 6]]) {
      const response = await request(app).post("/api/expenses")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ groupId, description, amount, members: [owner.id, member.id], splitType: "equal" });
      assert.equal(response.status, 201, JSON.stringify(response.body));
      await Expense.collection.updateOne({ _id: new mongoose.Types.ObjectId(response.body._id) }, {
        $set: { createdAt: new Date(Date.now() - age * dayMs) },
      });
    }

    const getOverview = async (token = ownerToken) => {
      const response = await request(app).get(`/api/settlements/simplify/${groupId}`)
        .set("Authorization", `Bearer ${token}`);
      assert.equal(response.status, 200);
      return response.body;
    };
    const getAttentionBalances = async (token = ownerToken) => {
      const { agedUnpaidAmount, rejectedUnpaidAmount } = await getOverview(token);
      return [agedUnpaidAmount, rejectedUnpaidAmount];
    };
    const payment = async (amount) => {
      const response = await request(app).post("/api/settlements/settle")
        .set("Authorization", `Bearer ${ownerToken}`).send({ groupId, toUserId: member.id, amount, upiReference: "TESTREF123" });
      assert.equal(response.status, 201, JSON.stringify(response.body));
      return response.body._id;
    };
    const respond = async (action, settlementId) => {
      const response = await request(app).post(`/api/settlements/${action}`)
        .set("Authorization", `Bearer ${memberToken}`).send({ groupId, settlementId });
      assert.equal(response.status, 200, JSON.stringify(response.body));
    };

    assert.deepEqual(await getAttentionBalances(), [10, 0]);
    assert.deepEqual(await getAttentionBalances(memberToken), [0, 0]);
    const first = await payment(4);
    assert.deepEqual(await getAttentionBalances(), [6, 0]);
    const statement = () => request(app).get(`/api/groups/${groupId}/statement`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.deepEqual((await statement()).body.balances.map(row => row.availablePaise), [-1200, 1200]);
    await respond("reject", first);
    assert.deepEqual(await getAttentionBalances(), [10, 4]);
    const rejectedStatement = (await statement()).body;
    assert.deepEqual(rejectedStatement.pendingPayments, []);
    assert.deepEqual(rejectedStatement.balances.map(row => row.availablePaise), [-1600, 1600]);
    assert.deepEqual(await getAttentionBalances(memberToken), [0, 0]);
    const { rejectedAttempts } = await getOverview();
    assert.equal(rejectedAttempts.length, 1);
    assert.equal(rejectedAttempts[0]._id, first);
    assert.equal(rejectedAttempts[0].amount, 4);
    assert.equal(rejectedAttempts[0].outstandingPaise, 400);
    assert.equal(rejectedAttempts[0].recipientName, member.name);
    assert.equal(rejectedAttempts[0].upiReference, "TESTREF123");
    assert.deepEqual((await getOverview(memberToken)).rejectedAttempts, []);
    const second = await payment(10);
    assert.deepEqual(await getAttentionBalances(), [0, 0]);
    await respond("confirm", second);
    assert.deepEqual(await getAttentionBalances(), [0, 0]);
    assert.deepEqual((await getOverview()).rejectedAttempts, []);
  });

  it("subtracts a rejection only from the aged balance owed to that recipient", async () => {
    const newerCreditor = await User.create({
      name: "Newer creditor", email: "newer-creditor@example.com",
      password: "test-password-hash", isEmailVerified: true,
    });
    userIds.push(newerCreditor._id);
    const group = await Group.create({
      name: "Three-member reminder",
      createdBy: owner._id,
      members: [owner, member, newerCreditor].map(user => ({ user: user._id, role: "member" })),
    });
    groupIds.push(group._id);
    for (const [creditor, share, days] of [[member, 100, 8], [newerCreditor, 120, 1]]) {
      await Expense.create({
        group: group.id, paidBy: creditor.id, amount: share * 2,
        description: "Shared costs",
        splits: [{ user: owner.id, amount: share }, { user: creditor.id, amount: share }],
        createdAt: new Date(Date.now() - days * 86400000),
      });
    }

    const record = async (recipient, amount) => {
      const result = await request(app).post("/api/settlements/settle")
        .set("Authorization", `Bearer ${ownerToken}`).send({ groupId: group.id, toUserId: recipient.id, amount });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return result.body._id;
    };
    const respond = async (recipient, settlementId, action) => {
      const token = jwt.sign({ id: recipient.id }, process.env.JWT_SECRET, { expiresIn: "1h" });
      const result = await request(app).post(`/api/settlements/${action}`)
        .set("Authorization", `Bearer ${token}`).send({ groupId: group.id, settlementId });
      assert.equal(result.status, 200, JSON.stringify(result.body));
    };
    const expectReminder = async (aged, reminder, rejected) => {
      const result = await request(app).get(`/api/settlements/simplify/${group.id}`)
        .set("Authorization", `Bearer ${ownerToken}`);
      assert.equal(result.status, 200);
      const { agedUnpaidAmount, agedReminderAmount, rejectedUnpaidAmount } = result.body;
      assert.deepEqual([agedUnpaidAmount, agedReminderAmount, rejectedUnpaidAmount], [aged, reminder, rejected]);
    };

    await expectReminder(100, 100, 0);
    const newerPayment = await record(newerCreditor, 50);
    await expectReminder(100, 100, 0);
    await respond(newerCreditor, newerPayment, "reject");
    await expectReminder(100, 100, 50);
    await respond(member, await record(member, 25), "reject");
    await expectReminder(100, 75, 75);
    await respond(newerCreditor, await record(newerCreditor, 50), "confirm");
    await expectReminder(100, 75, 25);
    await respond(member, await record(member, 100), "confirm");
    await expectReminder(0, 0, 0);
  });

  it("keeps the payer's transfer on hold when a new expense changes who they would pay", async () => {
    const thirdMember = await User.create({
      name: "Payment hold creditor", email: "payment-hold-creditor@example.com",
      password: "test-password-hash", isEmailVerified: true,
    });
    userIds.push(thirdMember._id);
    const group = await Group.create({
      name: "Pending payment after a new expense", createdBy: owner.id,
      members: [owner, member, thirdMember].map(user => ({ user: user.id })),
    });
    groupIds.push(group._id);
    const expense = (creditor, debtor, description) => Expense.create({
      group: group.id, paidBy: creditor.id, amount: 200, description,
      splits: [{ user: debtor.id, amount: 100 }, { user: creditor.id, amount: 100 }],
    });
    const record = (toUserId, amount) => request(app).post("/api/settlements/settle")
      .set("Authorization", `Bearer ${ownerToken}`).send({ groupId: group.id, toUserId, amount });
    const overview = () => request(app).get(`/api/settlements/simplify/${group.id}?breakdown=1`)
      .set("Authorization", `Bearer ${ownerToken}`);
    const respond = (action, settlementId) => request(app).post(`/api/settlements/${action}`)
      .set("Authorization", `Bearer ${memberToken}`).send({ groupId: group.id, settlementId });

    await expense(member, owner, "Alice owes Bob");
    const partial = await record(member.id, 40);
    assert.equal(partial.status, 201, JSON.stringify(partial.body));
    await expense(thirdMember, member, "Bob owes Carol");
    const withPartial = await overview();
    assert.deepEqual(withPartial.body.transactions.map(({ from, to, amount }) => [from._id, to._id, amount]),
      [[owner.id, thirdMember.id, 60]]);
    assert.equal((await record(thirdMember.id, 61)).status, 409);
    assert.equal((await respond("reject", partial.body._id)).status, 200);
    assert.equal((await overview()).body.transactions[0].amount, 100);

    // Restore the original obligation before recording the full payment.
    await Expense.deleteOne({ group: group.id, description: "Bob owes Carol" });
    const full = await record(member.id, 100);
    assert.equal(full.status, 201, JSON.stringify(full.body));
    await expense(thirdMember, member, "Bob owes Carol again");
    const held = await overview();
    assert.deepEqual(held.body.transactions, []);
    assert.equal(held.body.pendingRequests[0]._id, full.body._id);
    assert.equal(held.body.balanceBreakdown.confirmedPaise, -10000);
    assert.equal(held.body.balanceBreakdown.pendingAdjustmentPaise, 10000);
    const statement = await request(app).get(`/api/groups/${group.id}/statement`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.equal(statement.body.payments.length, 0);
    assert.equal(statement.body.balances.find(balance => balance.id === owner.id).availablePaise, 0);
    assert.equal((await record(thirdMember.id, 100)).status, 409);

    assert.equal((await respond("confirm", full.body._id)).status, 200);
    const settled = await overview();
    assert.equal(settled.body.balanceBreakdown.confirmedPaise, 0);
    assert.deepEqual(settled.body.transactions.map(({ from, to, amount }) => [from._id, to._id, amount]),
      [[member.id, thirdMember.id, 100]]);
  });

  it("credits a UPI reference only once across groups, including concurrent confirmations and legacy credits", async () => {
    await Settlement.createIndexes();
    const groups = await Group.create(["First transfer group", "Second transfer group", "Legacy transfer group", "New transfer group"]
      .map(name => ({
        name, createdBy: owner._id,
        members: [{ user: owner._id, role: "admin" }, { user: member._id, role: "member" }],
      })));
    groupIds.push(...groups.map(group => group._id));

    const payment = { from: owner._id, to: member._id, amount: 10 };
    const attempts = await Settlement.create([
      { ...payment, group: groups[0]._id, status: "pending", upiReference: "CrossGroup123" },
      { ...payment, group: groups[1]._id, status: "pending", upiReference: "crossgroup123" },
    ]);
    const confirm = (attempt) => request(app).post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ groupId: attempt.group, settlementId: attempt._id });
    const results = await Promise.all(attempts.map(confirm));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    assert.match(results.find(result => result.status === 409).body.message, /already confirmed/);
    assert.equal(await Settlement.countDocuments({ _id: { $in: attempts.map(attempt => attempt._id) }, status: "confirmed" }), 1);
    const successfulAttempt = attempts[results.findIndex(result => result.status === 200)];
    assert.equal((await confirm(successfulAttempt)).status, 200);

    // Older confirmed rows may have a reference without the new credit key.
    await Settlement.collection.insertOne({ ...payment, group: groups[2]._id, upiReference: "LegacyRef456" });
    await Expense.create({
      group: groups[3]._id, description: "Shared lunch", amount: 60, paidBy: member._id,
      splits: [{ user: owner._id, amount: 30 }, { user: member._id, amount: 30 }],
    });
    const record = (upiReference) => request(app).post("/api/settlements/settle")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ groupId: groups[3]._id, toUserId: member.id, amount: 10, upiReference });
    for (const upiReference of ["CROSSGROUP123", "legacyref456"]) {
      const result = await record(upiReference);
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.match(result.body.message, /UPI reference is already recorded/);
    }
    const distinct = await record("DistinctRef789");
    assert.equal(distinct.status, 201, JSON.stringify(distinct.body));
    assert.equal((await confirm({ group: groups[3]._id, _id: distinct.body._id })).status, 200);
  });

  it("honors legacy confirmations on both screens and retains only UPI fingerprints after group deletion", async (t) => {
    await Settlement.createIndexes();
    const [original, other] = await Group.create(["Legacy settled group", "Another shared group"].map(name => ({
      name, createdBy: owner._id,
      members: [{ user: owner._id, role: "admin" }, { user: member._id, role: "member" }],
    })));
    groupIds.push(original._id, other._id);
    const older = new Date(Date.now() - 15 * 86400000);
    await Expense.create([original, other].map(group => ({
      group: group.id, description: "Shared expense", amount: 40, paidBy: member.id, createdAt: older,
      splits: [{ user: owner.id, amount: 20 }, { user: member.id, amount: 20 }],
    })));
    const participants = { from: owner._id, to: member._id, amount: 10 };
    const { insertedId: legacyId } = await Settlement.collection.insertOne({
      ...participants, group: original._id, upiReference: "ArchivedLegacyRef", createdAt: older,
    });

    for (const token of [ownerToken, memberToken]) {
      const simplify = await request(app).get(`/api/settlements/simplify/${original.id}`)
        .set("Authorization", `Bearer ${token}`).expect(200);
      const statement = await request(app).get(`/api/groups/${original.id}/statement`)
        .set("Authorization", `Bearer ${token}`).expect(200);
      assert.deepEqual(simplify.body.confirmedSettlements.map(payment => [payment._id, payment.status]), [
        [legacyId.toString(), "confirmed"],
      ]);
      assert.deepEqual(simplify.body.expiredAttempts, []);
      assert.deepEqual(simplify.body.pendingRequests, []);
      assert.deepEqual(simplify.body.transactions.map(payment => payment.amount), [10]);
      assert.deepEqual(statement.body.payments.map(payment => payment.id), [legacyId.toString()]);
      assert.deepEqual(statement.body.expiredPayments, []);
      assert.equal(statement.body.balances.find(balance => balance.id === owner.id).availablePaise, -1000);
    }

    const record = (group, upiReference) => request(app).post("/api/settlements/settle")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ groupId: group.id, toUserId: member.id, amount: 10, upiReference });
    const confirm = (group, settlementId) => request(app).post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${memberToken}`).send({ groupId: group.id, settlementId });
    const modern = await record(original, "ArchivedModernRef").expect(201);
    await confirm(original, modern.body._id).expect(200);
    const remove = (suffix = "") => request(app).delete(`/api/groups/${original.id}${suffix}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    const failure = t.mock.method(Expense, "deleteMany", async () => { throw new Error("Simulated interrupted group cleanup"); });
    try {
      const interrupted = await remove().expect(500);
      assert.equal(interrupted.body.code, "GROUP_DELETION_PENDING");
    } finally {
      failure.mock.restore();
    }
    await remove("?resume=1").expect(200);
    assert.equal(await Settlement.countDocuments({ group: original._id }), 0);
    const archived = await Settlement.collection.find({ upiCreditArchived: true }).toArray();
    assert.equal(archived.length, 2);
    for (const row of archived) {
      assert.deepEqual(Object.keys(row).sort(), ["_id", "upiCreditArchived", "upiCreditFingerprint"]);
      assert.match(row.upiCreditFingerprint, /^[a-f0-9]{64}$/);
    }
    for (const reference of ["archivedlegacyref", "ARCHIVEDMODERNREF"]) {
      const duplicate = await record(other, reference).expect(409);
      assert.match(duplicate.body.message, /UPI reference is already recorded/);
    }
    const preexisting = await Settlement.create({
      ...participants, group: other._id, status: "pending", upiReference: "ARCHIVEDLEGACYREF",
    });
    const duplicate = await confirm(other, preexisting.id).expect(409);
    assert.match(duplicate.body.message, /already confirmed/);
    assert.equal((await Settlement.findById(preexisting.id)).status, "pending");
  });

  it("recovers each committed expense edit and payment confirmation once after an activity write interruption", async (t) => {
    const group = await Group.create({
      name: "Activity recovery", createdBy: owner._id,
      members: [{ user: owner._id, role: "admin" }, { user: member._id, role: "member" }],
    });
    groupIds.push(group._id);
    const expense = await Expense.create({
      group: group.id, description: "Shared meal", amount: 20, paidBy: owner.id,
      splits: [{ user: owner.id, amount: 10 }, { user: member.id, amount: 10 }],
    });
    const interrupted = t.mock.method(ActivityLog, "updateOne", () => { throw Error("Simulated interruption before activity materialization"); });
    let paymentId;
    try {
      for (const [description, amount] of [["Corrected meal", 22], ["Final meal", 24]]) {
        const edit = await request(app).put(`/api/expenses/${expense.id}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ description, amount, category: "food", splitType: "equal" }).expect(200);
        assert.equal(edit.body.pendingActivity, undefined);
      }
      const payment = await request(app).post("/api/settlements/settle")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ groupId: group.id, toUserId: owner.id, amount: 12 }).expect(201);
      paymentId = payment.body._id;
      const confirmation = await request(app).post("/api/settlements/confirm")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ groupId: group.id, settlementId: paymentId }).expect(200);
      assert.equal(confirmation.body.pendingActivity, undefined);
    } finally {
      interrupted.mock.restore();
    }
    const relevant = ["expense_updated", "settlement_confirmed"];
    const byGroup = { group: group._id, type: { $in: relevant } };
    assert.equal(await ActivityLog.countDocuments(byGroup), 0);
    assert.equal((await Expense.findById(expense.id).select("+pendingActivity")).pendingActivity.length, 2);
    assert.equal((await Settlement.findById(paymentId).select("+pendingActivity")).pendingActivity.length, 1);
    const activity = token => request(app).get(`/api/settlements/group/${group.id}/activity?view=important`)
      .set("Authorization", `Bearer ${token}`).expect(200);
    for (const response of await Promise.all([activity(ownerToken), activity(memberToken)])) {
      const recovered = response.body.logs.filter(log => relevant.includes(log.type));
      assert.deepEqual(recovered.map(log => log.type), ["settlement_confirmed", "expense_updated", "expense_updated"]);
      assert.equal(recovered[0].meta.amount, 12);
      assert.deepEqual(recovered.slice(1).map(log => [log.meta.before.amount, log.meta.after.amount]), [[22, 24], [20, 22]]);
    }
    assert.equal(await ActivityLog.countDocuments(byGroup), 3);
    assert.equal((await Expense.findById(expense.id).select("+pendingActivity")).pendingActivity.length, 0);
    assert.equal((await Settlement.findById(paymentId).select("+pendingActivity")).pendingActivity.length, 0);
  });

  it("clears resolved payment requests after interrupted cleanup and delayed delivery and keeps the payer's confirmation", async (t) => {
    const group = await Group.create({
      name: "Resolved alert recovery", createdBy: owner._id,
      members: [{ user: owner._id, role: "admin" }, { user: member._id, role: "member" }],
    });
    groupIds.push(group._id);
    const pending = () => Settlement.create({
      group: group._id, from: owner._id, to: member._id, amount: 10, status: "pending", requestAlertPending: new Date(),
    });
    const resolve = (settlement, action) => request(app).post(`/api/settlements/${action}`)
      .set("Authorization", `Bearer ${action === "cancel" ? ownerToken : memberToken}`)
      .send({ groupId: group.id, settlementId: settlement.id }).expect(200);
    const alertKey = payment => ({ user: member._id, dedupeKey: `settlement:${payment.id}:payment` });
    const alerts = () => request(app).get("/api/notifications").query({ unread: 1 })
      .set("Authorization", `Bearer ${memberToken}`).expect(200);

    for (const action of ["cancel", "confirm", "reject"]) {
      const visible = await pending();
      await publishPaymentAlert(visible, "payment");
      const row = await Notification.findOne(alertKey(visible));
      const before = await alerts();
      assert.ok(before.body.notifications.some(alert => alert.id === row.id));

      const updateNotification = Notification.updateOne;
      const interrupted = t.mock.method(Notification, "updateOne", function (filter, update, ...options) {
        if (filter.dedupeKey === row.dedupeKey && update.$set?.deletedAt) throw Error("Simulated request cleanup interruption");
        return updateNotification.call(this, filter, update, ...options);
      });
      try {
        await resolve(visible, action);
      } finally {
        interrupted.mock.restore();
      }
      assert.equal((await Notification.findById(row.id)).deletedAt, null);
      const recovered = await alerts();
      assert.equal(recovered.body.unreadCount, before.body.unreadCount - 1);
      assert.ok(recovered.body.notifications.every(alert => alert.id !== row.id));
      const confirmationKey = { user: owner._id, dedupeKey: `settlement:${visible.id}:confirmed`, deletedAt: null };
      assert.equal(await Notification.countDocuments(confirmationKey), action === "confirm" ? 1 : 0);

      const delayed = await pending();
      await resolve(delayed, action);
      await publishPaymentAlert(delayed, "payment");
      assert.equal(await Notification.countDocuments(alertKey(delayed)), 1);
      assert.ok((await Notification.findOne(alertKey(delayed))).deletedAt);
      assert.equal((await alerts()).body.unreadCount, recovered.body.unreadCount);
    }
  });

  it("authorizes group access before expiring payments in Settle Up", async () => {
    const group = await Group.create({
      name: "Expiration access check", createdBy: owner.id,
      members: [{ user: owner.id, role: "admin" }, { user: member.id, role: "member" }],
    });
    groupIds.push(group._id);
    const outsider = await User.create({
      name: "Nonmember", email: "expiry-nonmember@example.com", password: "fixture", isEmailVerified: true,
    });
    userIds.push(outsider._id);
    const outsiderToken = jwt.sign({ id: outsider.id }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const overdue = await Settlement.create({
      group: group.id, from: owner.id, to: member.id, amount: 10, status: "pending",
      createdAt: new Date(Date.now() - 8 * 86_400_000),
    });
    const overview = token => request(app).get(`/api/settlements/simplify/${group.id}`)
      .set("Authorization", `Bearer ${token}`);
    const expiryLogs = { group: group._id, type: "settlement_expired" };
    await overview(outsiderToken).expect(403);
    assert.equal((await Settlement.findById(overdue.id)).status, "pending");
    assert.equal(await ActivityLog.countDocuments(expiryLogs), 0);
    const authorized = await overview(memberToken).expect(200);
    assert.deepEqual(authorized.body.expiredAttempts.map(payment => payment._id), [overdue.id]);
    assert.equal((await Settlement.findById(overdue.id)).status, "expired");
    assert.equal(await ActivityLog.countDocuments(expiryLogs), 1);
  });

  it("keeps invitations out of expense splits until email verification and retries activation after a busy group", async () => {
    const token = "a3".repeat(32);
    const invitee = await User.create({
      name: "Pending invitee", email: "pending-journey@example.com", isEmailVerified: false,
      emailVerificationToken: token, emailVerificationExpires: new Date(Date.now() + 60_000),
    });
    userIds.push(invitee._id);
    const [open, busy, withdrawn] = await Group.create(["Open invitation", "Busy invitation", "Withdrawn invitation"].map(name => ({
      name, createdBy: owner.id,
      members: [{ user: owner.id, role: "admin" }, { user: member.id, role: "member" }],
    })));
    groupIds.push(open._id, busy._id, withdrawn._id);
    const invite = group => request(app).post(`/api/groups/${group.id}/members`)
      .set("Authorization", `Bearer ${ownerToken}`).send({ email: invitee.email }).expect(202);
    for (const group of [open, open, busy, withdrawn]) {
      const pending = await invite(group);
      assert.deepEqual(pending.body.pendingInvitations.map(item => item.user.email), [invitee.email]);
      assert.equal(pending.body.members.some(item => item.user._id === invitee.id), false);
    }
    const memberGroup = await request(app).get(`/api/groups/${open.id}`)
      .set("Authorization", `Bearer ${memberToken}`).expect(200);
    assert.equal(memberGroup.body.pendingInvitations, undefined);
    const split = group => request(app).post("/api/expenses").set("Authorization", `Bearer ${ownerToken}`)
      .send({ groupId: group.id, description: "Invitee expense", amount: 2, splitType: "equal", members: [owner.id, invitee.id] });
    await split(open).expect(400);
    assert.equal(await Expense.countDocuments({ group: open._id }), 0);

    await request(app).delete(`/api/groups/${withdrawn.id}/members/${invitee.id}?pending=1`)
      .set("Authorization", `Bearer ${ownerToken}`).expect(200);
    const reservation = await acquireMembershipMutation(busy.id);
    let verified;
    try {
      verified = await request(app).post("/api/auth/verify-email").send({
        token, name: "Verified invitee", upiId: "invited@oksbi", password: "Verified!123",
      }).expect(200);
      assert.ok(await Group.exists({ _id: open._id, "members.user": invitee._id }));
      assert.ok(await Group.exists({ _id: busy._id, "pendingInvitations.user": invitee._id }));
      assert.equal(await Group.exists({ _id: withdrawn._id, "members.user": invitee._id }), null);
    } finally {
      await releaseMembershipMutation(busy._id, reservation.token);
    }
    const cookie = verified.headers["set-cookie"][0].split(";")[0];
    const inbox = await request(app).get("/api/groups").set("Cookie", cookie).expect(200);
    assert.deepEqual(inbox.body.map(group => group._id).sort(), [open.id, busy.id].sort());
    await split(open).expect(201);
    assert.equal(await Group.exists({ _id: open._id, "pendingInvitations.user": invitee._id }), null);
    await request(app).delete(`/api/groups/${open.id}/members/${invitee.id}?pending=1`)
      .set("Authorization", `Bearer ${ownerToken}`).expect(409);
    assert.ok(await Group.exists({ _id: open._id, "members.user": invitee._id }));
  });

  it("creates a group, records and settles an expense with durable alerts, and sends group chat", async (t) => {
    // 1. The owner creates a group.
    const createdGroup = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "Weekend trip", description: "Core journey regression" });

    assert.equal(createdGroup.status, 201);
    assert.equal(createdGroup.body.name, "Weekend trip");
    assert.equal(createdGroup.body.members.length, 1);
    assert.equal(createdGroup.body.members[0].role, "admin");

    const groupId = createdGroup.body._id;
    groupIds.push(groupId);

    // 2. The owner adds a registered member and the member can open the group.
    const addedMember = await request(app)
      .post(`/api/groups/${groupId}/members`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ email: member.email });

    assert.equal(addedMember.status, 201);
    assert.equal(addedMember.body.members.length, 2);
    assert.ok(addedMember.body.members.some(item => item.user?._id === member._id.toString()));

    const memberGroup = await request(app)
      .get(`/api/groups/${groupId}`)
      .set("Authorization", `Bearer ${memberToken}`);

    assert.equal(memberGroup.status, 200);
    assert.equal(memberGroup.body._id, groupId);
    assert.equal(memberGroup.body.members.length, 2);

    const memberGroupList = await request(app)
      .get("/api/groups")
      .set("Authorization", `Bearer ${memberToken}`);
    assert.equal(memberGroupList.status, 200);
    assert.ok(memberGroupList.body.some(group => group._id === groupId));

    // 3. The member records a ₹1,000 expense split equally between both members.
    const createdExpense = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        groupId,
        description: "Train tickets",
        amount: 1000,
        paidBy: member._id.toString(),
        members: [owner._id.toString(), member._id.toString()],
        splitType: "equal",
        category: "travel",
      });

    assert.equal(createdExpense.status, 201);
    assert.equal(createdExpense.body.amount, 1000);
    assert.equal(createdExpense.body.splits.length, 2);
    assert.deepEqual(
      createdExpense.body.splits.map(split => split.amount).sort((a, b) => a - b),
      [500, 500],
    );

    const expenseHistory = await request(app)
      .get(`/api/expenses/group/${groupId}?months=3&page=1`)
      .set("Authorization", `Bearer ${ownerToken}`);

    assert.equal(expenseHistory.status, 200);
    assert.equal(expenseHistory.body.expenses.length, 1);
    assert.equal(expenseHistory.body.expenses[0]._id, createdExpense.body._id);

    // 4. The balance endpoint identifies the owner as owing ₹500 to the payer.
    const initialBalances = await request(app)
      .get(`/api/settlements/simplify/${groupId}`)
      .set("Authorization", `Bearer ${ownerToken}`);

    assert.equal(initialBalances.status, 200);
    assert.equal(initialBalances.body.transactions.length, 1);
    assert.equal(initialBalances.body.transactions[0].from._id, owner._id.toString());
    assert.equal(initialBalances.body.transactions[0].to._id, member._id.toString());
    assert.equal(initialBalances.body.transactions[0].amount, 500);

    // 5. The debtor marks the payment as sent; it remains pending until received.
    const paymentRequest = await request(app)
      .post("/api/settlements/settle")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        groupId,
        toUserId: member._id.toString(),
        amount: 500,
      });

    assert.equal(paymentRequest.status, 201);
    assert.equal(paymentRequest.body.status, "pending");

    const alertsForGroup = async token => {
      const response = await request(app).get("/api/notifications").set("Authorization", `Bearer ${token}`);
      assert.equal(response.status, 200);
      return response.body.notifications.filter(alert => alert.groupId === groupId);
    };
    assert.deepEqual((await alertsForGroup(memberToken)).map(alert => alert.type), ["payment"]);
    assert.deepEqual(await alertsForGroup(ownerToken), []);

    const pendingBalances = await request(app)
      .get(`/api/settlements/simplify/${groupId}`)
      .query({ breakdown: "1" })
      .set("Authorization", `Bearer ${ownerToken}`);

    assert.equal(pendingBalances.status, 200);
    assert.equal(pendingBalances.body.pendingRequests.length, 1);
    assert.equal(pendingBalances.body.transactions.length, 0);
    const statementUrl = `/api/groups/${groupId}/statement`;
    const statementAs = token => request(app).get(statementUrl).set("Authorization", `Bearer ${token}`);
    const pendingStatement = await statementAs(ownerToken);
    assert.equal(pendingStatement.status, 200);
    assert.deepEqual(pendingStatement.body.payments, []);
    assert.deepEqual(pendingStatement.body.pendingPayments.map(row => [row.amount, row.fromId, row.toId]), [
      [500, owner.id, member.id],
    ]);
    assert.equal(pendingStatement.body.balances.find(row => row.id === owner.id).paise, -50000);
    assert.deepEqual(pendingStatement.body.balances.map(row => row.availablePaise), [0, 0]);
    assert.deepEqual((await statementAs(memberToken)).body, pendingStatement.body);
    assert.equal(pendingBalances.body.balanceBreakdown.confirmedPaise, -50000);
    assert.equal(pendingBalances.body.balanceBreakdown.pendingAdjustmentPaise, 50000);
    assert.deepEqual(pendingBalances.body.balanceBreakdown.entries.map(row => [row.title, row.changePaise]), [
      ["Train tickets", -50000],
    ]);

    // 6. Only the receiver confirms; confirmed payment clears the debt.
    const dedupeKey = `settlement:${paymentRequest.body._id}:confirmed`;
    const updateNotification = Notification.updateOne;
    let interrupt = true;
    t.mock.method(Notification, "updateOne", function (filter, ...args) {
      if (filter.dedupeKey === dedupeKey && interrupt) {
        interrupt = false;
        throw new Error("Simulated interruption while saving the confirmation alert");
      }
      return updateNotification.call(this, filter, ...args);
    });
    const confirmedPayment = await request(app)
      .post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        groupId,
        settlementId: paymentRequest.body._id,
      });

    assert.equal(confirmedPayment.status, 200);
    assert.equal(confirmedPayment.body.status, "confirmed");
    assert.equal(await Notification.countDocuments({ dedupeKey }), 0);
    assert.deepEqual(await alertsForGroup(memberToken), []);
    const recovered = await Promise.all([alertsForGroup(ownerToken), alertsForGroup(ownerToken)]);
    for (const alerts of recovered) assert.deepEqual(alerts.map(alert => alert.type), ["confirmed"]);
    assert.equal(recovered[0][0].id, recovered[1][0].id);

    const replay = await request(app).post("/api/settlements/confirm")
      .set("Authorization", `Bearer ${memberToken}`).send({ groupId, settlementId: paymentRequest.body._id });
    assert.equal(replay.status, 200);
    assert.equal(await Notification.countDocuments({ dedupeKey }), 1);

    const finalBalances = await request(app)
      .get(`/api/settlements/simplify/${groupId}`)
      .set("Authorization", `Bearer ${ownerToken}`);

    assert.equal(finalBalances.status, 200);
    assert.equal(finalBalances.body.transactions.length, 0);
    assert.equal(finalBalances.body.pendingRequests.length, 0);
    assert.equal(finalBalances.body.confirmedSettlements.length, 1);
    const [ownerStatement, memberStatement] = await Promise.all([statementAs(ownerToken), statementAs(memberToken)]);
    assert.equal(ownerStatement.status, 200);
    assert.deepEqual(memberStatement.body, ownerStatement.body);
    assert.match(ownerStatement.headers["cache-control"], /no-store/);
    assert.deepEqual(ownerStatement.body.expenses.map(row => [row.description, row.amount]), [["Train tickets", 1000]]);
    assert.deepEqual(ownerStatement.body.payments.map(row => row.amount), [500]);
    assert.deepEqual(ownerStatement.body.pendingPayments, []);
    assert.deepEqual(ownerStatement.body.balances.map(row => row.paise), [0, 0]);
    assert.equal((await request(app).get(statementUrl)).status, 401);
    const outsider = await User.create({
      name: "Statement outsider", email: "statement-outsider@example.com",
      password: "test-password-hash", isEmailVerified: true,
    });
    userIds.push(outsider._id);
    const outsiderToken = jwt.sign({ id: outsider.id }, process.env.JWT_SECRET, { expiresIn: "1h" });
    assert.equal((await statementAs(outsiderToken)).status, 403);
    for (const [token, sign] of [[ownerToken, -1], [memberToken, 1]]) {
      const response = await request(app).get(`/api/settlements/simplify/${groupId}`)
        .query({ breakdown: "1" }).set("Authorization", `Bearer ${token}`);
      assert.equal(response.status, 200);
      const { entries, confirmedPaise, pendingAdjustmentPaise } = response.body.balanceBreakdown;
      assert.equal(confirmedPaise, 0);
      assert.equal(pendingAdjustmentPaise, 0);
      assert.equal(entries.find(row => row.kind === "expense").changePaise, sign * 50000);
      assert.equal(entries.find(row => row.kind.startsWith("payment_")).changePaise, -sign * 50000);
    }

    // 7. A group member can send and retrieve a message after the financial flow.
    const sentMessage = await request(app)
      .post("/api/messages")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ groupId, content: "Train tickets are settled." });

    assert.equal(sentMessage.status, 201);
    assert.equal(sentMessage.body.content, "Train tickets are settled.");
    assert.equal(sentMessage.body.sender._id, owner._id.toString());

    const receivedMessages = await request(app)
      .get(`/api/messages/group/${groupId}`)
      .set("Authorization", `Bearer ${memberToken}`);

    assert.equal(receivedMessages.status, 200);
    assert.equal(receivedMessages.body.length, 1);
    assert.equal(receivedMessages.body[0].content, "Train tickets are settled.");
    assert.equal(receivedMessages.body[0].sender._id, owner._id.toString());
  });
});
