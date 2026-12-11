import dotenv from "dotenv";
import path from "path";
import http from "http";
import { setTimeout as delay } from "node:timers/promises";
import { configureStaging } from "./src/config/staging.js";
import { configureProduction } from "./src/config/production.js";

const staging = process.argv.includes("--staging") || process.env.SETTL_ENV === "staging";
dotenv.config({ path: path.resolve(process.cwd(), staging ? ".env.staging" : ".env") });
try {
  if (staging) configureStaging(process.env);
  configureProduction(process.env);
} catch (error) {
  console.error("Application startup failed:", error.message);
  process.exit(1);
}

// Load the application only after dotenv has populated process.env. The route
// modules create their rate-limit stores during import and must see REDIS_URL.
const [
  { default: app },
  { default: connectDB },
  { initSocket },
  { startSettlementReminderWorker },
  { startAccountEmailWorker },
  { default: AccountEmailJob },
  { default: Notification },
  { default: Message },
  { default: User },
  { default: Settlement },
  { default: PreparedUpiTransfer, removeLegacyPreparedTransferTtl },
  { attachSocketRedis, closeSocketRedis },
  {
    connectRateLimitRedis,
    closeRateLimitRedis,
    isRedisRateLimitEnabled,
  },
] = await Promise.all([
  import("./src/app.js"),
  import("./src/config/db.js"),
  import("./src/socket.js"),
  import("./src/services/settlementReminderWorker.js"),
  import("./src/services/accountEmail.js"),
  import("./src/models/AccountEmailJob.js"),
  import("./src/models/Notification.js"),
  import("./src/models/Message.js"),
  import("./src/models/User.js"),
  import("./src/models/Settlement.js"),
  import("./src/models/PreparedUpiTransfer.js"),
  import("./src/config/socketRedis.js"),
  import("./src/config/rateLimitStore.js"),
]);

const server = http.createServer(app);

const io = initSocket(server);
export { io };

const PORT = process.env.PORT || 5000;
const HOST = process.env.HOST || "0.0.0.0";
let stopAccountEmailWorker;

async function startServer() {
  await connectDB();
  await connectRateLimitRedis();
  await attachSocketRedis(io);

  if (process.env.NODE_ENV === "production" && !isRedisRateLimitEnabled()) {
    console.warn(
      "REDIS_URL is not configured; rate limits are process-local and will not be shared across multiple backend instances.",
    );
  }

  // Ensure unique keys before starting workers or accepting requests.
  await removeLegacyPreparedTransferTtl();
  await Promise.all([Notification, Message, User, Settlement, PreparedUpiTransfer, AccountEmailJob].map(model => model.createIndexes()));
  startSettlementReminderWorker();
  stopAccountEmailWorker = startAccountEmailWorker();

  server.listen(PORT, HOST, () => {
    console.log(`Server running on http://${HOST}:${PORT}`);
  });
}

async function shutdown(signal) {
  console.log(`${signal} received; shutting down Settl server.`);
  const emailWorker = stopAccountEmailWorker?.();
  try {
    await io.close();
    await closeRateLimitRedis();
    if (emailWorker) await Promise.race([emailWorker, delay(5_000, undefined, { ref: false })]);
  } finally {
    closeSocketRedis();
    process.exit(0);
  }
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

startServer().catch((error) => {
  console.error("Application startup failed:", error.message);
  process.exit(1);
});
