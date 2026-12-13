import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import nodemailer from "nodemailer";

const escapeHtml = (value) =>
  String(value).replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  })[character]);

function buildAccountEmail(name, actionUrl, { path, subject, heading, description, action, expiry, ignore }) {
  const greeting = `Hi ${name?.trim() || "there"},`;
  const url = new URL(actionUrl);
  const expectedOrigin = new URL(process.env.FRONTEND_URL || "http://localhost:5173").origin;
  const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== expectedOrigin || url.pathname !== path || url.username || url.password ||
      (url.protocol !== "https:" && !localHttp)) {
    throw new Error("Invalid Settl account email URL");
  }
  const safeUrl = escapeHtml(url.href);

  const text = [greeting, description, `${action}: ${url.href}`, expiry, ignore].join("\n\n");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background:#edf6f1;font-family:Arial,sans-serif;color:#172e29;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#edf6f1">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:520px;">
          <tr>
            <td bgcolor="#104a46" style="padding:24px;border-radius:16px 16px 0 0;color:#f2faf4;">
              <table role="presentation" cellspacing="0" cellpadding="0"><tr>
                <td width="50"><img src="cid:settl-mark" width="38" height="38" alt="" style="display:block;border:0;"></td>
                <td style="font-size:30px;font-weight:bold;letter-spacing:-2px;color:#ffffff;">settl<span style="color:#86e6b8;">.</span></td>
              </tr></table>
              <h1 style="margin:32px 0 0;font-size:32px;line-height:1.16;letter-spacing:-1px;color:#ffffff;">${heading}</h1>
            </td>
          </tr>
          <tr>
            <td bgcolor="#ffffff" style="padding:28px;border:1px solid #dbe6dd;border-top:0;border-radius:0 0 16px 16px;font-size:16px;line-height:1.55;">
              <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
              <p style="margin:0 0 20px;">${description}</p>
              <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                <tr><td bgcolor="#086a55" style="border-radius:24px;">
                  <a href="${safeUrl}" style="display:inline-block;padding:13px 22px;line-height:20px;color:#ffffff;font-weight:bold;text-decoration:none;">${action}</a>
                </td></tr>
              </table>
              <p style="margin:14px 0 0;color:#536862;font-size:14px;">${expiry}</p>
            </td>
          </tr>
          <tr><td style="padding:16px 24px 0;color:#536862;font-size:13px;line-height:1.55;">${ignore}</td></tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}

export function buildVerificationEmail(name, url) {
  return buildAccountEmail(name, url, {
    path: "/verify-email", subject: "Verify your email for Settl", heading: "Verify your email address",
    description: "Verify that this email belongs to you to enable shared groups, payments, and account recovery.",
    action: "Verify my email", expiry: "This link expires in 48 hours.",
    ignore: "If you didn’t create a Settl account, you can ignore this email.",
  });
}

export const PASSWORD_RESET_MINUTES = 30;

export async function sendPasswordResetEmail(email, name, url) {
  const message = buildAccountEmail(name, url, {
    path: "/reset-password", subject: "Reset your Settl password", heading: "Reset your password",
    description: "Use the link below to choose a new password for your Settl account.",
    action: "Reset my password", expiry: `This link expires in ${PASSWORD_RESET_MINUTES} minutes and can be used once.`,
    ignore: "If you didn’t request a password reset, you can ignore this email.",
  });
  for (const retryDelay of [1_000, 3_000, null]) {
    try {
      return await sendAccountEmail(email, message);
    } catch (error) {
      if (!isTemporaryMailFailure(error) || retryDelay === null) throw error;
      await delay(retryDelay);
    }
  }
}

export function sendVerificationEmail(email, name, url) {
  return sendAccountEmail(email, buildVerificationEmail(name, url));
}

