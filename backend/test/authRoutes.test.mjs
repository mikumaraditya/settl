import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { OAuth2Client } from "google-auth-library";
dotenv.config();

import app from "../src/app.js";
import User from "../src/models/User.js";
import AccountEmailJob from "../src/models/AccountEmailJob.js";
import { processAccountEmailJob } from "../src/services/accountEmail.js";
import RevokedSession from "../src/models/RevokedSession.js";
import { connectTestDatabase, disconnectTestDatabase } from "./testDbHelper.mjs";

describe("Authentication session restoration", () => {
  let verifiedUser;
  let unverifiedUser;
  let verifiedToken;
  let unverifiedToken;
  let missingUserToken;

  before(async () => {
    await connectTestDatabase();
    await Promise.all([User.createIndexes(), AccountEmailJob.createIndexes()]);

    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = "auth-test-secret";
    }

    verifiedUser = await User.create({
      name: "Verified Session User",
      email: `verified-session-${Date.now()}@example.com`,
      password: "test-password-hash",
      upiId: "verified@oksbi",
      isEmailVerified: true,
    });

    unverifiedUser = await User.create({
      name: "Unverified Session User",
      email: `unverified-session-${Date.now()}@example.com`,
      password: "test-password-hash",
      upiId: "",
      isEmailVerified: false,
    });

    const jwtSecret = process.env.JWT_SECRET;
    verifiedToken = jwt.sign({ id: verifiedUser._id.toString() }, jwtSecret, { expiresIn: "1h" });
    unverifiedToken = jwt.sign({ id: unverifiedUser._id.toString() }, jwtSecret, { expiresIn: "1h" });
    missingUserToken = jwt.sign({ id: new mongoose.Types.ObjectId().toString() }, jwtSecret, { expiresIn: "1h" });
  });

  after(async () => {
    const ids = [verifiedUser?._id, unverifiedUser?._id].filter(Boolean);
    if (ids.length) await User.deleteMany({ _id: { $in: ids } });
    await disconnectTestDatabase();
  });

  it("returns 401 when no session token is provided", async () => {
    const response = await request(app).get("/api/auth/me");
    assert.equal(response.status, 401);
  });

  it("uses an HTTP-only cookie for sign-in, profile updates and sign-out without returning a session token", async () => {
    const password = "CookieOnly!123";
    const account = await User.create({
      name: "Cookie Profile", email: "cookie-profile@example.com", password: await bcrypt.hash(password, 4),
      isEmailVerified: true, upiId: "verified@oksbi",
    });
    const browser = request.agent(app);
    const login = await browser.post("/api/auth/login")
      .set("X-Forwarded-For", "203.0.113.24")
      .send({ email: account.email, password }).expect(200).expect("Cache-Control", "no-store");
    assert.equal(login.body.token, undefined);
    const [cookie] = login.headers["set-cookie"];
    assert.match(cookie, /HttpOnly/);
    assert.doesNotMatch(cookie, /Max-Age|Expires/i);
    await browser.get("/api/auth/me").expect(200).expect("Cache-Control", "no-store");
    const profile = await browser.put("/api/auth/profile").set("X-Settl-Request", "1")
      .send({ name: "Updated Cookie Profile" }).expect(200).expect("Cache-Control", "no-store");
    assert.equal(profile.body.name, "Updated Cookie Profile");
    assert.equal(profile.body.token, undefined);
    const socket = await browser.post("/api/auth/socket-ticket").set("X-Settl-Request", "1")
      .expect(200).expect("Cache-Control", "no-store");
    assert.ok(socket.body.ticket);
    assert.equal(socket.body.token, undefined);
    await browser.post("/api/auth/logout").set("X-Settl-Request", "1")
      .expect(200).expect("Cache-Control", "no-store");
    await request(app).get("/api/auth/me").set("Cookie", cookie.split(";")[0])
      .expect(401).expect("Cache-Control", "no-store");
  });

  it("lets a password signup explore privately before verification without trusting its email", async (t) => {
    const credentials = { email: "private-onboarding@example.com", password: "Explore!123", mode: "password" };
    const browser = request.agent(app);
    const write = (method, path) => browser[method](path).set("X-Settl-Request", "1");
    const signup = await write("post", "/api/auth/register").send(credentials).expect(201);
    const oldCookie = signup.headers["set-cookie"][0].split(";")[0];
    assert.equal(signup.body.isEmailVerified, false);
    assert.equal(signup.body.upiId, "");
    assert.equal(await AccountEmailJob.exists({ email: credentials.email }), null);
    await write("put", "/api/auth/profile").send({ name: "Private explorer", upiId: "" }).expect(200);

    const group = await write("post", "/api/groups").send({ name: "Private exploration" }).expect(201);
    const path = `/api/groups/${group.body._id}`;
    const expense = { groupId: group.body._id, description: "Personal lunch", amount: 20, splitType: "equal" };
    await write("post", "/api/expenses").send(expense).expect(201);
    await browser.get(path).expect(200);
    await browser.get(path + "/statement").expect(200);
    await browser.get("/api/settlements/simplify/" + group.body._id).expect(200);
    await write("post", path + "/members").send({ email: verifiedUser.email }).expect(403);
    await write("post", "/api/messages").send({ groupId: group.body._id, content: "Private draft" }).expect(403);
    await write("post", "/api/settlements/settle").send({ groupId: group.body._id, amount: 1 }).expect(403);
    await request(app).get(path).set("Authorization", `Bearer ${verifiedToken}`).expect(403);

    const originalClient = process.env.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_ID = "onboarding-test-client";
    t.after(() => {
      if (originalClient === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = originalClient;
    });
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
      getPayload: () => ({ sub: "private-onboarding-sub", email: credentials.email, email_verified: true }),
    }));
    const collision = await request(app).post("/api/auth/google").set("X-Forwarded-For", "203.0.113.44")
      .send({ token: "onboarding-credential" }).expect(200);
    assert.equal(collision.body.linkRequired, true);
    assert.equal(collision.headers["set-cookie"], undefined);

    const token = "ae".repeat(32);
    await User.updateOne({ _id: signup.body._id }, {
      emailVerificationToken: token, emailVerificationExpires: new Date(Date.now() + 60_000),
    });
    await request(app).post("/api/auth/verify-email").send({ token }).expect(409);
    const verified = await write("post", "/api/auth/verify-email").send({ token }).expect(200);
    assert.equal(verified.body.isEmailVerified, true);
    assert.equal(verified.body.upiId, "");
    assert.ok(await bcrypt.compare(credentials.password, (await User.findById(signup.body._id)).password));
    await request(app).get("/api/auth/me").set("Cookie", oldCookie).expect(401);
    const linked = await write("post", "/api/auth/link-google").set("X-Forwarded-For", "203.0.113.44")
      .send({ token: "onboarding-credential" }).expect(200);
    assert.equal(linked.body.googleLinked, true);
    assert.equal((await browser.get("/api/auth/me").expect(200)).body.googleLinked, true);
    await write("post", path + "/members").send({ email: verifiedUser.email }).expect(201);
    await browser.get(path + "/statement").expect(200);
  });

  it("requires CSRF protection for browser writes and scopes socket tickets to verified sessions", async () => {
    const origin = new URL(process.env.FRONTEND_URL || "http://localhost:5173").origin;
    const write = (originHeader, appHeader) => {
      const req = request(app).post("/api/groups").set("Cookie", `token=${verifiedToken}`);
      if (originHeader) req.set("Origin", originHeader);
      if (appHeader) req.set("X-Settl-Request", "1");
      return req.send({ name: "CSRF regression test" });
    };
    assert.equal((await write(origin, false)).status, 403);
    assert.equal((await write(undefined, false)).status, 403);
    assert.equal((await write("https://untrusted.invalid", true)).status, 403);

    const issue = token => request(app).post("/api/auth/socket-ticket")
      .set("Origin", origin).set("X-Settl-Request", "1").set("Cookie", `token=${token}`);
    assert.equal((await issue(unverifiedToken)).status, 403);
    const issued = await issue(verifiedToken);
    assert.equal(issued.status, 200);
    assert.equal(issued.headers["cache-control"], "no-store");
    const { ticket } = issued.body;
    const claims = jwt.verify(ticket, process.env.JWT_SECRET, { audience: "settl-socket" });
    assert.equal(claims.id, verifiedUser.id);
    assert.ok(claims.exp - claims.iat <= 60);
    assert.equal(claims.sessionEndsAt, jwt.decode(verifiedToken).exp);
    assert.equal((await request(app).get("/api/auth/me").set("Authorization", `Bearer ${ticket}`)).status, 401);
    assert.equal((await request(app).post("/api/auth/socket-ticket").set("X-Settl-Request", "1")).status, 401);
  });

  it("revokes only the session signing out and preserves it if revocation fails", async (t) => {
    const issue = () => jwt.sign({ id: verifiedUser.id }, process.env.JWT_SECRET, {
      expiresIn: "1h", jwtid: randomBytes(16).toString("hex"),
    });
    const current = issue();
    const other = issue();
    const asSession = token => request(app).get("/api/auth/me").set("Cookie", `token=${token}`);
    const logout = token => request(app).post("/api/auth/logout")
      .set("X-Settl-Request", "1").set("Cookie", `token=${token}`);

    const outage = t.mock.method(RevokedSession, "updateOne", () => { throw new Error("Simulated write outage"); });
    const failed = await logout(current);
    assert.equal(failed.status, 503);
    assert.equal(failed.headers["set-cookie"], undefined);
    assert.equal((await asSession(current)).status, 200);
    outage.mock.restore();

    const result = await logout(current);
    assert.equal(result.status, 200);
    assert.match(result.headers["set-cookie"][0], /token=;/);
    assert.equal((await asSession(current)).status, 401);
    assert.equal((await asSession(other)).status, 200);
    assert.equal((await logout(current)).status, 200);

    const legacy = jwt.sign({ id: verifiedUser.id, legacyFixture: true }, process.env.JWT_SECRET, { expiresIn: "1h" });
    assert.equal((await asSession(legacy)).status, 200);
    assert.equal((await logout(legacy)).status, 200);
    assert.equal((await asSession(legacy)).status, 401);
  });

  it("rejects expired password resets and atomically consumes valid links", async () => {
    const token = randomBytes(32).toString("hex");
    const password = "Replacement!123";
    const user = await User.create({
      name: "Reset Session User",
      email: "reset-session@example.com",
      password: await bcrypt.hash("Original!123", 6),
      isEmailVerified: true,
      passwordResetTokenHash: createHash("sha256").update(token).digest("hex"),
      passwordResetExpiresAt: new Date(0),
    });
    const submit = () => request(app).post("/api/auth/reset-password")
      .send({ token, newPassword: password });

    const expired = await submit();
    assert.equal(expired.status, 400);
    assert.equal(expired.body.code, "RESET_LINK_INVALID");

    await User.updateOne({ _id: user._id }, { passwordResetExpiresAt: new Date(Date.now() + 60_000) });
    const responses = await Promise.all([submit(), submit()]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 400]);
    const updated = await User.findById(user._id).select("+passwordResetTokenHash +passwordResetExpiresAt");
    assert.equal(updated.passwordResetTokenHash, undefined);
    assert.equal(updated.passwordResetExpiresAt, undefined);
    assert.equal(updated.sessionVersion, 1);
    assert.ok(await bcrypt.compare(password, updated.password));
  });

  it("accepts 72 UTF-8 bytes and rejects 73 bytes during setup, password change, and reset", async () => {
    const setupPassword = "Aa1!" + "é".repeat(34);
    const changedPassword = "Bb2!" + "é".repeat(34);
    const resetPassword = "Cc3!" + "é".repeat(34);
    const oversized = setupPassword + "x";
    assert.equal(Buffer.byteLength(setupPassword), 72);
    assert.equal(Buffer.byteLength(oversized), 73);
    assert.ok(oversized.length < 72);
    const setupToken = randomBytes(32).toString("hex");
    const resetToken = randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 60_000);
    const account = await User.create({
      name: "Password boundary user", email: "password-boundary@example.com", isEmailVerified: false,
      emailVerificationToken: setupToken, emailVerificationExpires: expires,
    });
    const browser = request.agent(app);
    const headers = { "X-Forwarded-For": "203.0.113.37", "X-Settl-Request": "1" };
    const verify = password => browser.post("/api/auth/verify-email").set(headers)
      .send({ token: setupToken, password, name: account.name, upiId: "boundary@oksbi" });
    const change = newPassword => browser.put("/api/auth/change-password").set(headers)
      .send({ currentPassword: setupPassword, newPassword });
    const reset = newPassword => browser.post("/api/auth/reset-password").set(headers)
      .send({ token: resetToken, newPassword });

    for (const [perform, allowed] of [[verify, setupPassword], [change, changedPassword], [reset, resetPassword]]) {
      if (perform === reset) {
        await User.updateOne({ _id: account.id }, { $set: {
          passwordResetTokenHash: createHash("sha256").update(resetToken).digest("hex"),
          passwordResetExpiresAt: new Date(Date.now() + 60_000),
        } });
      }
      const rejected = await perform(oversized).expect(400);
      assert.match(rejected.body.message, /72 bytes/);
      await perform(allowed).expect(200);
      const actual = await User.findById(account.id);
      assert.equal(await bcrypt.compare(allowed, actual.password), true);
    }
  });

  it("preserves a working reset link on resend failure and replaces it after accepted delivery", async t => {
    const keys = ["SMTP_HOST", "GMAIL_USER", "GMAIL_APP_PASSWORD", "FRONTEND_URL"];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    Object.assign(process.env, {
      SMTP_HOST: "", GMAIL_USER: "sender@mail.invalid", GMAIL_APP_PASSWORD: "fixture",
      FRONTEND_URL: "http://localhost:5173",
    });
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const deliveries = [];
    let shouldReject = true;
    t.mock.method(nodemailer, "createTransport", () => ({
      async verify() {},
      async sendMail(mail) {
        const url = new URL(mail.text.match(/http:\/\/localhost:\d+\/reset-password#[^\s]+/)[0]);
        deliveries.push(new URLSearchParams(url.hash.slice(1)).get("token"));
        if (shouldReject) throw Object.assign(new Error("Simulated rejected message"), { responseCode: 550 });
      },
    }));
    const oldToken = randomBytes(32).toString("hex");
    const hash = token => createHash("sha256").update(token).digest("hex");
    const expires = new Date(Date.now() + 15 * 60_000);
    const [legacy, active] = await User.create([
      {
        name: "Legacy reset", email: "legacy-reset@mail.invalid", password: "fixture", isEmailVerified: true,
        passwordResetTokenHash: hash(oldToken), passwordResetExpiresAt: expires,
      },
      { name: "Active reset", email: "active-reset@mail.invalid", password: "fixture", isEmailVerified: true },
    ]);
    const post = path => request(app).post(`/api/auth/${path}`).set("X-Forwarded-For", "203.0.113.34");
    const ask = async email => {
      await post("forgot-password").send({ email }).expect(202);
      assert.ok(await AccountEmailJob.exists({ kind: "reset", email }));
      assert.equal(await processAccountEmailJob(), true);
    };
    const reset = (token, status) => post("reset-password").send({ token, newPassword: "Replacement!123" }).expect(status);
    const stored = user => User.findById(user.id).select("+passwordResetLinks +passwordResetTokenHash +passwordResetExpiresAt");
    const waitFor = async condition => {
      for (let index = 0; index < 100; index++) {
        if (await condition()) return;
        await delay(20);
      }
      assert.fail("Timed out waiting for the simulated mail result");
    };
    const clearCooldown = user => User.updateOne({ _id: user.id }, { $unset: { passwordResetRequestedAt: 1 } });

    await ask(legacy.email);
    await waitFor(async () => deliveries.length === 1 && (await stored(legacy)).passwordResetLinks?.length === 0);
    const retained = await stored(legacy);
    assert.equal(retained.passwordResetTokenHash, hash(oldToken));
    assert.equal(Number(retained.passwordResetExpiresAt), Number(expires));
    await reset(deliveries[0], 400);
    await reset(oldToken, 200);
    await reset(oldToken, 400);

    shouldReject = false;
    await ask(active.email);
    await waitFor(async () => deliveries.length === 2 && (await stored(active)).passwordResetLinks?.length === 1);
    shouldReject = true;
    await clearCooldown(active);
    await ask(active.email);
    await waitFor(async () => deliveries.length === 3 && (await stored(active)).passwordResetLinks?.length === 1);
    assert.equal((await stored(active)).passwordResetLinks[0].hash, hash(deliveries[1]));
    shouldReject = false;
    await clearCooldown(active);
    await ask(active.email);
    await waitFor(async () => {
      const links = (await stored(active)).passwordResetLinks;
      return deliveries.length === 4 && links?.length === 1 && links[0].hash === hash(deliveries[3]);
    });
    await reset(deliveries[1], 400);
    await reset(deliveries[3], 200);
    await reset(deliveries[3], 400);
  });

  it("restores a session from the HTTP-only token cookie without exposing private fields", async () => {
    const response = await request(app)
      .get("/api/auth/me")
      .set("Cookie", `token=${verifiedToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body._id, verifiedUser._id.toString());
    assert.equal(response.body.email, verifiedUser.email);
    assert.equal(response.body.isEmailVerified, true);
    assert.equal(response.body.upiId, "verified@oksbi");
    assert.equal(response.body.password, undefined);
    assert.equal(response.body.emailVerificationToken, undefined);
    assert.equal(response.headers["cache-control"], "no-store");
  });

  it("restores an authenticated but unverified account so the UI can show verification guidance", async () => {
    const response = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${unverifiedToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body._id, unverifiedUser._id.toString());
    assert.equal(response.body.isEmailVerified, false);
  });

  it("rejects a valid JWT when its user no longer exists", async () => {
    const response = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${missingUserToken}`);

    assert.equal(response.status, 401);
    assert.equal(response.body.message, "Session is no longer valid");
  });

  it("sets credentials once from the verification link and revokes earlier browser sessions", async () => {
    const token = "ab".repeat(32);
    await User.updateOne({ _id: unverifiedUser._id }, { emailVerificationToken: token, emailVerificationExpires: new Date(Date.now() + 60000) });
    assert.equal((await request(app).get("/api/auth/verify-email").query({ token })).status, 404);
    const setup = { token, password: "NewVerified!123", name: "Verified Owner", upiId: "verified@oksbi" };
    const results = await Promise.all([1, 2].map(() => request(app).post("/api/auth/verify-email").send(setup)));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
    const cookie = results.find(result => result.status === 200).headers["set-cookie"][0];
    assert.match(cookie, /HttpOnly/);
    assert.doesNotMatch(cookie, /Max-Age|Expires/i);
    const claims = jwt.verify(cookie.split(";")[0].slice("token=".length), process.env.JWT_SECRET);
    assert.equal(claims.exp - claims.iat, 8 * 3600);
    assert.equal(claims.sessionVersion, 1);
    assert.equal((await request(app).get("/api/auth/me").set("Cookie", `token=${unverifiedToken}`)).status, 401);
    assert.ok(await bcrypt.compare(setup.password, (await User.findById(unverifiedUser.id)).password));
  });

  it("checks the signup mail sender before starting account setup and allows retry after recovery", async (t) => {
    const email = "start-setup@example.com";
    const keys = ["SMTP_HOST", "GMAIL_USER", "GMAIL_APP_PASSWORD"];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    Object.assign(process.env, { SMTP_HOST: "", GMAIL_USER: "sender@mail.invalid", GMAIL_APP_PASSWORD: "fixture" });
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    let now = Date.now() + 120_000;
    t.mock.method(Date, "now", () => now);
    let available = false;
    t.mock.method(nodemailer, "createTransport", () => ({
      async verify() {
        if (!available) throw new Error("Simulated SMTP outage");
      },
    }));
    const register = () => request(app).post("/api/auth/register")
      .send({ email, password: "Preselected!123", name: "Untrusted input", upiId: "wrong@oksbi" });
    const unavailable = await register();
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers["retry-after"], "15");
    assert.equal(await User.exists({ email }), null);
    assert.equal(await AccountEmailJob.exists({ kind: "setup", email }), null);

    available = true;
    now += 15_001;
    const response = await register();
    assert.equal(response.status, 202);
    assert.equal(response.headers["set-cookie"], undefined);
    const pending = await User.findOne({ email });
    assert.equal(pending.isEmailVerified, false);
    assert.equal(pending.password, undefined);
    assert.equal(pending.upiId, "");
    assert.ok(await AccountEmailJob.exists({ kind: "setup", email }));
    assert.equal(pending.emailVerificationToken, null);
    assert.equal(await processAccountEmailJob(), true);
    const issued = await User.findById(pending.id);
    assert.match(issued.emailVerificationToken, /^[a-f0-9]{64}$/);
    assert.equal(await AccountEmailJob.exists({ kind: "setup", email }), null);
  });

  it("keeps the previous verification token and expiry when a resend is rejected", async (t) => {
    const previousEnv = { SMTP_HOST: process.env.SMTP_HOST, GMAIL_USER: process.env.GMAIL_USER, GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD };
    Object.assign(process.env, { SMTP_HOST: "", GMAIL_USER: "sender@mail.invalid", GMAIL_APP_PASSWORD: "fixture" });
    t.after(() => {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const attempted = [];
    let rejectSend = true;
    t.mock.method(nodemailer, "createTransport", () => ({
      async sendMail(mail) {
        attempted.push(mail);
        if (rejectSend) throw Object.assign(new Error("Simulated SMTP rejection"), { responseCode: 550 });
      },
    }));

    const token = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60_000);
    const pending = await User.create({
      name: "Resend test", email: "resend-check@mail.invalid",
      emailVerificationToken: token, emailVerificationExpires: expiresAt,
    });
    const session = jwt.sign({ id: pending.id }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const resend = () => request(app).post("/api/auth/resend-verification")
      .set("Authorization", `Bearer ${session}`);
    const current = () => User.findById(pending.id);

    assert.equal((await resend()).status, 503);
    assert.equal((await current()).emailVerificationToken, token);
    assert.equal(Number((await current()).emailVerificationExpires), Number(expiresAt));

    await User.updateOne({ _id: pending.id }, { $unset: { emailVerificationRequestedAt: 1 } });
    rejectSend = false;
    assert.equal((await resend()).status, 200);
    assert.ok(attempted.every(mail => mail.text.includes(`#token=${token}`)));
    assert.equal(Number((await current()).emailVerificationExpires), Number(expiresAt));

    const expired = new Date(Date.now() - 60_000);
    await User.updateOne({ _id: pending.id }, {
      $set: { emailVerificationExpires: expired },
      $unset: { emailVerificationRequestedAt: 1 },
    });
    rejectSend = true;
    assert.equal((await resend()).status, 503);
    assert.equal((await current()).emailVerificationToken, token);
    assert.equal(Number((await current()).emailVerificationExpires), Number(expired));
  });

  it("rejects older long-lived sessions past the new limit", async () => {
    const token = jwt.sign({ id: verifiedUser._id, iat: Math.floor(Date.now() / 1000) - 9 * 3600 }, process.env.JWT_SECRET, { expiresIn: "30d" });
    assert.equal((await request(app).get("/api/auth/me").set("Cookie", "token=" + token)).status, 401);
  });

  it("revokes both browser sessions and legacy tokens when a password changes", async () => {
    const oldPassword = "OldPass!123";
    const newPassword = "NewPass!123";
    await User.collection.updateOne({ _id: verifiedUser._id }, {
      $set: { password: await bcrypt.hash(oldPassword, 4) },
      $unset: { sessionVersion: 1 },
    });
    const first = request.agent(app);
    const second = request.agent(app);
    const credentials = { email: verifiedUser.email, password: oldPassword };
    for (const session of [first, second]) {
      assert.equal((await session.post("/api/auth/login").send(credentials)).status, 200);
      assert.equal((await session.get("/api/auth/me")).status, 200);
    }

    const change = await first.put("/api/auth/change-password").set("X-Settl-Request", "1").send({ currentPassword: oldPassword, newPassword });
    assert.equal(change.status, 200);
    assert.match(change.headers["set-cookie"][0], /token=;/);
    assert.equal((await first.get("/api/auth/me")).status, 401);
    assert.equal((await second.get("/api/auth/me")).status, 401);
    assert.equal((await second.get("/api/groups")).status, 401);
    assert.equal((await request(app).get("/api/auth/me").set("Authorization", `Bearer ${verifiedToken}`)).status, 401);
    assert.equal((await second.post("/api/auth/login").set("X-Settl-Request", "1").send(credentials)).status, 400);
    assert.equal((await second.post("/api/auth/login").set("X-Settl-Request", "1").send({ ...credentials, password: newPassword })).status, 200);
    assert.equal((await second.get("/api/auth/me")).status, 200);
  });

  it("verifies ownership before linking and signs in returning users by Google's stable ID", async t => {
    const previousClientId = process.env.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_ID = "settl-auth-test-client";
    t.after(() => {
      if (previousClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
      else process.env.GOOGLE_CLIENT_ID = previousClientId;
    });
    const newEmail = "google-unverified-fixture@example.com";
    const password = "ExistingOwner!123";
    const existing = await User.create({
      name: "Existing account", email: "google-link-existing@example.com",
      password: await bcrypt.hash(password, 4), isEmailVerified: true,
    });
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ idToken, audience }) => {
      assert.equal(audience, "settl-auth-test-client");
      const payloads = {
        "verified": { sub: "linked-sub", email: existing.email, email_verified: true },
        "unverified": { sub: "linked-sub", email: existing.email, email_verified: false },
        "missing-flag": { sub: "unverified-sub", email: newEmail },
        "missing-sub": { email: existing.email, email_verified: true },
        "changed-email": { sub: "linked-sub", email: verifiedUser.email, email_verified: true },
        "different-sub": { sub: "different-sub", email: existing.email, email_verified: true },
        "new-external": { sub: "external-sub", email: "google-new@external.example", email_verified: true },
        "new-gmail": { sub: "gmail-sub", email: "settl-test-fixture@gmail.com", email_verified: true },
      };
      const payload = payloads[idToken];
      return { getPayload: () => payload };
    });
    const google = (token, proof) => request(app).post("/api/auth/google")
      .set("X-Forwarded-For", "203.0.113.20").send({ token, password: proof });
    for (const token of ["unverified", "missing-flag"]) {
      const denied = await google(token);
      assert.equal(denied.status, 403);
      assert.equal(denied.headers["set-cookie"], undefined);
      assert.equal(denied.body.token, undefined);
    }
    assert.equal(await User.exists({ email: newEmail }), null);
    await google("missing-sub").expect(400);
    const challenge = await google("verified").expect(200);
    assert.equal(challenge.body.linkRequired, true);
    assert.equal(challenge.headers["set-cookie"], undefined);
    assert.equal(challenge.body.token, undefined);
    await google("verified", "wrong password").expect(400);
    const granted = await google("verified", password).expect(200);
    assert.equal(granted.body._id, existing.id);
    const cookie = granted.headers["set-cookie"][0].split(";")[0];
    assert.equal((await request(app).get("/api/auth/me").set("Cookie", cookie)).status, 200);
    assert.equal((await google("changed-email").expect(200)).body._id, existing.id);
    await google("different-sub").expect(409);
    assert.equal((await google("new-external").expect(200)).body.isEmailVerified, false);
    assert.equal((await google("new-gmail").expect(200)).body.isEmailVerified, true);
  });

  it("lets an existing unverified account finish setup from its Google session and emailed link", async t => {
    const keys = ["GOOGLE_CLIENT_ID", "SMTP_HOST", "GMAIL_USER", "GMAIL_APP_PASSWORD", "FRONTEND_URL"];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    Object.assign(process.env, {
      GOOGLE_CLIENT_ID: "settl-auth-test-client", SMTP_HOST: "", GMAIL_USER: "sender@mail.invalid",
      GMAIL_APP_PASSWORD: "fixture", FRONTEND_URL: "http://localhost:5173",
    });
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const email = "google-setup@mail.invalid";
    const account = await User.create({ name: "Settl member", email, isEmailVerified: false });
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
      getPayload: () => ({ sub: "google-setup-subject", email, name: "Google member", email_verified: true }),
    }));
    const outbox = [];
    t.mock.method(nodemailer, "createTransport", () => ({ async sendMail(mail) { outbox.push(mail); } }));
    const browser = request.agent(app);
    const post = path => browser.post(path).set({ "X-Forwarded-For": "203.0.113.21", "X-Settl-Request": "1" });
    const google = await post("/api/auth/google").send({ token: "google-setup-fixture" }).expect(200);
    assert.equal(google.body._id, account.id);
    assert.equal(google.body.token, undefined);
    assert.equal(google.headers["cache-control"], "no-store");
    const unverifiedCookie = google.headers["set-cookie"][0].split(";")[0];
    assert.equal(google.body.isEmailVerified, false);
    assert.equal((await User.findById(account.id).select("+googleSubject")).googleSubject, undefined);
    const privateGroups = await browser.get("/api/groups").expect(200);
    assert.deepEqual(privateGroups.body, []);
    await post("/api/auth/resend-verification").expect(200);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, email);
    const link = new URL(outbox[0].text.match(/http:\/\/localhost:\d+\/verify-email#[^\s]+/)[0]);
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    const setup = { token, name: "Verified member", upiId: "verified@oksbi", password: "Verified!123" };
    const verified = await post("/api/auth/verify-email").send(setup).expect(200);
    assert.equal(verified.body._id, account.id);
    assert.equal(verified.body.isEmailVerified, true);
    assert.equal(verified.body.token, undefined);
    assert.equal(verified.headers["cache-control"], "no-store");
    assert.equal((await User.findById(account.id).select("+googleSubject")).googleSubject, "google-setup-subject");
    assert.equal(await User.countDocuments({ email }), 1);
    await browser.get("/api/groups").expect(200);
    await request(app).get("/api/auth/me").set("Cookie", unverifiedCookie).expect(401);
    await post("/api/auth/verify-email").send(setup).expect(400);
  });

  it("limits Google sign-in attempts per client IP", async () => {
    const responses = [];

    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await request(app)
        .post("/api/auth/google")
        .send({});
      responses.push(response);
    }

    assert.equal(responses.slice(0, 10).filter(response => response.status === 400).length, 10);
    assert.equal(responses[10].status, 429);
    assert.equal(
      responses[10].body.message,
      "Too many Google sign-in attempts. Please try again in 15 minutes.",
    );
  });
});
