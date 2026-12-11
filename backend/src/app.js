import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";

import authRoutes from "./routes/auth.js";
import expenseRoutes from "./routes/expenses.js";
import groupRoutes from "./routes/groups.js";
import settlementRoutes from "./routes/settlements.js";
import messageRoutes from "./routes/messages.js";
import notificationRoutes from "./routes/notifications.js";
import { createFinnRouter } from "./routes/finn.js";
import { isTrustedBrowserOrigin, protectBrowserWrite } from "./middleware/browserRequest.js";
import { checkRateLimitRedis, RateLimitUnavailableError } from "./config/rateLimitStore.js";
import { socketRedisStatus } from "./config/socketRedis.js";

const app = express();

// Render places one trusted reverse proxy in front of each public web service.
// Trust only that hop so req.ip uses the visitor address from X-Forwarded-For.
// Do not use "true": trusting every hop would allow caller-supplied IP spoofing.
app.set("trust proxy", 1);

app.use(
  cors({
    origin: (origin, callback) => callback(null, isTrustedBrowserOrigin(origin)),
    credentials: true,
  }),
);
app.use(cookieParser());
app.use("/api", protectBrowserWrite);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

app.use("/api/auth", authRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/groups", groupRoutes);
app.use("/api/settlements", settlementRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/finn", createFinnRouter());

const healthTimeoutMs = 1_000;

async function checkMongoDB() {
  if (mongoose.connection.readyState !== 1) return "unavailable";
  try {
    const result = await mongoose.connection.db.command(
      { ping: 1 },
      { signal: AbortSignal.timeout(healthTimeoutMs) },
    );
    return result.ok === 1 ? "ok" : "unavailable";
  } catch {
    return "unavailable";
  }
}

app.get("/health", async (_req, res) => {
  const [mongodb, redis] = await Promise.all([
    checkMongoDB(),
    checkRateLimitRedis(healthTimeoutMs),
  ]);
  const socketRedis = socketRedisStatus();
  const ready = mongodb === "ok" && redis !== "unavailable" && socketRedis !== "unavailable";
  res.status(ready ? 200 : 503).set("Cache-Control", "no-store").json({
    status: ready ? "ok" : "unavailable",
    message: ready ? "Settl Backend is running" : "Settl Backend is waiting for a required service",
    checks: { mongodb, redis, socketRedis },
    timestamp: new Date().toISOString(),
  });
});

app.use((req, res) => {
  res.status(404).json({ message: "Route not found" });
});

app.use((err, req, res, _next) => {
  if (err instanceof RateLimitUnavailableError) {
    return res.status(503).set({ "Retry-After": "2", "Cache-Control": "no-store" }).json({ message: err.message });
  }
  const status = err.status || 500;
  if (/^\/api\/finn(?:\/|$)/i.test(req.path)) {
    // A JSON parser error can contain the original chat text.
    return res.status(status).set("Cache-Control", "no-store").json({
      message: status < 500 ? "Finn could not read this request." : "Finn is temporarily unavailable.",
    });
  }
  console.error("Global error caught:", err.stack || err);
  const message = status >= 500 ? "Internal server error" : (err.message || "Something went wrong");
  res.status(status).json({ message });
});

export default app;
