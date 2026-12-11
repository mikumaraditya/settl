import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { OAuth2Client } from "google-auth-library";
import rateLimit from "express-rate-limit";
import User from "../models/User.js";
import RevokedSession from "../models/RevokedSession.js";
import { isAccountMailAvailable } from "../utils/emailService.js";
import { enqueueAccountEmail, hashResetToken, resetFields, sendSetupLink } from "../services/accountEmail.js";
import protect from "../middleware/auth.js";
import requireVerified from "../middleware/requireVerified.js";
import { createRateLimitStore } from "../config/rateLimitStore.js";
import { disconnectRevokedSessions, disconnectSession } from "../socket.js";
import { createSocketTicket } from "../utils/socketTicket.js";
import { getSessionToken, readSession } from "../utils/session.js";
import { activateVerifiedGroupInvitations } from "./groups.js";

const router = express.Router();
const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  store: createRateLimitStore("auth-login"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many login attempts. Please try again in 15 minutes." },
});

const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  store: createRateLimitStore("auth-register"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many registration attempts. Please try again later." },
});

const resendVerificationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  store: createRateLimitStore("auth-resend-verification"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many verification emails requested. Please try again later." },
});

const googleSignInLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  store: createRateLimitStore("auth-google-signin"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many Google sign-in attempts. Please try again in 15 minutes." },
});

const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  store: createRateLimitStore("auth-password-reset"),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many password reset attempts. Try again in 15 minutes." },
});

const frontendHost = new URL(process.env.FRONTEND_URL || "http://localhost:5173").hostname;
const isProduction = process.env.NODE_ENV === "production" ||
  !["localhost", "127.0.0.1", "[::1]"].includes(frontendHost);

const generateToken = (id, sessionVersion = 0, pendingGoogleSubject) => {
  return jwt.sign({ id, sessionVersion, pendingGoogleSubject }, process.env.JWT_SECRET, { expiresIn: "8h", jwtid: crypto.randomUUID() });
};

const remainingSessionMs = ({ iat, exp }) => Math.max(0, Math.min(exp, iat + 8 * 3600) * 1000 - Date.now());

const tokenCookieOptions = {
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? "none" : "lax",
};
const sendTokenCookie = (res, token) => res.cookie("token", token, tokenCookieOptions);
const sessionProfile = (account, claims) => ({
  _id: account._id, name: account.name, email: account.email, upiId: account.upiId,
  isEmailVerified: account.isEmailVerified, googleLinked: Boolean(account.googleSubject),
  sessionRemainingMs: remainingSessionMs(claims),
});

function signInResponse(res, account, pendingGoogleSubject, status = 200) {
  const token = generateToken(account._id, account.sessionVersion, pendingGoogleSubject);
  sendTokenCookie(res, token);
  return res.status(status).json(sessionProfile(account, jwt.decode(token)));
}

// RESTORE SESSION — GET /api/auth/me
// This endpoint intentionally allows unverified users to retrieve their own
// account status so the frontend can show the email-verification prompt.
router.get("/me", protect, (req, res) => {
  return res.json(sessionProfile(req.sessionAccount, req.user));
});

router.post("/socket-ticket", protect, requireVerified, (req, res) => {
  const ticket = createSocketTicket(req.user);
  return res.json({ ticket });
});

const validEmail = email => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const validPassword = password => typeof password === "string" && Buffer.byteLength(password) <= 72 &&
  /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/.test(password);
const passwordMessage = "Use 8 or more characters, with uppercase and lowercase letters, a number, and a symbol. The maximum is 72 bytes.";
const upiPattern = /^[a-zA-Z0-9.\-_]{3,50}@(oksbi|paytm|ybl|barodampay|okaxis|okhdfcbank|okicici|okbizaxis|ibl|axl|upi|apl|rapl|yapl|sbi|hdfcbank|icici|axisbank|yesbank|pnb|cnrb|indianbank|iob|unionbank|uboi|idfcbank|federal|kotak|kmbl|boi|uco|cbin|centralbank|dbs|hsbc|sc|citi|postbank|ippb|airtel|airtelmail|jio|cred|slice|sliceaxis|fi|jupiter|waaxis|wasbi|waicici|wahdfc|bob)$/i;