function createBrevoTransport(apiKey, email, name) {
  async function request(path, payload) {
    const signal = AbortSignal.timeout(8_000);
    let response;
    try {
      response = await fetch(`https://api.brevo.com/v3/${path}`, {
        method: payload ? "POST" : "GET",
        headers: { "api-key": apiKey, "Content-Type": "application/json" },
        body: payload ? JSON.stringify(payload) : undefined,
        redirect: "error",
        signal,
      });
    } catch {
      // Delivery is uncertain after a network failure. Keep any issued link valid.
      throw Object.assign(new Error("Brevo request failed."), {
        code: signal.aborted ? "BREVO_TIMEOUT" : "BREVO_NETWORK",
      });
    }
    if (!response.ok || payload) await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      throw Object.assign(new Error("Brevo rejected the request."), {
        code: "BREVO_HTTP", status: response.status,
      });
    }
    return response;
  }

  return {
    async verify() {
      const response = await request("senders");
      const { senders } = await response.json().catch(() => ({}));
      if (!Array.isArray(senders) || !senders.some(sender =>
        sender.active === true && sender.email?.toLowerCase() === email.toLowerCase())) {
        throw new Error("Brevo sender is unavailable.");
      }
    },
    async send(to, { subject, text, html }) {
      const logo = new URL("/settl-email-mark.png", process.env.FRONTEND_URL || "http://localhost:5173");
      await request("smtp/email", {
        sender: { email, name },
        to: [{ email: to }],
        subject,
        textContent: text,
        htmlContent: html.replace('src="cid:settl-mark"', `src="${escapeHtml(logo.href)}"`),
      });
    },
  };
}

function createAccountMailTransport() {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  const brevoSender = process.env.BREVO_SENDER_EMAIL?.trim();
  const brevoName = process.env.BREVO_SENDER_NAME?.trim();
  if (apiKey || brevoSender || brevoName) {
    if (!apiKey || !brevoSender) {
      throw Object.assign(new Error("Brevo sender configuration is incomplete."), { code: "MAIL_CONFIG" });
    }
    return createBrevoTransport(apiKey, brevoSender, brevoName || "Settl");
  }
  const smtpHost = process.env.SMTP_HOST?.trim();
  const sender = (smtpHost ? process.env.MAIL_FROM : process.env.GMAIL_USER)?.trim();
  const user = smtpHost ? process.env.SMTP_USER : sender;
  const pass = smtpHost ? process.env.SMTP_PASSWORD : process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "");
  const port = Number(process.env.SMTP_PORT || 587);
  if (!sender || !user || !pass || (smtpHost && ![465, 587, 2525].includes(port))) {
    throw Object.assign(new Error("Account email sender configuration is incomplete."), { code: "MAIL_CONFIG" });
  }
  const transporter = nodemailer.createTransport({
    ...(smtpHost ? { host: smtpHost, port, secure: port === 465, requireTLS: true } : { service: "gmail" }),
    auth: { user, pass },
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 12_000,
  });
  return {
    verify: () => transporter.verify(),
    send: (to, message) => transporter.sendMail({
      from: { name: "Settl", address: sender },
      to,
      attachments: [{
        filename: "settl-mark.png",
        path: fileURLToPath(new URL("./settl-mark.png", import.meta.url)),
        cid: "settl-mark",
        contentDisposition: "inline",
      }],
      ...message,
    }),
  };
}

const failedToConnect = error => error?.command === "CONN"
  && ["ECONNECTION", "ETIMEDOUT", "EDNS", "ESOCKET"].includes(error.code);

export const isTemporaryMailFailure = error => (error?.responseCode >= 400 && error.responseCode < 500)
  || (error?.code === "BREVO_HTTP" && (error.status === 429 || error.status >= 500))
  || failedToConnect(error);

export function wasAccountEmailRejected(error) {
  return (error?.responseCode >= 400 && error.responseCode < 600) || failedToConnect(error)
    || (error?.code === "BREVO_HTTP" && error.status >= 400 && error.status < 500 && error.status !== 408)
    || ["EAUTH", "MAIL_CONFIG"].includes(error?.code);
}

let senderCheck;
let senderCheckExpiresAt = 0;

// Only check sender health here. This result must never depend on the recipient.
export function isAccountMailAvailable() {
  if (senderCheck && Date.now() < senderCheckExpiresAt) return senderCheck;
  senderCheckExpiresAt = Infinity;
  senderCheck = (async () => {
    try {
      await createAccountMailTransport().verify();
      return true;
    } catch {
      console.warn("Account email sender check failed.");
      return false;
    }
  })().then(available => {
    senderCheckExpiresAt = Date.now() + (available ? 60_000 : 15_000);
    return available;
  });
  return senderCheck;
}

async function sendAccountEmail(toEmail, message) {
  if (process.env.NODE_ENV === "test" && /@(?:example|test)\.com$/i.test(toEmail)) return;
  await createAccountMailTransport().send(toEmail, message);
}
