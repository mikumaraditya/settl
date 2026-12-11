import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import AccountEmailJob from "../models/AccountEmailJob.js";
import User from "../models/User.js";
import {
  PASSWORD_RESET_MINUTES, isTemporaryMailFailure, sendPasswordResetEmail,
  sendVerificationEmail, wasAccountEmailRejected,
} from "../utils/emailService.js";

const cooldownMs = 60_000;
const retryDelays = [15_000, 60_000, 300_000];
const leaseMs = 120_000;
const jobToken = job => createHmac("sha256", process.env.JWT_SECRET)
  .update(`settl:account-email:${job.kind}:${job.id}`).digest("hex");
const canRetryMail = (err, job) => Boolean(job && retryDelays[job.attempts - 1] && isTemporaryMailFailure(err));
class AccountEmailDeliveryError extends Error {
  constructor(cause) { super("Account email delivery failed.", { cause }); }
}

export const hashResetToken = token => createHash("sha256").update(token).digest("hex");
export const resetFields = { passwordResetTokenHash: 1, passwordResetExpiresAt: 1, passwordResetRequestedAt: 1, passwordResetLinks: 1 };

function accountLink(path, token) {
  const url = new URL(path, process.env.FRONTEND_URL || "http://localhost:5173");
  url.hash = new URLSearchParams({ token }).toString();
  return url.href;
}

export async function enqueueAccountEmail(kind, email, account) {
  const now = new Date();
  const identity = { kind, email };
  await AccountEmailJob.deleteOne({ ...identity, expiresAt: { $lte: now } });
  try {
    await AccountEmailJob.updateOne(identity, { $setOnInsert: {
      ...identity, requestedAt: now, availableAt: now,
      expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
      ...(account && { accountId: account._id, sessionVersion: account.sessionVersion ?? 0 }),
    } }, { upsert: true, writeConcern: { w: "majority" } });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

export async function sendSetupLink(email, job) {
  const now = new Date();
  const requestedAt = job?.requestedAt ?? now;
  const user = await User.findOneAndUpdate({
    email,
    isEmailVerified: false,
    $or: [
      { emailVerificationRequestedAt: { $exists: false } },
      { emailVerificationRequestedAt: { $lte: new Date(requestedAt.getTime() - cooldownMs) } },
      ...(job ? [{ emailVerificationRequestedAt: requestedAt }] : []),
    ],
  }, { $set: { emailVerificationRequestedAt: requestedAt } }, { returnDocument: "after" });
  if (!user) return false;
  const previousToken = user.emailVerificationToken;
  const previousExpiry = user.emailVerificationExpires;
  if (previousToken && previousExpiry > now) {
    try {
      await sendVerificationEmail(user.email, "", accountLink("/verify-email", previousToken));
    } catch (error) {
      throw new AccountEmailDeliveryError(error);
    }
    return true;
  }

  const token = job ? jobToken(job) : randomBytes(32).toString("hex");
  const request = { _id: user._id, isEmailVerified: false, emailVerificationRequestedAt: requestedAt };
  const result = await User.updateOne(request, { $set: {
    emailVerificationToken: token,
    emailVerificationExpires: new Date(now.getTime() + 48 * 60 * 60_000),
  } });
  if (!result.matchedCount) return false;

  try {
    await sendVerificationEmail(user.email, "", accountLink("/verify-email", token));
  } catch (error) {
    if (wasAccountEmailRejected(error) && !canRetryMail(error, job)) {
      await User.updateOne({ ...request, emailVerificationToken: token }, { $set: {
        emailVerificationToken: previousToken,
        emailVerificationExpires: previousExpiry,
      } });
    }
    throw new AccountEmailDeliveryError(error);
  }
  return true;
}

async function sendResetLink(job) {
  if (!job.accountId) return;
  const token = jobToken(job);
  const hash = hashResetToken(token);
  const now = new Date();
  const account = {
    _id: job.accountId, email: job.email, isEmailVerified: true,
    sessionVersion: job.sessionVersion === 0 ? { $in: [0, null] } : job.sessionVersion,
  };
  let user = await User.findOne({
    ...account, passwordResetLinks: { $elemMatch: { hash, expiresAt: { $gt: now } } },
  }).select("name email +passwordResetLinks");
  if (!user) {
    user = await User.findOneAndUpdate({
      ...account, "passwordResetLinks.hash": { $ne: hash },
      $or: [
        { passwordResetRequestedAt: { $exists: false } },
        { passwordResetRequestedAt: { $lte: new Date(now.getTime() - cooldownMs) } },
      ],
    }, [{
      $set: {
        passwordResetRequestedAt: now,
        passwordResetLinks: {
          $concatArrays: [
            { $filter: { input: { $ifNull: ["$passwordResetLinks", []] }, as: "link", cond: { $gt: ["$$link.expiresAt", now] } } },
            [{ hash, requestedAt: now, expiresAt: new Date(now.getTime() + PASSWORD_RESET_MINUTES * 60_000) }],
          ],
        },
      },
    }], { updatePipeline: true, returnDocument: "after" }).select("name email +passwordResetLinks");
  }
  if (!user) return;
  const issued = user.passwordResetLinks.find(link => link.hash === hash);

  try {
    await sendPasswordResetEmail(user.email, user.name, accountLink("/reset-password", token));
  } catch (error) {
    if (wasAccountEmailRejected(error) && !canRetryMail(error, job)) {
      await User.updateOne({ _id: user._id }, { $pull: { passwordResetLinks: { hash } } });
    }
    throw new AccountEmailDeliveryError(error);
  }
  // A password change or a later successful reset may have removed this candidate.
  await User.updateOne({ ...account, "passwordResetLinks.hash": hash }, {
    $pull: { passwordResetLinks: { requestedAt: { $lt: issued.requestedAt } } },
    $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
  });
}

export async function processAccountEmailJob() {
  const now = new Date();
  const lease = randomUUID();
  const job = await AccountEmailJob.findOneAndUpdate({
    availableAt: { $lte: now }, expiresAt: { $gt: now },
  }, {
    $set: { lease, availableAt: new Date(now.getTime() + leaseMs) },
    $inc: { attempts: 1 },
  }, { sort: { availableAt: 1 }, returnDocument: "after" });
  if (!job) return false;
  const claim = { _id: job._id, lease };
  try {
    if (job.kind === "setup") await sendSetupLink(job.email, job);
    else await sendResetLink(job);
  } catch (error) {
    // Database failures are retriable. A definite permanent rejection or an
    // uncertain SMTP outcome can be retried by requesting another email.
    const retryDelay = retryDelays[job.attempts - 1];
    if (retryDelay && (!(error instanceof AccountEmailDeliveryError) || isTemporaryMailFailure(error.cause))) {
      await AccountEmailJob.updateOne(claim, {
        $set: { availableAt: new Date(Date.now() + retryDelay) }, $unset: { lease: 1 },
      });
      return true;
    }
    console.warn(`Could not complete an account ${job.kind} email job.`);
  }
  await AccountEmailJob.deleteOne(claim);
  return true;
}

export function startAccountEmailWorker() {
  let running;
  const poll = () => {
    if (running) return;
    running = processAccountEmailJob()
      .catch(() => console.error("Could not process the account email queue."))
      .finally(() => { running = null; });
  };
  const timer = setInterval(poll, 2_000);
  timer.unref();
  poll();
  return () => {
    clearInterval(timer);
    return running;
  };
}