const resetRequestAccepted = "Reset request received. If a Settl account matches that email, look for a reset link.";

router.post("/forgot-password", passwordResetLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: "Enter a valid email address." });
  }

  if (!await isAccountMailAvailable()) {
    return res.status(503).set("Retry-After", "15").json({
      message: "Password reset email is temporarily unavailable. Try again in a moment.",
    });
  }

  try {
    const account = await User.findOne({ email, isEmailVerified: true }).select("sessionVersion").lean();
    await enqueueAccountEmail("reset", email, account);
    return res.status(202).json({ message: resetRequestAccepted });
  } catch {
    console.error("Could not enqueue a password reset email.");
    return res.status(503).json({ message: "Password reset email is temporarily unavailable. Try again in a moment." });
  }
});

router.post("/reset-password", passwordResetLimiter, async (req, res) => {
  const { token, newPassword } = req.body || {};
  const invalidLink = {
    code: "RESET_LINK_INVALID",
    message: "This reset link has expired or was already used. Request a new link.",
  };
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return res.status(400).json(invalidLink);
  if (!validPassword(newPassword)) return res.status(400).json({ message: passwordMessage });

  try {
    const hash = hashResetToken(token);
    const match = now => ({
      isEmailVerified: true,
      $or: [
        { passwordResetTokenHash: hash, passwordResetExpiresAt: { $gt: now } },
        { passwordResetLinks: { $elemMatch: { hash, expiresAt: { $gt: now } } } },
      ],
    });
    if (!await User.exists(match(new Date()))) return res.status(400).json(invalidLink);
    const password = await bcrypt.hash(newPassword, 10);
    const user = await User.findOneAndUpdate(match(new Date()), {
      $set: { password },
      $unset: resetFields,
      $inc: { sessionVersion: 1 },
    }, { returnDocument: "after" }).select("sessionVersion");
    if (!user) return res.status(400).json(invalidLink);
    disconnectRevokedSessions(String(user._id), user.sessionVersion);
    return res.json({ message: "Password reset. Sign in with your new password." });
  } catch {
    console.error("Could not complete a password reset.");
    return res.status(500).json({ message: "Could not reset the password. Please try again." });
  }
});

// Password registration starts a private session. The setup-link path also
// supports earlier unverified accounts and verification from another device.
router.post("/register", registrationLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!validEmail(email)) return res.status(400).json({ message: "Enter a valid email address." });
  if (req.body?.mode === "password") {
    const { password } = req.body;
    if (!validPassword(password)) return res.status(400).json({ message: passwordMessage });
    try {
      const account = await User.create({
        name: "Settl member", email, password: await bcrypt.hash(password, 10), isEmailVerified: false,
      });
      return signInResponse(res, account, undefined, 201);
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({
        code: "ACCOUNT_EXISTS",
        message: "An account already uses this email. Sign in or request an account setup link.",
      });
      return res.status(500).json({ message: "Could not create your account. Please try again." });
    }
  }
  if (!await isAccountMailAvailable()) {
    return res.status(503).set("Retry-After", "15").json({
      message: "Account setup email is temporarily unavailable. Try again in a moment.",
    });
  }
  try {
    await User.updateOne({ email }, {
      $setOnInsert: { name: "Settl member", isEmailVerified: false },
    }, { upsert: true });
  } catch (error) {
    if (error?.code !== 11000) {
      console.error("Could not start account setup:", error.message);
      return res.status(500).json({ message: "Could not start account setup. Please try again." });
    }
  }
  try {
    await enqueueAccountEmail("setup", email);
    return res.status(202).json({ message: "If this address can be used, look for a link to finish setting up Settl." });
  } catch {
    console.error("Could not enqueue an account setup email.");
    return res.status(503).json({ message: "Account setup email is temporarily unavailable. Try again in a moment." });
  }
});

