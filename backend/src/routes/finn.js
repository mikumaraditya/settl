import { randomUUID } from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { createRateLimitStore, RateLimitUnavailableError } from "../config/rateLimitStore.js";
import protect from "../middleware/auth.js";
import { FinnConversation, FinnProfile } from "../models/Finn.js";
import { finnConfigured, generateFinnReply, MAX_ANSWER } from "../services/finn/gemini.js";
import { hasOnly, includesCredential, normalizeDetails, normalizeGoals } from "../services/finn/profile.js";
import { runFinnTool, toolDeclarations } from "../services/finn/tools.js";
import { finnReferenceLinks, prepareFinnKnowledge } from "../services/finn/knowledge/retrieval.js";
import { finnSafetyReply } from "../services/finn/safety.js";

const maxConversations = 20;
const maxTurns = 30;
const maxQuestion = 1500;
const maxTitle = 62;
const historyLimit = 5;
const timeout = 35_000;
const validId = id => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
const defaultProfile = { memory: false, ledger: false, revision: 0, details: {}, goals: [] };
const safeProfile = ({ memory, ledger, revision, details = {}, goals = [] }) => ({ memory, ledger, revision, details, goals });
const turnForClient = ({ requestId, question, answer, sourceIds }) => ({
  requestId, question, answer, ...(sourceIds?.length && { references: finnReferenceLinks(sourceIds) }),
});
const listItem = ({ _id, title, updatedAt }) => ({ id: _id, title, updatedAt });
const query = req => ({ _id: req.params.id, user: req.user.id });
const missing = res => res.status(404).json({ message: "Conversation not found." });
const bad = (res, message) => res.status(400).json({ message });
const availableConversation = () => ({
  $or: [{ active: { $exists: false } }, { "active.expiresAt": { $lte: new Date() } }],
});

function conversationTitle(question) {
  const text = question.replace(/\s+/g, " ");
  if (text.length <= 55) return text;
  const start = text.slice(0, 54).replace(/[\uD800-\uDBFF]$/, "");
  const lastSpace = start.lastIndexOf(" ");
  return (lastSpace >= 30 ? start.slice(0, lastSpace) : start) + "…";
}

function rateLimiter(namespace, windowMs, limit, perAccount = true) {
  return rateLimit({
    windowMs, limit, standardHeaders: "draft-7", legacyHeaders: false,
    ...(perAccount && { keyGenerator: req => req.user.id }),
    message: { message: "Finn’s usage limit was reached. Please try again later." },
    store: createRateLimitStore(namespace),
  });
}

function stream(response) {
  response.set({ "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no", "Cache-Control": "no-store, no-transform" });
  response.flushHeaders();
  return (event, value) => {
    if (!response.destroyed && !response.writableEnded) response.write("event: " + event + "\ndata: " + JSON.stringify(value) + "\n\n");
  };
}

function historyContents(turns, question) {
  // Earlier reads from the saved profile or ledger are never replayed to Gemini.
  const recent = turns.filter(turn => !turn.privateContext)
    .flatMap(turn => [{ role: "user", parts: [{ text: turn.question }] },
      { role: "model", parts: [{ text: turn.answer.slice(0, 1000) }] }]);
  return [...recent, { role: "user", parts: [{ text: question }] }];
}

