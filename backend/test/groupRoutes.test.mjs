import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
dotenv.config();

import groupsRouter, { acquireMembershipMutation, releaseMembershipMutation } from "../src/routes/groups.js";
import settlementsRouter from "../src/routes/settlements.js";
import messagesRouter from "../src/routes/messages.js";
import User from "../src/models/User.js";
import Group from "../src/models/Group.js";
import Expense from "../src/models/Expense.js";
import Settlement from "../src/models/Settlement.js";
import PreparedUpiTransfer, { removeLegacyPreparedTransferTtl } from "../src/models/PreparedUpiTransfer.js";
import SettlementSchedule from "../src/models/SettlementSchedule.js";
import ActivityLog from "../src/models/ActivityLog.js";
import Message from "../src/models/Message.js";
import Notification from "../src/models/Notification.js";
import { connectTestDatabase, disconnectTestDatabase } from "./testDbHelper.mjs";

const app = express();
app.use(express.json());
app.use("/api/groups", groupsRouter);
app.use("/api/settlements", settlementsRouter);
app.use("/api/messages", messagesRouter);

describe("Group lifecycle routes", () => {
  let creator;
  let member;
  let invitee;
  let rateLimitedCreator;
  let creatorToken;
  let rateLimitedCreatorToken;
  let memberToken;
  const groupIds = [];

  const makeGroup = async () => {
    const group = await Group.create({
      name: `Group lifecycle ${Date.now()} ${groupIds.length}`,
      createdBy: creator._id,
      members: [
        { user: creator._id, role: "admin" },
        { user: member._id, role: "member" },
      ],
    });
    groupIds.push(group._id);
    return group;
  };

  before(async () => {
    await connectTestDatabase();

    const jwtSecret = process.env.JWT_SECRET || "group-routes-test-secret";
    if (!process.env.JWT_SECRET) process.env.JWT_SECRET = jwtSecret;

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    creator = await User.create({
      name: "Group Creator",
      email: `group-creator-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });
    member = await User.create({
      name: "Group Member",
      email: `group-member-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });

    invitee = await User.create({
      name: "Invitee User",
      email: `invitee-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });
    rateLimitedCreator = await User.create({
      name: "Rate Limited Group Creator",
      email: `group-rate-limited-${suffix}@example.com`,
      password: "test-password-hash",
      isEmailVerified: true,
    });

    creatorToken = jwt.sign({ id: creator._id.toString() }, jwtSecret, { expiresIn: "1h" });
    rateLimitedCreatorToken = jwt.sign({ id: rateLimitedCreator._id.toString() }, jwtSecret, { expiresIn: "1h" });
    memberToken = jwt.sign({ id: member._id.toString() }, jwtSecret, { expiresIn: "1h" });
  });

  after(async () => {
    if (groupIds.length) {
      const groupFilter = { group: { $in: groupIds } };
      await Promise.all([
        Expense.deleteMany(groupFilter),
        Settlement.deleteMany(groupFilter),
        PreparedUpiTransfer.deleteMany(groupFilter),
        SettlementSchedule.deleteMany(groupFilter),
        ActivityLog.deleteMany(groupFilter),
        Message.deleteMany(groupFilter),
        Group.deleteMany({ _id: { $in: groupIds } }),
      ]);
    }
    const userIds = [creator?._id, member?._id, invitee?._id, rateLimitedCreator?._id].filter(Boolean);
    if (userIds.length) await User.deleteMany({ _id: { $in: userIds } });
    await disconnectTestDatabase();
  });

  it("rejects blank group names and overlong descriptions without creating a group", async () => {
    const blank = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ name: "   " });
    assert.equal(blank.status, 400);

    const tooLong = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ name: "Valid name", description: "x".repeat(281) });
    assert.equal(tooLong.status, 400);
  });

  it("trims valid group names and creates the creator as the initial admin", async () => {
    const response = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ name: "  Trip Crew  ", description: "  Shared travel costs  " });

    assert.equal(response.status, 201);
    assert.equal(response.body.name, "Trip Crew");
    assert.equal(response.body.description, "Shared travel costs");
    assert.equal(response.body.members.length, 1);
    assert.equal(response.body.members[0].user.toString(), creator._id.toString());
    assert.equal(response.body.members[0].role, "admin");
    groupIds.push(response.body._id);
  });

  it("replays group creation requests and rejects reuse with changed details", async () => {
    const key = `group-create-retry-${Date.now()}`;
    const payload = {
      name: "Retry-safe weekend trip",
      description: "Shared travel expenses",
    };

    const first = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .set("Idempotency-Key", key)
      .send(payload);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    groupIds.push(first.body._id);

    const replay = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .set("Idempotency-Key", key)
      .send(payload);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body._id, first.body._id);
    assert.equal(
      await Group.countDocuments({ createdBy: creator._id, idempotencyKey: key }),
      1,
    );

    const changedPayload = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .set("Idempotency-Key", key)
      .send({ ...payload, description: "Changed trip details" });
    assert.equal(changedPayload.status, 409);
    assert.equal(changedPayload.body.code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(
      await Group.countDocuments({ createdBy: creator._id, idempotencyKey: key }),
      1,
    );

    // A different key represents an intentional second group.
    const intentionalDuplicate = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .set("Idempotency-Key", `group-create-new-${Date.now()}`)
      .send(payload);
    assert.equal(intentionalDuplicate.status, 201, JSON.stringify(intentionalDuplicate.body));
    assert.notEqual(intentionalDuplicate.body._id, first.body._id);
    groupIds.push(intentionalDuplicate.body._id);
  });

  it("resolves concurrent group creation retries to one group", async () => {
    const key = `group-create-concurrent-${Date.now()}`;
    const payload = {
      name: "Concurrent retry group",
      description: "Only one group should be created",
    };

    const [first, second] = await Promise.all([
      request(app)
        .post("/api/groups")
        .set("Authorization", `Bearer ${creatorToken}`)
        .set("Idempotency-Key", key)
        .send(payload),
      request(app)
        .post("/api/groups")
        .set("Authorization", `Bearer ${creatorToken}`)
        .set("Idempotency-Key", key)
        .send(payload),
    ]);

    assert.deepEqual([first.status, second.status].sort(), [200, 201]);
    assert.equal(first.body._id, second.body._id);
    groupIds.push(first.body._id);
    assert.equal(await Group.countDocuments({ createdBy: creator._id, idempotencyKey: key }), 1);
  });

  it("rejects malformed group idempotency keys without creating a group", async () => {
    const key = "invalid group key";
    const response = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .set("Idempotency-Key", key)
      .send({ name: "Invalid request key" });

    assert.equal(response.status, 400);
    assert.equal(await Group.countDocuments({ createdBy: creator._id, name: "Invalid request key" }), 0);
  });

  it("validates invitation emails and returns a useful not-found response", async () => {
    const group = await makeGroup();

    const malformed = await request(app)
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: "not-an-email" });
    assert.equal(malformed.status, 400);

    const missing = await request(app)
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: "not-registered@example.com" });
    assert.equal(missing.status, 404);
    assert.equal((await Group.findById(group._id)).members.length, 2);
  });

  it("allows only an admin to add a registered member and normalizes email", async () => {
    const group = await makeGroup();

    const denied = await request(app)
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${memberToken}`)
      .send({ email: invitee.email });
    assert.equal(denied.status, 403);

    const added = await request(app)
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: `  ${invitee.email.toUpperCase()}  ` });

    assert.equal(added.status, 201);
    assert.equal(added.body.members.length, 3);
    assert.ok(added.body.members.some(item => item.user?._id === invitee._id.toString()));
    assert.equal((await Group.findById(group._id)).membershipMutation, false);
  });

  it("rejects an existing member and does not create duplicate memberships", async () => {
    const group = await makeGroup();

    const response = await request(app)
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: member.email });

    assert.equal(response.status, 409);
    assert.equal((await Group.findById(group._id)).members.length, 2);
  });

  it("adds a member once when two different admins invite them concurrently", async () => {
    const group = await makeGroup();
    await Group.updateOne({ _id: group._id, "members.user": member._id }, {
      $set: { "members.$.role": "admin" },
    });
    const sendInvite = token => request(app)
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${token}`)
      .send({ email: invitee.email });

    const responses = await Promise.all([sendInvite(creatorToken), sendInvite(memberToken)]);
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);

    // Also exercise the duplicate path after the winning request released its lease.
    const duplicate = await sendInvite(memberToken);
    assert.equal(duplicate.status, 409);
    assert.match(duplicate.body.message, /already a member/);
    const updated = await Group.findById(group._id);
    assert.equal(updated.members.filter(item => item.user.toString() === invitee._id.toString()).length, 1);
    assert.equal(updated.membershipMutation, false);
    assert.equal(updated.membershipMutationId, null);
    assert.equal(updated.membershipMutationExpiresAt, null);
  });

  it("membership lease owner tokens prevent an expired request from releasing a replacement lease", async () => {
    const group = await makeGroup();
    const first = await acquireMembershipMutation(group._id);
    assert.ok(first, "the first request should acquire the membership lease");

    const blocked = await acquireMembershipMutation(group._id);
    assert.equal(blocked, null, "a live membership lease must block another request");

    await Group.updateOne(
      { _id: group._id, membershipMutationId: first.token },
      {
        $set: {
          membershipMutationExpiresAt: new Date(Date.now() - 1_000),
        },
      },
    );

    const replacement = await acquireMembershipMutation(group._id);
    assert.ok(replacement, "a later request should recover an expired membership lease");
    assert.notEqual(replacement.token, first.token);

    await releaseMembershipMutation(group._id, first.token);
    let stored = await Group.findById(group._id).lean();
    assert.equal(stored.membershipMutation, true);
    assert.equal(stored.membershipMutationId, replacement.token);

    await releaseMembershipMutation(group._id, replacement.token);
    stored = await Group.findById(group._id).lean();
    assert.equal(stored.membershipMutation, false);
    assert.equal(stored.membershipMutationId, null);
    assert.equal(stored.membershipMutationExpiresAt, null);
  });

  it("does not acquire a membership lease while a financial mutation lease is active", async () => {
    const group = await makeGroup();
    const expiresAt = new Date(Date.now() + 60_000);
    await Group.updateOne(
      { _id: group._id },
      {
        $set: {
          financialMutationId: "active-financial-write",
          financialMutationExpiresAt: expiresAt,
          activeMutations: 1,
          mutationExpiresAt: expiresAt,
        },
      },
    );

    const reservation = await acquireMembershipMutation(group._id);
    assert.equal(reservation, null);
    const stored = await Group.findById(group._id).lean();
    assert.equal(stored.membershipMutation, false);
    assert.equal(stored.financialMutationId, "active-financial-write");
  });

  it("does not add members while a group is deleting or another expense is in flight", async () => {
    const deletingGroup = await makeGroup();
    await Group.updateOne({ _id: deletingGroup._id }, { $set: { isDeleting: true } });
    const deletingResponse = await request(app)
      .post(`/api/groups/${deletingGroup._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: invitee.email });
    assert.equal(deletingResponse.status, 409);

    const busyGroup = await makeGroup();
    await Group.updateOne(
      { _id: busyGroup._id },
      {
        $set: {
          activeMutations: 1,
          mutationExpiresAt: new Date(Date.now() + 60_000),
        },
      },
    );
    const busyResponse = await request(app)
      .post(`/api/groups/${busyGroup._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: invitee.email });
    assert.equal(busyResponse.status, 409);
  });

  it("allows an admin to remove a member with no balance or unresolved payment", async () => {
    const group = await makeGroup();
    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${member._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.members.length, 1);
    assert.equal(response.body.members.some(item => item.user?._id === member._id.toString()), false);
    assert.equal((await Group.findById(group._id)).membershipMutation, false);
  });

  it("allows a member to leave voluntarily when their balance and payment activity are clear", async () => {
    const group = await makeGroup();
    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${member._id}`)
      .set("Authorization", `Bearer ${memberToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.message, "You have left the group");
    assert.equal((await Group.findById(group._id)).members.length, 1);
  });

  it("transfers group ownership to a remaining admin when the creator leaves", async () => {
    const group = await makeGroup();
    await Group.updateOne(
      { _id: group._id, "members.user": member._id },
      { $set: { "members.$.role": "admin" } },
    );

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${creator._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 200, JSON.stringify(response.body));
    const updated = await Group.findById(group._id).lean();
    assert.equal(updated.owner.toString(), member.id);
    assert.equal(updated.createdBy.toString(), creator.id);
    assert.equal(updated.members.length, 1);
    assert.equal(updated.members[0].user.toString(), member._id.toString());
    assert.equal(updated.members[0].role, "admin");

    // The new owner can still perform the group-level deletion action.
    const deleted = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${memberToken}`);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  });

  it("transfers group ownership when an admin removes the creator", async () => {
    const group = await makeGroup();
    await Group.updateOne(
      { _id: group._id, "members.user": member._id },
      { $set: { "members.$.role": "admin" } },
    );

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${creator._id}`)
      .set("Authorization", `Bearer ${memberToken}`);

    assert.equal(response.status, 200, JSON.stringify(response.body));
    const updated = await Group.findById(group._id).lean();
    assert.equal(updated.owner.toString(), member.id);
    assert.equal(updated.createdBy.toString(), creator.id);
    assert.equal(updated.members.length, 1);
    assert.equal(updated.members[0].user.toString(), member._id.toString());
  });

  it("does not let a legacy creator leave when no admin can inherit ownership", async () => {
    const group = await Group.create({
      name: `Legacy creator without admin ${Date.now()}`,
      createdBy: creator._id,
      members: [{ user: creator._id, role: "member" }],
    });
    groupIds.push(group._id);

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${creator._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.match(response.body.message, /assign another admin/i);
    const retained = await Group.findById(group._id).lean();
    assert.equal(retained.createdBy.toString(), creator._id.toString());
    assert.equal(retained.members.length, 1);
  });

  it("lets the only admin transfer ownership to a verified member and then leave", async () => {
    const creation = await request(app).post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`).set("Idempotency-Key", "group-handoff-test")
      .send({ name: "Group handoff" }).expect(201);
    const groupId = creation.body._id;
    groupIds.push(groupId);
    await Group.updateOne({ _id: groupId }, { $push: { members: { user: member.id, role: "member" } } });
    const transfer = (token, memberId) => request(app).patch(`/api/groups/${groupId}/ownership`)
      .set("Authorization", `Bearer ${token}`).send({ memberId });

    await transfer(memberToken, creator.id).expect(403);
    await transfer(creatorToken, invitee.id).expect(400);
    await transfer(creatorToken, creator.id).expect(400);
    try {
      await User.updateOne({ _id: member.id }, { $set: { isEmailVerified: false } });
      await transfer(creatorToken, member.id).expect(409);
    } finally {
      await User.updateOne({ _id: member.id }, { $set: { isEmailVerified: true } });
    }
    const updated = await transfer(creatorToken, member.id).expect(200);
    assert.equal(updated.body.owner, member.id);
    assert.equal(updated.body.createdBy, creator.id);
    assert.deepEqual(updated.body.members.map(({ user, role }) => [user._id, role]), [[creator.id, "member"], [member.id, "admin"]]);
    assert.equal(await ActivityLog.countDocuments({ group: groupId, type: "ownership_transferred" }), 1);

    const replay = await request(app).post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`).set("Idempotency-Key", "group-handoff-test")
      .send({ name: "Group handoff" }).expect(200);
    assert.equal(replay.body._id, groupId);
    const deleteAs = token => request(app).delete(`/api/groups/${groupId}`).set("Authorization", `Bearer ${token}`);
    await deleteAs(creatorToken).expect(403);
    await request(app).delete(`/api/groups/${groupId}/members/${creator.id}`)
      .set("Authorization", `Bearer ${creatorToken}`).expect(200);
    await deleteAs(memberToken).expect(200);
  });

  it("does not allow a non-admin to remove another member", async () => {
    const group = await makeGroup();
    await request(app)
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: invitee.email })
      .expect(201);

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${invitee._id}`)
      .set("Authorization", `Bearer ${memberToken}`);

    assert.equal(response.status, 403);
    assert.equal((await Group.findById(group._id)).members.length, 3);
  });

  it("blocks member removal when unpaid balances remain", async () => {
    const group = await makeGroup();
    await Expense.create({
      description: "Member still owes",
      amount: 100,
      paidBy: creator._id,
      group: group._id,
      splits: [
        { user: creator._id, amount: 50 },
        { user: member._id, amount: 50 },
      ],
    });

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${member._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.equal((await Group.findById(group._id)).members.length, 2);
  });

  it("blocks member removal when a payment request is awaiting confirmation", async () => {
    const group = await makeGroup();
    await Settlement.create({
      group: group._id,
      from: member._id,
      to: creator._id,
      amount: 10,
      status: "pending",
    });

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${member._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.equal((await Group.findById(group._id)).members.length, 2);
  });

  it("blocks member removal while an active settlement schedule references them", async () => {
    const group = await makeGroup();
    await SettlementSchedule.create({
      group: group._id,
      from: member._id,
      to: creator._id,
      amount: 10,
      dueDate: new Date("2026-12-01T12:00:00.000Z"),
      status: "accepted",
      active: true,
    });

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${member._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.equal((await Group.findById(group._id)).members.length, 2);
  });

  it("does not let the sole admin leave the group", async () => {
    const group = await Group.create({
      name: `Single admin ${Date.now()}`,
      createdBy: creator._id,
      members: [{ user: creator._id, role: "admin" }],
    });
    groupIds.push(group._id);

    const response = await request(app)
      .delete(`/api/groups/${group._id}/members/${creator._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.equal((await Group.findById(group._id)).members.length, 1);
  });

  it("rejects malformed group and member identifiers", async () => {
    const badGroup = await request(app)
      .post("/api/groups/not-an-id/members")
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: invitee.email });
    assert.equal(badGroup.status, 400);

    const group = await makeGroup();
    const badMember = await request(app)
      .delete(`/api/groups/${group._id}/members/not-an-id`)
      .set("Authorization", `Bearer ${creatorToken}`);
    assert.equal(badMember.status, 400);
  });

  it("rejects membership changes during group deletion or active expense mutations", async () => {
    const deletingGroup = await makeGroup();
    await Group.updateOne({ _id: deletingGroup._id }, { $set: { isDeleting: true } });
    const deletingResponse = await request(app)
      .delete(`/api/groups/${deletingGroup._id}/members/${member._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);
    assert.equal(deletingResponse.status, 409);

    const busyGroup = await makeGroup();
    await Group.updateOne(
      { _id: busyGroup._id },
      {
        $set: {
          activeMutations: 1,
          mutationExpiresAt: new Date(Date.now() + 60_000),
        },
      },
    );
    const busyResponse = await request(app)
      .delete(`/api/groups/${busyGroup._id}/members/${member._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);
    assert.equal(busyResponse.status, 409);
  });

  it("recovers an abandoned membership lock before adding a member", async () => {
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
      .post(`/api/groups/${group._id}/members`)
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ email: invitee.email });

    assert.equal(response.status, 201);
    const updated = await Group.findById(group._id);
    assert.equal(updated.membershipMutation, false);
    assert.ok(updated.members.some(item => item.user.toString() === invitee._id.toString()));
  });

  it("does not delete a group while a membership update has a live lease", async () => {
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
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.ok(await Group.exists({ _id: group._id }));
  });

  it("can recover a group after an abandoned membership lock has expired", async () => {
    const group = await Group.create({
      name: `Expired membership lock ${Date.now()}`,
      createdBy: creator._id,
      members: [{ user: creator._id, role: "admin" }],
      membershipMutation: true,
      membershipMutationExpiresAt: new Date(Date.now() - 1000),
    });
    groupIds.push(group._id);

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 200);
    assert.equal(await Group.exists({ _id: group._id }), null);
  });

  it("does not create settlements during a membership update", async () => {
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

    const settlementResponse = await request(app)
      .post("/api/settlements/settle")
      .set("Authorization", `Bearer ${memberToken}`)
      .send({
        groupId: group._id.toString(),
        toUserId: creator._id.toString(),
        amount: 10,
      });

    assert.equal(settlementResponse.status, 409);
    assert.equal(await Settlement.countDocuments({ group: group._id }), 0);
    assert.equal(await SettlementSchedule.countDocuments({ group: group._id }), 0);
  });

  it("does not delete a group while a payment request is pending", async () => {
    const group = await makeGroup();
    await Settlement.create({
      group: group._id,
      from: member._id,
      to: creator._id,
      amount: 10,
      status: "pending",
    });

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.ok(await Group.exists({ _id: group._id }));
  });

  it("protects both participants and the group until even an expired UPI draft is resolved", async () => {
    const group = await makeGroup();
    await Group.updateOne({ _id: group.id }, { $push: { members: { user: invitee.id, role: "admin" } } });
    const draft = await PreparedUpiTransfer.create({
      group: group.id, payer: member.id, recipient: creator.id, recipientName: creator.name,
      amount: 100, upiId: "creator@oksbi", intentKey: "upi:unresolved-fixture",
      upiIntent: "saved-fixture", expiresAt: new Date(Date.now() - 60_000),
    });
    const auth = token => ({ Authorization: `Bearer ${token}` });
    const remove = (id, token) => request(app).delete(`/api/groups/${group.id}/members/${id}`).set(auth(token));
    const deleteGroup = () => request(app).delete(`/api/groups/${group.id}`).set(auth(creatorToken));
    for (const action of [
      () => deleteGroup(),
      () => remove(member.id, memberToken),
      () => remove(creator.id, creatorToken),
      () => remove(member.id, creatorToken),
    ]) {
      const blocked = await action().expect(409);
      assert.equal(blocked.body.code, "PREPARED_UPI_UNRESOLVED");
    }
    assert.equal((await Group.findById(group.id)).isDeleting, false);
    assert.ok(await PreparedUpiTransfer.exists({ _id: draft.id }));

    await request(app).delete(`/api/settlements/prepare-upi/${group.id}`).set(auth(memberToken))
      .send({ upiIntent: draft.upiIntent }).expect(204);
    await remove(member.id, memberToken).expect(200);
    await deleteGroup().expect(200);
  });

  it("removes the old TTL index without removing the unique draft index or saved transfers", async () => {
    const group = await makeGroup();
    const draft = await PreparedUpiTransfer.create({
      group: group.id, payer: member.id, recipient: creator.id, recipientName: creator.name,
      amount: 25, upiId: "creator@oksbi", intentKey: "upi:migration-fixture", upiIntent: "migration-fixture",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await PreparedUpiTransfer.createIndexes();
    await PreparedUpiTransfer.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await removeLegacyPreparedTransferTtl();
    await removeLegacyPreparedTransferTtl();
    const indexes = await PreparedUpiTransfer.collection.listIndexes().toArray();
    assert.ok(indexes.some(index => index.unique && index.key.group === 1 && index.key.payer === 1));
    assert.ok(!indexes.some(index => index.key.expiresAt === 1 && index.expireAfterSeconds !== undefined));
    assert.ok(await PreparedUpiTransfer.exists({ _id: draft.id }));
  });

  it("does not let a stale draft block lifecycle actions after its payment was recorded and cancelled", async () => {
    const group = await makeGroup();
    const intentKey = "upi:recorded-fixture";
    await PreparedUpiTransfer.create({
      group: group.id, payer: member.id, recipient: creator.id, recipientName: creator.name,
      amount: 25, upiId: "creator@oksbi", intentKey, upiIntent: "recorded-fixture",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await Settlement.create({
      group: group.id, from: member.id, to: creator.id,
      amount: 25, status: "cancelled", idempotencyKey: intentKey,
    });
    await request(app).delete(`/api/groups/${group.id}/members/${member.id}`)
      .set("Authorization", `Bearer ${memberToken}`).expect(200);
    await request(app).delete(`/api/groups/${group.id}`)
      .set("Authorization", `Bearer ${creatorToken}`).expect(200);
  });

  it("blocks leaving, removal and deletion until an expired transfer is reviewed", async () => {
    const group = await makeGroup();
    const previous = await Settlement.create({
      group: group.id, from: member.id, to: creator.id, amount: 10, status: "expired",
      createdAt: new Date(Date.now() - 9 * 86400000),
    });
    const payment = await Settlement.create({
      group: group.id, from: member.id, to: creator.id, amount: 10, status: "pending",
      createdAt: new Date(Date.now() - 8 * 86400000),
    });
    const removeMember = token => request(app).delete(`/api/groups/${group.id}/members/${member.id}`)
      .set("Authorization", `Bearer ${token}`);
    const deleteGroup = () => request(app).delete(`/api/groups/${group.id}`)
      .set("Authorization", `Bearer ${creatorToken}`);
    // The group balance is zero. Even before another endpoint marks expiry,
    // the transfer must be reviewed before anyone can remove its participants.
    const first = await removeMember(memberToken);
    assert.equal(first.status, 409);
    assert.match(first.body.message, /expired transfer/);
    const blockedDeletion = await deleteGroup();
    assert.equal(blockedDeletion.status, 409);
    assert.match(blockedDeletion.body.message, /expired transfers/);
    assert.equal((await Group.findById(group.id)).isDeleting, false);
    assert.equal(await Settlement.countDocuments({ group: group.id }), 2);

    await request(app).get(`/api/settlements/simplify/${group.id}`)
      .set("Authorization", `Bearer ${creatorToken}`).expect(200);
    assert.equal((await Settlement.findById(payment.id)).status, "expired");
    const removal = await removeMember(creatorToken);
    assert.equal(removal.status, 409);
    assert.match(removal.body.message, /expired transfer/);
    assert.equal((await deleteGroup()).status, 409);

    await request(app).post("/api/settlements/reject")
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ groupId: group.id, settlementId: payment.id, reviewExpired: true })
      .expect(200);
    assert.equal((await Settlement.findById(previous.id)).status, "expired");
    await removeMember(memberToken).expect(200);
    await deleteGroup().expect(200);
    assert.equal(await Group.exists({ _id: group.id }), null);
  });

  it("does not delete a group while an active settlement schedule exists", async () => {
    const group = await makeGroup();
    await SettlementSchedule.create({
      group: group._id,
      from: member._id,
      to: creator._id,
      amount: 10,
      dueDate: new Date("2026-12-01T12:00:00.000Z"),
      status: "accepted",
      active: true,
    });

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.ok(await Group.exists({ _id: group._id }));
  });

  it("does not start deleting a group while an expense mutation is in flight", async () => {
    const group = await makeGroup();
    await Group.updateOne({ _id: group._id }, { $set: { activeMutations: 1 } });

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    assert.ok(await Group.exists({ _id: group._id }));
    assert.equal((await Group.findById(group._id)).isDeleting, false);
  });

  it("does not delete a group while a live financial mutation lease is held", async () => {
    const group = await makeGroup();
    const expiresAt = new Date(Date.now() + 60_000);
    await Group.updateOne(
      { _id: group._id },
      {
        $set: {
          activeMutations: 1,
          mutationExpiresAt: expiresAt,
          financialMutationId: "active-financial-write",
          financialMutationExpiresAt: expiresAt,
        },
      },
    );

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    const retained = await Group.findById(group._id).lean();
    assert.ok(retained);
    assert.equal(retained.isDeleting, false);
    assert.equal(retained.financialMutationId, "active-financial-write");
  });

  it("does not allow a second deletion while another cleanup lease is active", async () => {
    const group = await makeGroup();
    const expiresAt = new Date(Date.now() + 60_000);
    await Group.updateOne(
      { _id: group._id },
      {
        $set: {
          isDeleting: true,
          deletionCleanupStarted: true,
          deletionMutationId: "first-delete-owner",
          deletionMutationExpiresAt: expiresAt,
        },
      },
    );

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    const retained = await Group.findById(group._id).lean();
    assert.equal(retained.deletionMutationId, "first-delete-owner");
    assert.equal(retained.deletionCleanupStarted, true);
  });

  it("waits for an in-flight chat write then blocks chat and statements throughout cleanup", async t => {
    const group = await makeGroup();
    const creatorAuth = { Authorization: `Bearer ${creatorToken}` };
    const api = () => request(app);
    const send = content => api().post("/api/messages").set(creatorAuth).send({ groupId: group.id, content });
    const remove = () => api().delete(`/api/groups/${group.id}`).set(creatorAuth);
    const originalCreate = Message.create.bind(Message);
    const originalDeleteMany = Message.deleteMany.bind(Message);
    const writeStarted = Promise.withResolvers();
    const finishWrite = Promise.withResolvers();
    const cleanupStarted = Promise.withResolvers();
    const finishCleanup = Promise.withResolvers();
    const create = t.mock.method(Message, "create", async (...args) => {
      writeStarted.resolve();
      await finishWrite.promise;
      return originalCreate(...args);
    });
    const deleteMany = t.mock.method(Message, "deleteMany", async (...args) => {
      cleanupStarted.resolve();
      await finishCleanup.promise;
      return originalDeleteMany(...args);
    });

    const inFlightWrite = send("Write started before deletion").then(response => response);
    let inFlightCleanup;
    try {
      await writeStarted.promise;
      await remove().expect(409);
      finishWrite.resolve();
      assert.equal((await inFlightWrite).status, 201);
      create.mock.restore();

      inFlightCleanup = remove().then(response => response);
      await cleanupStarted.promise;
      await send("Write after deletion started").expect(409);
      await api().get(`/api/messages/group/${group.id}`).set(creatorAuth).expect(409);
      await api().get(`/api/groups/${group.id}/statement`).set(creatorAuth).expect(409);
      assert.equal(await Message.countDocuments({ group: group.id }), 1);
      finishCleanup.resolve();
      assert.equal((await inFlightCleanup).status, 200);
      assert.equal(await Message.countDocuments({ group: group.id }), 0);
      assert.equal(await Group.exists({ _id: group.id }), null);
    } finally {
      finishWrite.resolve();
      finishCleanup.resolve();
      await Promise.allSettled([inFlightWrite, inFlightCleanup]);
      deleteMany.mock.restore();
    }
  });

  it("recovers an abandoned deletion cleanup lease and resumes idempotent cleanup", async () => {
    const group = await makeGroup();
    const expense = await Expense.create({
      description: "Interrupted deletion cleanup",
      amount: 20,
      paidBy: creator._id,
      group: group._id,
      splits: [{ user: creator._id, amount: 20 }, { user: member._id, amount: 0 }],
    });
    await Group.updateOne(
      { _id: group._id },
      {
        $set: {
          isDeleting: true,
          deletionCleanupStarted: true,
          deletionMutationId: "abandoned-delete-owner",
          deletionMutationExpiresAt: new Date(Date.now() - 1_000),
        },
      },
    );

    // The owner may have changed since the group was created.
    await Group.updateOne({ _id: group.id }, { $set: { owner: member.id } });
    const authorization = token => ({ Authorization: `Bearer ${token}` });
    const read = token => request(app).get(`/api/groups/${group.id}`).set(authorization(token));
    const resume = token => request(app).delete(`/api/groups/${group.id}?resume=1`).set(authorization(token));
    const list = token => request(app).get("/api/groups").set(authorization(token));
    const recovery = await read(memberToken).expect(409);
    assert.equal(recovery.body.code, "GROUP_DELETION_PENDING");
    assert.equal(recovery.body.name, group.name);
    assert.ok((await list(memberToken)).body.some(row => row._id === group.id && row.isDeleting));
    assert.ok(!(await list(creatorToken)).body.some(row => row._id === group.id));
    await read(creatorToken).expect(404);
    await resume(creatorToken).expect(403);

    const response = await resume(memberToken);

    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(await Group.exists({ _id: group._id }), null);
    assert.equal(await Expense.exists({ _id: expense._id }), null);
  });

  it("a stale deletion recovery action cannot start a new deletion", async () => {
    const group = await makeGroup();
    const response = await request(app).delete(`/api/groups/${group.id}?resume=1`)
      .set("Authorization", `Bearer ${creatorToken}`).expect(409);
    assert.equal(response.body.code, "DELETION_NOT_PENDING");
    assert.equal((await Group.findById(group.id)).isDeleting, false);
  });

  it("can delete a group after an abandoned expense mutation lease has expired", async () => {
    const group = await makeGroup();
    const expiredAt = new Date(Date.now() - 1000);
    await Group.updateOne(
      { _id: group._id },
      {
        $set: {
          activeMutations: 1,
          mutationExpiresAt: expiredAt,
          financialMutationId: "abandoned-financial-write",
          financialMutationExpiresAt: expiredAt,
        },
      },
    );

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 200);
    assert.equal(await Group.exists({ _id: group._id }), null);
  });

  it("can retry a group deletion after an earlier cleanup attempt marked it as deleting", async () => {
    const group = await makeGroup();
    const expense = await Expense.create({
      description: "Cleanup retry",
      amount: 20,
      paidBy: creator._id,
      group: group._id,
      splits: [{ user: creator._id, amount: 20 }, { user: member._id, amount: 0 }],
    });
    await Group.updateOne({ _id: group._id }, { $set: { isDeleting: true } });

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 200);
    assert.equal(await Group.exists({ _id: group._id }), null);
    assert.equal(await Expense.exists({ _id: expense._id }), null);
  });

  it("deletes a settled group, clears its alerts, and removes its completed schedules", async () => {
    const group = await makeGroup();
    const schedule = await SettlementSchedule.create({
      group: group._id,
      from: creator._id,
      to: member._id,
      amount: 25,
      dueDate: new Date("2026-11-20T12:00:00.000Z"),
      status: "completed",
      active: false,
      completedAt: new Date("2026-11-20T12:00:00.000Z"),
    });
    await ActivityLog.create({
      group: group._id,
      actor: creator._id,
      type: "group_created",
      meta: { groupName: group.name },
    });
    await Message.create({
      group: group._id,
      sender: creator._id,
      content: "Group cleanup test",
    });
    await Notification.create({
      user: member._id, group: group._id, type: "payment",
      title: "Recorded payment", body: "Review in Settle Up", dedupeKey: `deleted-group:${group.id}`,
    });

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 200);
    assert.equal(await Group.exists({ _id: group._id }), null);
    assert.equal(await SettlementSchedule.exists({ _id: schedule._id }), null);
    assert.equal(await ActivityLog.exists({ group: group._id }), null);
    assert.equal(await Message.exists({ group: group._id }), null);
    assert.equal(await Notification.countDocuments({ group: group._id, deletedAt: null }), 0);
    assert.equal(await Notification.countDocuments({ group: group._id, deletedAt: { $type: "date" } }), 1);
  });

  it("does not allow a non-creator member to delete the group", async () => {
    const group = await makeGroup();

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${memberToken}`);

    assert.equal(response.status, 403);
    assert.ok(await Group.exists({ _id: group._id }));
  });

  it("keeps a group when an outstanding balance remains", async () => {
    const group = await makeGroup();
    await Expense.create({
      description: "Unsettled group expense",
      amount: 100,
      paidBy: creator._id,
      group: group._id,
      splits: [
        { user: creator._id, amount: 50 },
        { user: member._id, amount: 50 },
      ],
    });

    const response = await request(app)
      .delete(`/api/groups/${group._id}`)
      .set("Authorization", `Bearer ${creatorToken}`);

    assert.equal(response.status, 409);
    const retained = await Group.findById(group._id).lean();
    assert.ok(retained);
    assert.equal(retained.isDeleting, false, "a blocked preflight must not strand the group in deleting state");
    assert.equal(retained.deletionMutationId, null);
    assert.equal(retained.deletionCleanupStarted, false);
  });

  it("limits group creation per user without blocking another creator", async () => {
    const responses = [];

    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await request(app)
        .post("/api/groups")
        .set("Authorization", `Bearer ${rateLimitedCreatorToken}`)
        .send({ name: `Rate limited group ${attempt}` });
      responses.push(response);
      if (response.status === 201) groupIds.push(response.body._id);
    }

    assert.equal(responses.slice(0, 10).filter(response => response.status === 201).length, 10);
    assert.equal(responses[10].status, 429);
    assert.equal(
      responses[10].body.message,
      "Too many groups created. Please try again in an hour.",
    );

    const otherCreatorResponse = await request(app)
      .post("/api/groups")
      .set("Authorization", `Bearer ${creatorToken}`)
      .send({ name: "Independent creator allowance" });
    assert.equal(otherCreatorResponse.status, 201);
    groupIds.push(otherCreatorResponse.body._id);
  });
});