// LOGIN
router.post("/login", loginLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const { password } = req.body || {};
  if (!validEmail(email) || typeof password !== "string" || !password) {
    return res.status(400).json({ message: "Invalid email or password" });
  }

  try {
    const user = await User.findOne({ email }).select("+googleSubject");
    if (!user) {
      return res.status(400).json({ message: "Invalid email or password" });
    }

    const isMatch = Boolean(user.password) && await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Invalid email or password" });
    }

    return signInResponse(res, user);
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// GOOGLE SIGN-IN
router.post("/google", googleSignInLimiter, async (req, res) => {
  const { token, password } = req.body || {};

  if (typeof token !== "string" || !token) {
    return res.status(400).json({ message: "Google ID token is required" });
  }

  if (!process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID === "1013725458908-mockclient.apps.googleusercontent.com") {
    console.error("GOOGLE_CLIENT_ID is not configured in backend environment variables");
    return res.status(500).json({ message: "Google Sign-In is not configured on the server" });
  }

  try {
    const ticket = await client.verifyIdToken({
      idToken: token,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const { sub, name, hd, email_verified: emailVerified } = payload || {};
    const email = typeof payload?.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!validEmail(email)) {
      return res.status(400).json({ message: "Email not provided by Google account" });
    }
    if (typeof sub !== "string" || !sub || sub.length > 255) {
      return res.status(400).json({ message: "Google did not provide a valid account ID." });
    }
    if (emailVerified !== true) {
      return res.status(403).json({ message: "Verify your email with Google before signing in to Settl." });
    }

    const googleAccount = { googleSubject: sub };
    const findBySubject = () => User.findOne(googleAccount).select("+googleSubject");
    const findByEmail = () => User.findOne({ email }).select("+googleSubject +provisionalGoogleSubject");
    let user = await findBySubject() || await findByEmail();

    if (!user) {
      const googleOwnsAddress = email.endsWith("@gmail.com") || (typeof hd === "string" && Boolean(hd.trim()));
      try {
        user = await User.create({
          name: (typeof name === "string" && name.trim().slice(0, 80)) || email.split("@")[0],
          email,
          isEmailVerified: googleOwnsAddress,
          ...(googleOwnsAddress && {
            ...googleAccount, password: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10),
          }),
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
        user = await findBySubject() || await findByEmail();
        if (!user) throw error;
      }
    }

    if (user.googleSubject && user.googleSubject !== sub) {
      return res.status(409).json({ message: "This Settl account is already linked to a different Google account." });
    }
    if (!user.googleSubject && (user.isEmailVerified || user.password)) {
      if (password === undefined) {
        return res.json({ linkRequired: true, email: user.email });
      }
      if (typeof password !== "string" || !user.password || !await bcrypt.compare(password, user.password)) {
        return res.status(400).json({ message: "The Settl password is incorrect. Try again or reset it." });
      }
      if (user.isEmailVerified) {
        const linked = await User.findOneAndUpdate({
          _id: user._id, isEmailVerified: true, googleSubject: { $exists: false }, password: user.password,
        }, { $set: googleAccount }, { returnDocument: "after" }).select("+googleSubject");
        if (!linked) return res.status(409).json({ message: "Your account changed. Start Google sign-in again." });
        user = linked;
      }
    }

    if (!user.isEmailVerified) {
      const provisional = await User.findOneAndUpdate({
        _id: user._id, isEmailVerified: false, sessionVersion: user.sessionVersion ?? { $in: [0, null] },
        password: user.password ?? null,
        $or: [{ provisionalGoogleSubject: { $exists: false } }, { provisionalGoogleSubject: sub }],
      }, { $set: { provisionalGoogleSubject: sub } }, { returnDocument: "after" }).select("+googleSubject");
      if (!provisional) return res.status(409).json({ message: "Sign in to Settl or verify this email to continue." });
      user = provisional;
    }
    return signInResponse(res, user, user.isEmailVerified ? undefined : sub);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: "This Google account is already linked. Start Google sign-in again." });
    }
    console.error("Google authentication error:", error);
    res.status(401).json({ message: "Google token verification failed" });
  }
});