export function createFinnRouter({ configured = finnConfigured, generate = generateFinnReply } = {}) {
  const router = Router();
  const guard = handler => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof RateLimitUnavailableError) return next(error);
      if (res.headersSent) return res.end();
      res.status(503).json({ message: "Finn is temporarily unavailable. Please try again." });
    }
  };
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); }, protect);
  router.get("/", guard(async (req, res) => {
    const [profile, conversations] = await Promise.all([
      FinnProfile.findById(req.user.id).lean(),
      FinnConversation.find({ user: req.user.id }).select("title updatedAt").sort({ updatedAt: -1 }).limit(maxConversations).lean(),
    ]);
    res.json({ configured: configured(), profile: safeProfile(profile || defaultProfile), conversations: conversations.map(listItem) });
  }));

  router.put("/profile", guard(async (req, res) => {
    const body = req.body;
    if (!hasOnly(body, ["memory", "ledger", "revision", "details", "goals"])
      || typeof body.memory !== "boolean" || typeof body.ledger !== "boolean"
      || !Number.isSafeInteger(body.revision) || body.revision < 0) return bad(res, "Check the privacy settings and try again.");
    if (body.ledger && !req.sessionAccount.isEmailVerified) return res.status(403).json({ message: "Verify your email before connecting your Settl records." });
    const details = normalizeDetails(body.details ?? {});
    const goals = normalizeGoals(body.goals ?? []);
    if (!details || !goals) return bad(res, "Check the amounts and goals. Leave credentials out of Finn.");
    let updated;
    try {
      updated = await FinnProfile.findOneAndUpdate({ _id: req.user.id, revision: body.revision }, {
        $set: { memory: body.memory, ledger: body.ledger, details: body.memory ? details : {}, goals: body.memory ? goals : [] },
        $inc: { revision: 1 },
      }, { upsert: body.revision === 0, returnDocument: "after" }).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    if (!updated) return res.status(409).json({ message: "Your Finn profile changed in another tab. Reopen settings before saving." });
    res.json(safeProfile(updated));
  }));

  router.post("/conversations", rateLimiter("finn-create", 60_000, 12), guard(async (req, res) => {
    if (!configured()) return res.status(503).json({ message: "Finn chat is not configured yet." });
    if (await FinnConversation.countDocuments({ user: req.user.id }) >= maxConversations) {
      return res.status(409).json({ message: "You have 20 conversations. Delete one before starting another." });
    }
    const conversation = await FinnConversation.create({ _id: randomUUID(), user: req.user.id });
    res.status(201).json(listItem(conversation));
  }));
  router.delete("/conversations", guard(async (req, res) => {
    await FinnConversation.deleteMany({ user: req.user.id });
    res.sendStatus(204);
  }));
  router.get("/conversations/:id", guard(async (req, res) => {
    if (!validId(req.params.id)) return missing(res);
    const conversation = await FinnConversation.findOne(query(req)).select("title updatedAt turns").lean();
    if (!conversation) return missing(res);
    res.json({ ...listItem(conversation), turns: conversation.turns.map(turnForClient) });
  }));
  router.patch("/conversations/:id", guard(async (req, res) => {
    if (!validId(req.params.id)) return missing(res);
    const title = typeof req.body?.title === "string" ? req.body.title.trim().replace(/\s+/g, " ") : "";
    if (!hasOnly(req.body, ["title"]) || !title || title.length > maxTitle || includesCredential(title) || /\p{Cc}/u.test(title)) {
      return bad(res, "Enter a title up to 62 characters. Leave credentials out of Finn.");
    }
    const identity = query(req);
    const updated = await FinnConversation.findOneAndUpdate({ ...identity, ...availableConversation() }, {
      $set: { title, titleCustomized: true },
    }, { returnDocument: "after", timestamps: false }).select("title updatedAt").lean();
    if (updated) return res.json(listItem(updated));
    if (!await FinnConversation.exists(identity)) return missing(res);
    res.status(409).json({ message: "Wait for Finn to finish replying before renaming this chat." });
  }));
  router.delete("/conversations/:id", guard(async (req, res) => {
    if (!validId(req.params.id)) return missing(res);
    const result = await FinnConversation.deleteOne(query(req));
    if (!result.deletedCount) return missing(res);
    res.sendStatus(204);
  }));

  router.post("/conversations/:id/stream", rateLimiter("finn-ip", 60_000, 50, false),
    rateLimiter("finn-chat", 24 * 60 * 60_000, 20), guard(async (req, res) => {
      const { message, requestId, useSettl } = req.body ?? {};
      if (!validId(req.params.id)) return missing(res);
      if (!hasOnly(req.body, ["message", "requestId", "useSettl"]) || !validId(requestId) || typeof useSettl !== "boolean"
        || typeof message !== "string" || !message.trim() || message.trim().length > maxQuestion) {
        return bad(res, "Enter a message from 1 to 1,500 characters.");
      }
      const question = message.trim();
      if (includesCredential(question)) return bad(res, "Remove passwords, OTPs, PINs and full card numbers before sending this message.");
      const identity = query(req);
      const existing = await FinnConversation.findOne(identity).select("title updatedAt turns").lean();
      if (!existing) return missing(res);
      const saved = existing.turns.find(turn => turn.requestId === requestId);
      if (saved) {
        if (saved.question !== question) return res.status(409).json({ message: "Start a new request to send a different message." });
        stream(res)("done", { turn: turnForClient(saved), conversation: listItem(existing) });
        return res.end();
      }
      if (!configured()) return res.status(503).json({ message: "Finn chat is not configured yet." });
      if (existing.turns.length >= maxTurns) return res.status(409).json({ message: "This conversation is full. Start a new one to keep chatting." });
      const profile = await FinnProfile.findById(req.user.id).select("ledger memory revision").lean() || defaultProfile;
      const ledger = useSettl && Boolean(req.sessionAccount.isEmailVerified && profile.ledger);
      const memory = profile.memory;
      if (useSettl && !ledger) return res.status(403).json({ message: "Verify your email and connect Settl records in Finn’s privacy settings first." });

      const token = randomUUID();
      const locked = await FinnConversation.findOneAndUpdate({
        ...identity, "turns.requestId": { $ne: requestId },
        ["turns." + (maxTurns - 1)]: { $exists: false },
        ...availableConversation(),
      }, {
        $set: { active: { requestId, token, expiresAt: new Date(Date.now() + timeout + 10_000) } },
      }, { returnDocument: "after", timestamps: false })
        .select("titleCustomized").slice("turns", -historyLimit).lean();
      if (!locked) return res.status(409).json({ message: "Finn is already replying in this conversation. Wait a moment and retry." });

      const output = stream(res);
      const abort = new AbortController();
      let timedOut = false;
      const deadline = setTimeout(() => { timedOut = true; abort.abort(); }, timeout);
      const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(": keepalive\n\n"); }, 10_000);
      res.once("close", () => abort.abort());
      if (res.destroyed) abort.abort();
      let privateContext = false;
      let proposal;
      try {
        const knowledge = prepareFinnKnowledge(question, locked.turns.at(-1)?.privateContext ? "" : locked.turns.at(-1)?.question);
        const safetyReply = finnSafetyReply(question);
        if (safetyReply && !abort.signal.aborted) output("delta", { text: safetyReply });
        const answer = safetyReply || await generate({
          contents: historyContents(locked.turns, question),
          tools: toolDeclarations({ memory, ledger, topicIds: knowledge.topicIds }),
          knowledge: knowledge.instruction,
          onDelta: text => { if (!abort.signal.aborted) output("delta", { text }); },
          signal: abort.signal,
          callTool: async (name, args) => {
            abort.signal.throwIfAborted();
            if (!await FinnConversation.exists({ ...identity, "active.token": token })) throw new Error("Conversation closed");
            return runFinnTool(name, args, {
              id: req.user.id, verified: req.sessionAccount.isEmailVerified, memory, ledger,
              markPrivate: () => { privateContext = true; },
              propose: (change, revision) => {
                if (proposal) return false;
                proposal = { ...change, revision };
                return true;
              },
            });
          },
        });
        abort.signal.throwIfAborted();
        if (typeof answer !== "string" || !answer.trim() || includesCredential(answer)) throw new Error("Unusable response");
        if (privateContext && !await FinnProfile.exists({ _id: req.user.id, revision: profile.revision })) {
          throw new Error("Privacy settings changed");
        }
        const turn = { requestId, question, answer: answer.slice(0, MAX_ANSWER), privateContext,
          ...(knowledge.sourceIds.length && { sourceIds: knowledge.sourceIds }) };
        const updated = await FinnConversation.findOneAndUpdate({ ...identity, "active.token": token }, {
          $push: { turns: turn },
          $unset: { active: 1 },
          ...(!locked.turns.length && !locked.titleCustomized && { $set: { title: conversationTitle(question) } }),
        }, { returnDocument: "after" }).select("title updatedAt").lean();
        if (updated) output("done", { conversation: listItem(updated), turn: turnForClient(turn), ...(proposal && { proposal }) });
        else output("error", { message: "This conversation was removed. Start a new one to keep chatting." });
      } catch (error) {
        if (!abort.signal.aborted || timedOut) {
          const quota = error.status === 429 || error.statusCode === 429;
          output("error", { message: quota ? "Finn has reached its AI provider limit. Try again later."
            : timedOut ? "Finn took too long to reply. You can retry."
              : "Finn couldn’t finish this reply. You can retry." });
        }
      } finally {
        clearTimeout(deadline);
        clearInterval(heartbeat);
        await FinnConversation.updateOne({ ...identity, "active.token": token }, { $unset: { active: 1 } }, { timestamps: false })
          .catch(() => {});
        res.end();
      }
    }));
  return router;
}
