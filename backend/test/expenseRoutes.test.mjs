import { describe, it, before, after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
dotenv.config();

import expensesRouter from "../src/routes/expenses.js";
import User from "../src/models/User.js";
import Group from "../src/models/Group.js";
import Expense from "../src/models/Expense.js";
import Settlement from "../src/models/Settlement.js";
import SettlementSchedule from "../src/models/SettlementSchedule.js";
import ActivityLog from "../src/models/ActivityLog.js";
import { connectTestDatabase, disconnectTestDatabase } from "./testDbHelper.mjs";

const app = express();
app.use(express.json());
app.use("/api/expenses", expensesRouter);

describe("Expense creation and deletion lifecycle", () => {
  let payer;
  let member;
  let outsider;
  let rateLimitedPayer;
  let independentPayer;
  let idempotencyPayer;
  let payerToken;
  let memberToken;
  let outsiderToken;
  let rateLimitedPayerToken;
  let independentPayerToken;
  let idempotencyPayerToken;
  const groupIds = [];

  const makeGroup = async (overrides = {}) => {
    const group = await Group.create({
      name: `Expense lifecycle ${Date.now()} ${groupIds.length}`,
      createdBy: payer._id,
      members: [
        { user: payer._id, role: "admin" },
        { user: member._id, role: "member" },
      ],
      ...overrides,
    });
    groupIds.push(group._id);
    return group;
  };

  const makeExpense = async (group, overrides = {}) => Expense.create({
    description: "Test expense",
    amount: 100,
    paidBy: payer._id,
    group: group._id,
    splits: [
      { user: payer._id, amount: 50 },
      { user: member._id, amount: 50 },
    ],
    ...overrides,
  });

  before(async () => {
    await connectTestDatabase();

    const jwtSecret = process.env.JWT_SECRET || "expense-routes-test-secret";
    if (!process.env.JWT_SECRET) process.env.JWT_SECRET = jwtSecret;

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    payer = await User.create({
      name: "Expense Payer",
      email: `expense-payer-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });
    member = await User.create({
      name: "Expense Member",
      email: `expense-member-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });
    outsider = await User.create({
      name: "Expense Outsider",
      email: `expense-outsider-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });
    rateLimitedPayer = await User.create({
      name: "Rate Limited Expense Payer",
      email: `expense-rate-limited-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });
    independentPayer = await User.create({
      name: "Independent Expense Payer",
      email: `expense-independent-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });
    idempotencyPayer = await User.create({
      name: "Idempotency Test Payer",
      email: `expense-idempotency-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });

    payerToken = jwt.sign({ id: payer._id.toString() }, jwtSecret, { expiresIn: "1h" });
    memberToken = jwt.sign({ id: member._id.toString() }, jwtSecret, { expiresIn: "1h" });
    outsiderToken = jwt.sign({ id: outsider._id.toString() }, jwtSecret, { expiresIn: "1h" });
    rateLimitedPayerToken = jwt.sign({ id: rateLimitedPayer._id.toString() }, jwtSecret, { expiresIn: "1h" });
    independentPayerToken = jwt.sign({ id: independentPayer._id.toString() }, jwtSecret, { expiresIn: "1h" });
    idempotencyPayerToken = jwt.sign({ id: idempotencyPayer._id.toString() }, jwtSecret, { expiresIn: "1h" });
  });

  after(async () => {
    if (groupIds.length) {
      const groupFilter = { group: { $in: groupIds } };
      await Promise.all([
        Expense.deleteMany(groupFilter),
        Settlement.deleteMany(groupFilter),
        SettlementSchedule.deleteMany(groupFilter),
        ActivityLog.deleteMany(groupFilter),
        Group.deleteMany({ _id: { $in: groupIds } }),
      ]);
    }
    const userIds = [payer?._id, member?._id, outsider?._id, rateLimitedPayer?._id, independentPayer?._id, idempotencyPayer?._id].filter(Boolean);
    if (userIds.length) await User.deleteMany({ _id: { $in: userIds } });
    await disconnectTestDatabase();
  });

  it("returns recent expenses across months with stable record pagination", async () => {
    const group = await makeGroup();
    const oldest = await makeExpense(group, { description: "January expense" });
    const middle = await makeExpense(group, { description: "February expense" });
    const newest = await makeExpense(group, { description: "March expense" });

    await Promise.all([
      Expense.collection.updateOne(
        { _id: oldest._id },
        { $set: { createdAt: new Date("2026-01-10T10:00:00.000Z") } },
      ),
      Expense.collection.updateOne(
        { _id: middle._id },
        { $set: { createdAt: new Date("2026-02-10T10:00:00.000Z") } },
      ),
      Expense.collection.updateOne(
        { _id: newest._id },
        { $set: { createdAt: new Date("2026-03-10T10:00:00.000Z") } },
      ),
    ]);

    const firstPage = await request(app)
      .get(`/api/expenses/group/${group._id}?limit=2&skip=0`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(firstPage.status, 200);
    assert.deepEqual(
      firstPage.body.expenses.map(expense => expense.description),
      ["March expense", "February expense"],
    );
    assert.equal(firstPage.body.total, 3);
    assert.equal(firstPage.body.hasMore, true);
    assert.equal(firstPage.body.expenses[0].paidBy.name, payer.name);

    const secondPage = await request(app)
      .get(`/api/expenses/group/${group._id}?limit=2&skip=2`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(secondPage.status, 200);
    assert.deepEqual(
      secondPage.body.expenses.map(expense => expense.description),
      ["January expense"],
    );
    assert.equal(secondPage.body.total, 3);
    assert.equal(secondPage.body.hasMore, false);
  });

  it("validates recent expense pagination and keeps group access checks", async () => {
    const group = await makeGroup();

    const invalidLimit = await request(app)
      .get(`/api/expenses/group/${group._id}?limit=101`)
      .set("Authorization", `Bearer ${payerToken}`);
    assert.equal(invalidLimit.status, 400);

    const invalidSkip = await request(app)
      .get(`/api/expenses/group/${group._id}?limit=6&skip=-1`)
      .set("Authorization", `Bearer ${payerToken}`);
    assert.equal(invalidSkip.status, 400);

    const outsiderResponse = await request(app)
      .get(`/api/expenses/group/${group._id}?limit=6`)
      .set("Authorization", `Bearer ${outsiderToken}`);
    assert.equal(outsiderResponse.status, 403);
  });

  it("rejects missing or blank expense descriptions with a validation response", async () => {
    const group = await makeGroup();
    await Group.updateOne({ _id: group._id }, { $set: {
      membershipMutation: true, membershipMutationExpiresAt: new Date(Date.now() + 60_000),
    } });
    for (const description of [undefined, "", "   "]) {
      const response = await request(app)
        .post("/api/expenses")
        .set("Authorization", `Bearer ${payerToken}`)
        .send({ groupId: group._id.toString(), amount: 100, description });
      assert.equal(response.status, 400);
      assert.equal(response.body.message, "Expense description is required");
    }
    assert.equal(await Expense.countDocuments({ group: group._id }), 0);
  });

  it("rejects malformed amounts, unsupported categories and unknown split types", async () => {
    const group = await makeGroup();
    const cases = [
      { amount: 0 },
      { amount: -10 },
      { amount: "abc" },
      { amount: 10.123 },
      { amount: 20, category: "crypto" },
      { amount: 20, splitType: "random" },
    ];

    for (const data of cases) {
      const response = await request(app)
        .post("/api/expenses")
        .set("Authorization", `Bearer ${payerToken}`)
        .send({ groupId: group._id.toString(), description: "Validation test", ...data });
      assert.equal(response.status, 400, JSON.stringify(data));
    }
    assert.equal(await Expense.countDocuments({ group: group._id }), 0);
  });

  it("creates a valid equal split using exact paise totals", async () => {
    const group = await makeGroup();
    const response = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${payerToken}`)
      .send({
        groupId: group._id.toString(),
        description: "  Shared lunch  ",
        amount: 100.01,
        category: "food",
        splitType: "equal",
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.description, "Shared lunch");
    assert.equal(response.body.amount, 100.01);
    assert.equal(response.body.splits.length, 2);
    assert.equal(response.body.splits.reduce((sum, split) => sum + Math.round(split.amount * 100), 0), 10001);
    assert.equal(await Expense.countDocuments({ group: group._id }), 1);
    const storedGroup = await Group.findById(group._id);
    assert.equal(storedGroup.activeMutations, 0);
  });

  it("distributes leftover paise evenly and still replays expenses saved with legacy rounding", async () => {
    const members = [independentPayer, member, idempotencyPayer];
    const group = await makeGroup({ members: members.map((user, index) => ({
      user: user._id, role: index ? "member" : "admin",
    })) });
    const payload = {
      groupId: group.id, description: "Split with two extra paise", amount: 100.01,
      splitType: "equal", members: members.map(user => user.id),
    };
    const submit = key => request(app).post("/api/expenses")
      .set("Authorization", `Bearer ${independentPayerToken}`).set("Idempotency-Key", key).send(payload);
    const created = await submit("expense-even-paise").expect(201);
    assert.deepEqual(created.body.splits.map(split => Math.round(split.amount * 100)), [3334, 3334, 3333]);

    const legacySplits = members.map((user, index) => ({ user: user.id, amountPaise: index ? 3333 : 3335 }));
    const legacyHash = createHash("sha256").update(JSON.stringify({
      groupId: group.id, createdBy: independentPayer.id, description: payload.description,
      amountPaise: 10001, paidBy: independentPayer.id, splitType: "equal", category: "other",
      splits: legacySplits.slice().sort((a, b) => a.user.localeCompare(b.user)),
    })).digest("hex");
    const legacy = await makeExpense(group, {
      description: payload.description, amount: payload.amount, createdBy: independentPayer.id, paidBy: independentPayer.id,
      idempotencyKey: "expense-legacy-paise", idempotencyHash: legacyHash,
      splits: legacySplits.map(({ user, amountPaise }) => ({ user, amount: amountPaise / 100 })),
    });
    const replay = await submit("expense-legacy-paise").expect(200);
    assert.equal(replay.body._id, legacy.id);
    assert.deepEqual(replay.body.splits.map(split => Math.round(split.amount * 100)), [3335, 3333, 3333]);
    assert.equal(await Expense.countDocuments({ group: group.id }), 2);
  });

  it("releases the group after either successful expense replay and rejects changed payloads", async (t) => {
    const group = await makeGroup();
    await Group.updateOne(
      { _id: group._id },
      { $push: { members: { user: idempotencyPayer._id, role: "member" } } },
    );
    const idempotencyKey = "expense-create-retry-001";
    const payload = {
      groupId: group._id.toString(),
      description: "Retry-safe shared lunch",
      amount: 240,
      category: "food",
      splitType: "equal",
    };

    const first = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${idempotencyPayerToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(payload);
    assert.equal(first.status, 201);

    const updateGroup = Group.updateOne;
    let delayUnlock = false;
    t.mock.method(Group, "updateOne", async function (filter, update, ...options) {
      if (delayUnlock && String(filter._id) === group.id && update.$set?.financialMutationId === null) {
        await delay(100);
      }
      return updateGroup.call(this, filter, update, ...options);
    });
    const retry = () => request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${idempotencyPayerToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(payload);
    delayUnlock = true;
    const replay = await retry();
    delayUnlock = false;
    assert.equal(replay.status, 200);
    assert.equal(replay.body._id, first.body._id);

    const edited = await request(app)
      .put(`/api/expenses/${first.body._id}`)
      .set("Authorization", `Bearer ${idempotencyPayerToken}`)
      .send({ ...payload, description: "Corrected lunch description" });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));

    // Miss the first lookup once so the real unique index triggers the recovery path.
    const findExpense = Expense.findOne;
    let missedLookup = false;
    t.mock.method(Expense, "findOne", function (filter, ...args) {
      if (!missedLookup && filter.idempotencyKey === idempotencyKey) {
        missedLookup = true;
        return findExpense.call(this, { _id: null }, ...args);
      }
      return findExpense.call(this, filter, ...args);
    });
    delayUnlock = true;
    const racedReplay = await retry();
    delayUnlock = false;
    assert.equal(racedReplay.status, 200, JSON.stringify(racedReplay.body));
    assert.equal(racedReplay.body._id, first.body._id);
    assert.equal(await Expense.countDocuments({ group: group._id }), 1);

    // A new key represents a new intentional expense, even with identical details.
    const intentionalDuplicate = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${idempotencyPayerToken}`)
      .set("Idempotency-Key", "expense-create-new-002")
      .send(payload);
    assert.equal(intentionalDuplicate.status, 201);
    assert.notEqual(intentionalDuplicate.body._id, first.body._id);
    assert.equal(await Expense.countDocuments({ group: group._id }), 2);

    // Keys are scoped to the authenticated creator, not shared globally.
    const memberCreated = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${memberToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({
        ...payload,
        description: "Member's separate expense",
      });
    assert.equal(memberCreated.status, 201);
    assert.equal(await Expense.countDocuments({ group: group._id }), 3);
    assert.equal((await Group.findById(group._id)).activeMutations, 0);

    const changedPayload = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${idempotencyPayerToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({ ...payload, amount: 260 });
    assert.equal(changedPayload.status, 409);
    assert.equal(changedPayload.body.code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(await Expense.countDocuments({ group: group._id }), 3);
  });

  it("rejects malformed expense idempotency keys", async () => {
    const group = await makeGroup();
    const response = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${payerToken}`)
      .set("Idempotency-Key", "bad key")
      .send({
        groupId: group._id.toString(),
        description: "Invalid key",
        amount: 25,
      });

    assert.equal(response.status, 400);
    assert.equal(await Expense.countDocuments({ group: group._id }), 0);
  });

  it("rejects exact splits with missing, duplicate or mismatched members", async () => {
    const group = await makeGroup();
    const badPayloads = [
      [{ user: payer._id.toString(), amount: 100 }],
      [
        { user: payer._id.toString(), amount: 50 },
        { user: payer._id.toString(), amount: 50 },
      ],
      [
        { user: payer._id.toString(), amount: 50 },
        { user: member._id.toString(), amount: 49.99 },
      ],
      [
        { user: payer._id.toString(), amount: 100.001 },
        { user: member._id.toString(), amount: 0 },
      ],
    ];

    for (const splits of badPayloads) {
      const response = await request(app)
        .post("/api/expenses")
        .set("Authorization", `Bearer ${payerToken}`)
        .send({
          groupId: group._id.toString(),
          description: "Bad exact split",
          amount: 100,
          splitType: "exact",
          splits,
        });
      assert.equal(response.status, 400);
    }
    assert.equal(await Expense.countDocuments({ group: group._id }), 0);
    assert.equal((await Group.findById(group._id)).activeMutations, 0);
  });

  it("rejects percentage splits that do not total 100 or omit a selected member", async () => {
    const group = await makeGroup();
    const badCases = [
      [
        { user: payer._id.toString(), percentage: 50 },
        { user: member._id.toString(), percentage: 49 },
      ],
      [
        { user: payer._id.toString(), percentage: 100 },
      ],
    ];

    for (const splits of badCases) {
      const response = await request(app)
        .post("/api/expenses")
        .set("Authorization", `Bearer ${payerToken}`)
        .send({
          groupId: group._id.toString(),
          description: "Bad percentage split",
          amount: 100,
          splitType: "percentage",
          splits,
        });
      assert.equal(response.status, 400);
    }
    assert.equal(await Expense.countDocuments({ group: group._id }), 0);
  });

  it("rejects percentage inputs that cannot allocate exactly the recorded total", async () => {
    const group = await makeGroup();
    const send = percentage => request(app).post("/api/expenses")
      .set("Authorization", `Bearer ${memberToken}`).send({
        groupId: group.id, description: "Large shared expense", amount: 10000000,
        splitType: "percentage", splits: [payer, member].map(user => ({ user: user.id, percentage })),
      });
    for (const percentage of [50.0000004, 49.9999996]) {
      const response = await send(percentage).expect(400);
      assert.match(response.body.message, /allocate the full expense/);
    }
    assert.equal(await Expense.countDocuments({ group: group.id }), 0);
  });

  it("does not create an expense while membership is being updated", async () => {
    const group = await makeGroup();
    await Group.updateOne(
      { _id: group._id },
      {
        $set: {
          membershipMutation: true,
          membershipMutationExpiresAt: new Date(Date.now() + 60_000),
        },
      },
    );

    const response = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${payerToken}`)
      .send({
        groupId: group._id.toString(),
        description: "Do not race membership",
        amount: 25,
      });

    assert.equal(response.status, 409);
    assert.equal(await Expense.countDocuments({ group: group._id }), 0);
  });

  it("recovers an abandoned membership lock before creating an expense", async () => {
    const group = await makeGroup();
    await Group.updateOne(
      { _id: group._id },
      {
        $set: {
          membershipMutation: true,
          membershipMutationExpiresAt: new Date(Date.now() - 1000),
        },
      },
    );

    const response = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${payerToken}`)
      .send({
        groupId: group._id.toString(),
        description: "Allowed after expired lock",
        amount: 25,
      });

    assert.equal(response.status, 201);
    let updatedGroup;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
      updatedGroup = await Group.findById(group._id);
      if (!updatedGroup.membershipMutation && updatedGroup.activeMutations === 0) break;
    }
    assert.equal(updatedGroup.membershipMutation, false);
    assert.equal(updatedGroup.activeMutations, 0);
  });

  it("does not let an outsider or a deleting group add an expense", async () => {
    const group = await makeGroup();
    const outsiderResponse = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ groupId: group._id.toString(), description: "Not allowed", amount: 10 });
    assert.equal(outsiderResponse.status, 403);

    await Group.updateOne({ _id: group._id }, { $set: { isDeleting: true } });
    const lockedResponse = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${payerToken}`)
      .send({ groupId: group._id.toString(), description: "Group is deleting", amount: 10 });
    assert.equal(lockedResponse.status, 409);
    assert.equal(await Expense.countDocuments({ group: group._id }), 0);
  });

  it("allows the payer to edit a recent expense and recalculates its exact splits", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    const response = await request(app)
      .put(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`)
      .send({
        description: "Updated dinner",
        amount: 120,
        category: "groceries",
        splitType: "exact",
        members: [payer._id.toString(), member._id.toString()],
        splits: [
          { user: payer._id.toString(), amount: 70 },
          { user: member._id.toString(), amount: 50 },
        ],
      });

    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body._id, expense._id.toString());
    assert.equal(response.body.description, "Updated dinner");
    assert.equal(response.body.amount, 120);
    assert.equal(response.body.category, "groceries");
    assert.equal(response.body.splitType, "exact");
    assert.equal(
      response.body.splits.reduce((sum, split) => sum + Math.round(split.amount * 100), 0),
      12000,
    );
    const stored = await Expense.findById(expense._id).lean();
    assert.equal(stored.description, "Updated dinner");
    assert.deepEqual(
      stored.splits.map((split) => split.amount).sort((a, b) => a - b),
      [50, 70],
    );
  });

  it("only allows the original payer to edit an expense", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    const response = await request(app)
      .put(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ description: "Unauthorized edit", amount: 100, members: [payer._id.toString(), member._id.toString()] });

    assert.equal(response.status, 403);
    assert.equal((await Expense.findById(expense._id)).description, "Test expense");
  });

  it("rejects edits after the two-hour correction window", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    await Expense.collection.updateOne(
      { _id: expense._id },
      { $set: { createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } },
    );
    const response = await request(app)
      .put(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`)
      .send({ description: "Too late", amount: 100, members: [payer._id.toString(), member._id.toString()] });

    assert.equal(response.status, 403);
    assert.equal((await Expense.findById(expense._id)).description, "Test expense");
  });

  it("protects expenses referenced by pending or confirmed settlements and active schedules from edits", async () => {
    const settlementGroup = await makeGroup();
    const settlementExpense = await makeExpense(settlementGroup);
    await Settlement.create({
      group: settlementGroup._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      status: "confirmed",
      sourceExpenseIds: [settlementExpense._id],
    });
    const settlementEdit = await request(app)
      .put(`/api/expenses/${settlementExpense._id}`)
      .set("Authorization", `Bearer ${payerToken}`)
      .send({ description: "Should be immutable", amount: 100, members: [payer._id.toString(), member._id.toString()] });
    assert.equal(settlementEdit.status, 409);
    assert.equal((await Expense.findById(settlementExpense._id)).description, "Test expense");

    const scheduleGroup = await makeGroup();
    const scheduledExpense = await makeExpense(scheduleGroup);
    await SettlementSchedule.create({
      group: scheduleGroup._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      dueDate: new Date("2026-12-01T12:00:00.000Z"),
      status: "accepted",
      active: true,
      sourceExpenseIds: [scheduledExpense._id],
    });
    const scheduleEdit = await request(app)
      .put(`/api/expenses/${scheduledExpense._id}`)
      .set("Authorization", `Bearer ${payerToken}`)
      .send({ description: "Should also be immutable", amount: 100, members: [payer._id.toString(), member._id.toString()] });
    assert.equal(scheduleEdit.status, 409);
    assert.equal((await Expense.findById(scheduledExpense._id)).description, "Test expense");
  });

  it("validates edit split totals and supports percentage allocations", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    const invalid = await request(app)
      .put(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`)
      .send({
        description: "Invalid edit",
        amount: 100,
        splitType: "exact",
        members: [payer._id.toString(), member._id.toString()],
        splits: [
          { user: payer._id.toString(), amount: 60 },
          { user: member._id.toString(), amount: 30 },
        ],
      });
    assert.equal(invalid.status, 400);
    assert.equal((await Expense.findById(expense._id)).description, "Test expense");

    const valid = await request(app)
      .put(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`)
      .send({
        description: "Percentage edit",
        amount: 101,
        category: "food",
        splitType: "percentage",
        members: [payer._id.toString(), member._id.toString()],
        splits: [
          { user: payer._id.toString(), percentage: 60 },
          { user: member._id.toString(), percentage: 40 },
        ],
      });
    assert.equal(valid.status, 200, JSON.stringify(valid.body));
    assert.deepEqual(
      valid.body.splits.map((split) => split.percentage).sort((a, b) => a - b),
      [40, 60],
    );
    assert.equal(
      valid.body.splits.reduce((sum, split) => sum + Math.round(split.amount * 100), 0),
      10100,
    );
  });

  it("allows the payer to delete a recent expense and rejects repeat deletion", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);

    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(response.status, 200);
    assert.equal(await Expense.exists({ _id: expense._id }), null);

    const repeat = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);
    assert.equal(repeat.status, 404);
  });

  it("only allows the payer to delete an expense", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${memberToken}`);

    assert.equal(response.status, 403);
    assert.ok(await Expense.exists({ _id: expense._id }));
  });

  it("preserves expenses that already have pending or confirmed settlement history", async () => {
    for (const status of ["pending", "confirmed"]) {
      const group = await makeGroup();
      const expense = await makeExpense(group);
      await Settlement.create({
        group: group._id,
        from: member._id,
        to: payer._id,
        amount: 10,
        status,
      });

      const response = await request(app)
        .delete(`/api/expenses/${expense._id}`)
        .set("Authorization", `Bearer ${payerToken}`);

      assert.equal(response.status, 409);
      assert.ok(await Expense.exists({ _id: expense._id }));
    }
  });

  it("allows deletion of a later expense when earlier settlement history predates it", async () => {
    const group = await makeGroup();
    await Settlement.create({
      group: group._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      status: "confirmed",
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    const expense = await makeExpense(group);

    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(response.status, 200);
    assert.equal(await Expense.exists({ _id: expense._id }), null);
  });

  it("allows deletion of a later expense when an active schedule predates it", async () => {
    const group = await makeGroup();
    await SettlementSchedule.create({
      group: group._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      dueDate: new Date("2026-12-01T12:00:00.000Z"),
      status: "accepted",
      active: true,
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    const expense = await makeExpense(group);

    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(response.status, 200);
    assert.equal(await Expense.exists({ _id: expense._id }), null);
  });

  it("preserves expenses while an active settlement schedule exists", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    await SettlementSchedule.create({
      group: group._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      dueDate: new Date("2026-12-01T12:00:00.000Z"),
      status: "accepted",
      active: true,
    });

    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(response.status, 409);
    assert.ok(await Expense.exists({ _id: expense._id }));
  });

  it("protects an expense explicitly referenced by a settlement even if the settlement predates it", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    const settlement = await Settlement.create({
      group: group._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      status: "confirmed",
      sourceExpenseIds: [expense._id],
    });
    await Settlement.collection.updateOne(
      { _id: settlement._id },
      { $set: { createdAt: new Date(expense.createdAt.getTime() - 60_000) } },
    );

    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(response.status, 409);
    assert.ok(await Expense.exists({ _id: expense._id }));
  });

  it("allows deletion when a newer settlement explicitly does not reference the expense", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    const settlement = await Settlement.create({
      group: group._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      status: "confirmed",
      sourceExpenseIds: [],
    });
    await Settlement.collection.updateOne(
      { _id: settlement._id },
      { $set: { createdAt: new Date(expense.createdAt.getTime() + 60_000) } },
    );

    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(await Expense.exists({ _id: expense._id }), null);
  });

  it("uses explicit schedule expense links instead of schedule creation time", async () => {
    const linkedGroup = await makeGroup();
    const linkedExpense = await makeExpense(linkedGroup);
    const linkedSchedule = await SettlementSchedule.create({
      group: linkedGroup._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      dueDate: new Date("2026-12-01T12:00:00.000Z"),
      status: "accepted",
      active: true,
      sourceExpenseIds: [linkedExpense._id],
    });
    await SettlementSchedule.collection.updateOne(
      { _id: linkedSchedule._id },
      { $set: { createdAt: new Date(linkedExpense.createdAt.getTime() - 60_000) } },
    );

    const blocked = await request(app)
      .delete(`/api/expenses/${linkedExpense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);
    assert.equal(blocked.status, 409);
    assert.ok(await Expense.exists({ _id: linkedExpense._id }));

    const unrelatedGroup = await makeGroup();
    const unrelatedExpense = await makeExpense(unrelatedGroup);
    const unrelatedSchedule = await SettlementSchedule.create({
      group: unrelatedGroup._id,
      from: member._id,
      to: payer._id,
      amount: 10,
      dueDate: new Date("2026-12-01T12:00:00.000Z"),
      status: "accepted",
      active: true,
      sourceExpenseIds: [],
    });
    await SettlementSchedule.collection.updateOne(
      { _id: unrelatedSchedule._id },
      { $set: { createdAt: new Date(unrelatedExpense.createdAt.getTime() + 60_000) } },
    );

    const allowed = await request(app)
      .delete(`/api/expenses/${unrelatedExpense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(await Expense.exists({ _id: unrelatedExpense._id }), null);
  });

  it("rejects expense deletion after the two-hour correction window", async () => {
    const group = await makeGroup();
    const expense = await makeExpense(group);
    await Expense.collection.updateOne(
      { _id: expense._id },
      { $set: { createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } },
    );

    const response = await request(app)
      .delete(`/api/expenses/${expense._id}`)
      .set("Authorization", `Bearer ${payerToken}`);

    assert.equal(response.status, 403);
    assert.ok(await Expense.exists({ _id: expense._id }));
  });

  it("limits expense creation per user without blocking another group member", async () => {
    const group = await Group.create({
      name: `Rate limited expense group ${Date.now()}`,
      createdBy: rateLimitedPayer._id,
      members: [
        { user: rateLimitedPayer._id, role: "admin" },
        { user: independentPayer._id, role: "member" },
      ],
    });
    groupIds.push(group._id);
    const responses = [];

    for (let attempt = 0; attempt < 21; attempt += 1) {
      const response = await request(app)
        .post("/api/expenses")
        .set("Authorization", `Bearer ${rateLimitedPayerToken}`)
        .send({
          groupId: group._id.toString(),
          description: `Rate limited expense ${attempt}`,
          amount: 100,
          paidBy: rateLimitedPayer._id.toString(),
          members: [rateLimitedPayer._id.toString(), independentPayer._id.toString()],
          splitType: "equal",
        });
      responses.push(response);
    }

    assert.equal(responses.slice(0, 20).filter(response => response.status === 201).length, 20);
    assert.equal(responses[20].status, 429);
    assert.equal(
      responses[20].body.message,
      "Too many expenses created. Please try again in 15 minutes.",
    );
    assert.equal(await Expense.countDocuments({ group: group._id }), 20);

    const otherMemberResponse = await request(app)
      .post("/api/expenses")
      .set("Authorization", `Bearer ${independentPayerToken}`)
      .send({
        groupId: group._id.toString(),
        description: "Independent member expense",
        amount: 100,
        paidBy: independentPayer._id.toString(),
        members: [rateLimitedPayer._id.toString(), independentPayer._id.toString()],
        splitType: "equal",
      });
    assert.equal(otherMemberResponse.status, 201);
  });
});