router.post("/link-google", googleSignInLimiter, protect, requireVerified, async (req, res) => {
  const token = req.body?.token;
  if (typeof token !== "string" || !token || !process.env.GOOGLE_CLIENT_ID) {
    return res.status(400).json({ message: "Google sign-in is unavailable or its credential is missing." });
  }
  try {
    const ticket = await client.verifyIdToken({ idToken: token, audience: process.env.GOOGLE_CLIENT_ID });
    const { sub, email, email_verified: verified } = ticket.getPayload() || {};
    if (verified !== true || typeof sub !== "string" || !sub || sub.length > 255 ||
        typeof email !== "string" || email.trim().toLowerCase() !== req.sessionAccount.email) {
      return res.status(400).json({ message: "Choose the Google account with the same verified email as your Settl account." });
    }
    const account = await User.findOneAndUpdate({
      _id: req.user.id, isEmailVerified: true,
      sessionVersion: req.sessionAccount.sessionVersion ?? { $in: [0, null] },
      $or: [{ googleSubject: { $exists: false } }, { googleSubject: sub }],
    }, { $set: { googleSubject: sub } }, { returnDocument: "after" }).select("+googleSubject");
    if (!account) return res.status(409).json({ message: "This account or session changed. Sign in again and retry." });
    return res.json(sessionProfile(account, req.user));
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: "This Google account is already linked to Settl." });
    return res.status(401).json({ message: "Google identity could not be verified. Try again." });
  }
});

