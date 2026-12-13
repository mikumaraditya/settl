import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import nodemailer from "nodemailer";

const recipient = "recipient@example.invalid";
const sender = "settl@example.invalid";
const site = "https://settl-zeta.vercel.app";
const apiKey = "fake-brevo-key";
const mailer = (name) => import(`../src/utils/emailService.js?test=${name}`);

beforeEach(() => {
  delete process.env.SMTP_HOST;
  Object.assign(process.env, {
    BREVO_API_KEY: apiKey,
    BREVO_SENDER_EMAIL: sender,
    BREVO_SENDER_NAME: "Settl test",
    FRONTEND_URL: site,
    GMAIL_USER: "gmail@example.invalid",
    GMAIL_APP_PASSWORD: "fake-gmail-password",
  });
});

test("uses Brevo for signup and resend verification and for password reset", async (t) => {
  t.mock.method(nodemailer, "createTransport", () => assert.fail("SMTP must not be used"));
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers["api-key"], apiKey);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    if (url === "https://api.brevo.com/v3/senders") {
      assert.equal(options.method, "GET");
      return Response.json({ senders: [{ email: sender, active: true }] });
    }
    assert.equal(url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(options.method, "POST");
    sent.push(JSON.parse(options.body));
    return Response.json({ messageId: "test-id" }, { status: 201 });
  });
  const service = await mailer("brevo");
  assert.equal(await service.isAccountMailAvailable(), true);
  const verification = `${site}/verify-email#token=verification-test`;
  const reset = `${site}/reset-password#token=reset-test`;
  await service.sendVerificationEmail(recipient, "<Member>", verification);
  await service.sendVerificationEmail(recipient, "<Member>", verification);
  await service.sendPasswordResetEmail(recipient, "<Member>", reset);

  assert.deepEqual(sent.map(message => message.subject), [
    "Verify your email for Settl", "Verify your email for Settl", "Reset your Settl password",
  ]);
  for (const [message, link] of sent.map((message, index) => [message, index === 2 ? reset : verification])) {
    assert.deepEqual(message.sender, { email: sender, name: "Settl test" });
    assert.deepEqual(message.to, [{ email: recipient }]);
    assert.ok(message.textContent.includes(link));
    assert.ok(message.htmlContent.includes(`href="${link}"`));
    assert.ok(message.htmlContent.includes("&lt;Member&gt;"));
    assert.ok(message.htmlContent.includes(`src="${site}/settl-email-mark.png"`));
  }
});

test("falls back to Gmail SMTP when Brevo settings are absent", async (t) => {
  delete process.env.BREVO_API_KEY;
  delete process.env.BREVO_SENDER_EMAIL;
  delete process.env.BREVO_SENDER_NAME;
  t.mock.method(globalThis, "fetch", () => assert.fail("Brevo must not be used"));
  const sendMail = t.mock.fn(async () => {});
  t.mock.method(nodemailer, "createTransport", options => {
    assert.equal(options.service, "gmail");
    return { verify: async () => true, sendMail };
  });
  const service = await mailer("smtp");
  assert.equal(await service.isAccountMailAvailable(), true);
  await service.sendVerificationEmail(recipient, "Member", `${site}/verify-email#token=test`);
  assert.equal(sendMail.mock.callCount(), 1);
  assert.equal(sendMail.mock.calls[0].arguments[0].attachments[0].cid, "settl-mark");
});

test("rejects partial Brevo configuration without silently switching providers", async (t) => {
  delete process.env.BREVO_SENDER_EMAIL;
  const smtp = t.mock.method(nodemailer, "createTransport");
  const service = await mailer("partial");
  await assert.rejects(service.sendVerificationEmail(recipient, "", `${site}/verify-email`), { code: "MAIL_CONFIG" });
  assert.equal(smtp.mock.callCount(), 0);
});

test("preflight requires an active configured sender and caches the result", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({
    senders: [{ email: sender, active: false }, { email: "other@example.invalid", active: true }],
  }));
  const service = await mailer("inactive");
  assert.equal(await service.isAccountMailAvailable(), false);
  assert.equal(await service.isAccountMailAvailable(), false);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0].arguments, ["Account email sender check failed."]);
});

test("sanitizes Brevo failures and preserves links if acceptance is uncertain", async (t) => {
  let status = 400;
  t.mock.method(globalThis, "fetch", async () => Response.json(
    { message: "fake-brevo-key token=provider-response" }, { status },
  ));
  const service = await mailer("failure");
  for (const [httpStatus, retryable, rejected] of [[400, false, true], [429, true, true], [503, true, false]]) {
    status = httpStatus;
    await assert.rejects(service.sendVerificationEmail(recipient, "", `${site}/verify-email`), error => {
      assert.equal(error.message, "Brevo rejected the request.");
      assert.equal(service.isTemporaryMailFailure(error), retryable);
      assert.equal(service.wasAccountEmailRejected(error), rejected);
      return error.status === status;
    });
  }
});

test("bounds requests and treats a timeout as an uncertain delivery", async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", ms => {
    assert.equal(ms, 8_000);
    return controller.signal;
  });
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    assert.equal(signal, controller.signal);
    controller.abort();
    throw signal.reason;
  });
  const service = await mailer("timeout");
  await assert.rejects(service.sendVerificationEmail(recipient, "", `${site}/verify-email`), error => {
    assert.equal(service.wasAccountEmailRejected(error), false);
    assert.equal(service.isTemporaryMailFailure(error), false);
    return error.code === "BREVO_TIMEOUT";
  });
});