router.post("/verify-email", passwordResetLimiter, async (req, res) => {
  const { token, password } = req.body || {};
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const upiId = typeof req.body?.upiId === "string" ? req.body.upiId.trim() : "";
  const invalidLink = { code: "VERIFICATION_LINK_INVALID", message: "This setup link has expired or was already used." };
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return res.status(400).json(invalidLink);
  if (name.length > 80) return res.status(400).json({ message: "Enter a name of up to 80 characters." });
  if (upiId && !upiPattern.test(upiId)) return res.status(400).json({ message: "Enter a valid UPI ID, such as yourname@oksbi." });
  if (password !== undefined && !validPassword(password)) return res.status(400).json({ message: passwordMessage });

  try {
    const match = { isEmailVerified: false, emailVerificationToken: token, emailVerificationExpires: { $gt: new Date() } };
    const account = await User.findOne(match).select("name password sessionVersion +googleSubject +provisionalGoogleSubject").lean();
    if (!account) return res.status(400).json(invalidLink);
    let session;
    try { session = readSession(getSessionToken(req)); } catch { /* The email link also works on another device. */ }
    const sameAccount = session?.id === String(account._id) &&
      (session.sessionVersion ?? 0) === (account.sessionVersion ?? 0) &&
      !await RevokedSession.exists({ _id: session.sessionId });
    if (!sameAccount && password === undefined) {
      return res.status(409).json({ code: "VERIFICATION_SETUP_REQUIRED", message: "Sign in or choose a new password to verify this email." });
    }
    const hash = password !== undefined ? await bcrypt.hash(password, 10) :
      account.password || await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10);
    match.emailVerificationExpires.$gt = new Date();
    match.sessionVersion = account.sessionVersion ?? { $in: [0, null] };
    const completeSetup = {
      $set: { ...(name && { name }), ...(upiId && { upiId }), password: hash, isEmailVerified: true },
      $unset: {
        emailVerificationToken: 1, emailVerificationExpires: 1, emailVerificationRequestedAt: 1,
        provisionalGoogleSubject: 1, ...resetFields,
      },
      $inc: { sessionVersion: 1 },
    };
    const pendingSubject = sameAccount && session.pendingGoogleSubject;
    const completingGoogleSetup = !account.googleSubject && pendingSubject &&
      pendingSubject === account.provisionalGoogleSubject;
    let user;
    if (completingGoogleSetup) {
      try {
        user = await User.findOneAndUpdate({ ...match, googleSubject: { $exists: false } }, {
          ...completeSetup, $set: { ...completeSetup.$set, googleSubject: pendingSubject },
        }, { returnDocument: "after" }).select("+googleSubject");
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    user ??= await User.findOneAndUpdate(match, completeSetup, { returnDocument: "after" }).select("+googleSubject");
    if (!user) return res.status(400).json(invalidLink);

    disconnectRevokedSessions(user.id, user.sessionVersion);
    await activateVerifiedGroupInvitations(user.id);
    return signInResponse(res, user);
  } catch (error) {
    console.error("Could not finish account setup:", error.message);
    return res.status(500).json({ message: "Could not finish account setup. Please try again." });
  }
});

// UPDATE PROFILE — PUT /api/auth/profile (protected)
router.put("/profile", protect, async (req, res) => {
  try {
    const { name, upiId } = req.body;

    if ((upiId !== undefined && typeof upiId !== "string") ||
        (name !== undefined && (typeof name !== "string" || !name.trim() || name.trim().length > 80))) {
      return res.status(400).json({ message: "Check your profile details and try again." });
    }

    if (upiId && upiId.trim()) {
      const upiRegex = /^[a-zA-Z0-9.\-_]{3,50}@(oksbi|paytm|ybl|barodampay|okaxis|okhdfcbank|okicici|okbizaxis|ibl|axl|upi|apl|rapl|yapl|sbi|hdfcbank|icici|axisbank|yesbank|pnb|cnrb|indianbank|iob|unionbank|uboi|idfcbank|federal|kotak|kmbl|boi|uco|cbin|centralbank|dbs|hsbc|sc|citi|postbank|ippb|airtel|airtelmail|jio|cred|slice|sliceaxis|fi|jupiter|waaxis|wasbi|waicici|wahdfc|bob)$/i;
      if (!upiRegex.test(upiId.trim())) {
        return res.status(400).json({ message: "Invalid UPI ID format. Should be like name@handle with a valid bank handle." });
      }
    }

    const user = await User.findById(req.user.id).select("+googleSubject");

    if (!user) return res.status(404).json({ message: "User not found" });

    if (name  !== undefined) user.name  = name.trim();
    if (upiId !== undefined) user.upiId = upiId.trim();

    await user.save();

    res.json(sessionProfile(user, req.user));
  } catch (error) {
    console.error("Update profile error:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// CHANGE PASSWORD — PUT /api/auth/change-password (protected)
router.put("/change-password", protect, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};

    if (typeof currentPassword !== "string" || !currentPassword || !newPassword)
      return res.status(400).json({ message: "Both current and new password are required" });

    if (!validPassword(newPassword)) return res.status(400).json({ message: passwordMessage });

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const isMatch = Boolean(user.password) && await bcrypt.compare(currentPassword, user.password);
    if (!isMatch)
      return res.status(400).json({ message: "Current password is incorrect" });

    const currentVersion = req.sessionAccount.sessionVersion ?? 0;
    const password = await bcrypt.hash(newPassword, 10);
    // Commit the new hash and invalidate every previously issued session together.
    const updated = await User.updateOne({
      _id: user._id,
      password: user.password,
      sessionVersion: currentVersion === 0 ? { $in: [0, null] } : currentVersion,
    }, { $set: { password, sessionVersion: currentVersion + 1 }, $unset: resetFields });
    if (!updated.modifiedCount) {
      return res.status(409).json({ message: "Your password or session changed. Sign in again and retry." });
    }
    disconnectRevokedSessions(req.user.id, currentVersion + 1);
    res.clearCookie("token", tokenCookieOptions);
    res.json({ message: "Password changed successfully" });
  } catch (error) {
    console.error("Change password error:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});


// RESEND VERIFICATION EMAIL — POST /api/auth/resend-verification (protected)
router.post("/resend-verification", protect, resendVerificationLimiter, async (req, res) => {
  if (req.sessionAccount.isEmailVerified) return res.status(400).json({ message: "Email is already verified" });

  try {
    if (!await sendSetupLink(req.sessionAccount.email)) {
      return res.status(429).json({ message: "Wait a minute before requesting another setup email." });
    }
    return res.json({ message: "Account setup email requested." });
  } catch {
    return res.status(503).json({ message: "Could not confirm the setup email was sent. You can still use an earlier link if it has not expired or been used. Try again in a minute." });
  }
});

// LOGOUT — POST /api/auth/logout
router.post("/logout", async (req, res) => {
  let session;
  try {
    const token = getSessionToken(req);
    if (token) session = readSession(token);
  } catch {
    // An expired or invalid cookie has no active session to revoke.
  }
  if (session) {
    try {
      await RevokedSession.updateOne({ _id: session.sessionId }, {
        $setOnInsert: { expiresAt: new Date(session.sessionEndsAt * 1000) },
      }, { upsert: true });
    } catch (error) {
      if (error?.code !== 11000) {
        console.error("Could not revoke session:", error.message);
        return res.status(503).json({ message: "Could not sign out. Please try again." });
      }
    }
    disconnectSession(session.sessionId);
  }
  res.clearCookie("token", tokenCookieOptions);
  res.json({ message: "Logged out successfully" });
});

export default router;
