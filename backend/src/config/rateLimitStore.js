import { createClient } from "@redis/client";
import { RedisStore } from "rate-limit-redis";

const redisUrl = process.env.REDIS_URL?.trim();
const useMemoryStore = process.env.RATE_LIMIT_STORE === "memory";
const redisEnabled = Boolean(redisUrl) && !useMemoryStore;
const rateLimitDeadlineMs = 1_000;

export class RateLimitUnavailableError extends Error {
  constructor() {
    super("Rate limiting is temporarily unavailable. Please try again shortly.");
    this.name = "RateLimitUnavailableError";
  }
}

let redisClient;
let connectionPromise;
let healthPing;

/**
 * Use one Redis connection for all rate-limit stores in this process.
 * Every middleware gets its own RedisStore instance and namespace, while
 * instances of the application share the same namespace through REDIS_URL.
 */
function getRedisClient() {
  if (!redisEnabled) return null;

  if (!redisClient) {
    redisClient = createClient({
      url: redisUrl,
      disableOfflineQueue: true,
      // Sent commands cannot be withdrawn if Redis stops replying.
      commandsQueueMaxLength: 1024,
    });
    redisClient.on("error", (error) => {
      console.error("Redis rate-limit connection error:", error.message);
    });
  }

  return redisClient;
}

/**
 * Connect before accepting requests so a configured Redis outage fails
 * startup instead of silently falling back to per-process rate limits.
 */
export async function connectRateLimitRedis() {
  if (!redisEnabled) return false;

  const client = getRedisClient();
  if (client.isReady) return true;

  if (!client.isOpen && !connectionPromise) {
    const connecting = client.connect().finally(() => {
      if (connectionPromise === connecting) connectionPromise = undefined;
    });
    connectionPromise = connecting;
  }

  if (connectionPromise) await connectionPromise;

  if (!client.isReady) {
    throw new Error("Redis rate-limit store did not become ready.");
  }

  return true;
}

function withRateLimitDeadline(operation) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RateLimitUnavailableError());
    }, rateLimitDeadlineMs);
  });
  return Promise.race([operation(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

async function sendRedisCommand(args, signal) {
  const client = getRedisClient();
  if (!client.isReady && (!client.isOpen || connectionPromise)) await connectRateLimitRedis();
  signal.throwIfAborted();
  if (!client.isReady) throw new RateLimitUnavailableError();
  return client.sendCommand(args, { signal });
}

class DeadlineRedisStore extends RedisStore {
  async increment(key) {
    try {
      return await super.increment(key);
    } catch {
      // Fail closed when the shared count cannot be checked.
      throw new RateLimitUnavailableError();
    }
  }

  retryableIncrement(key) {
    return withRateLimitDeadline(async signal => {
      const fullKey = this.prefixKey(key);
      const reloadScript = () => {
        signal.throwIfAborted();
        this.incrementScriptSha = this.loadIncrementScript(fullKey);
        return this.incrementScriptSha;
      };
      const evaluate = sha => sendRedisCommand([
        "EVALSHA", sha, "1", fullKey, this.resetExpiryOnChange ? "1" : "0", String(this.windowMs),
      ], signal);

      const sha = await this.incrementScriptSha.catch(reloadScript);
      try {
        return await evaluate(sha);
      } catch (error) {
        // Retry only when Redis confirms the script did not run. A timeout
        // may have already counted the visit.
        if (!/^NOSCRIPT\b/.test(error.message)) throw error;
        return evaluate(await reloadScript());
      }
    });
  }
}

/**
 * Create a distinct namespace for one limiter.
 * When REDIS_URL is not configured (or RATE_LIMIT_STORE=memory is explicit),
 * express-rate-limit uses its built-in in-memory store.
 */
export function createRateLimitStore(namespace) {
  if (!redisEnabled) return undefined;

  const cleanNamespace = String(namespace || "").trim();
  if (!cleanNamespace) {
    throw new TypeError("A rate-limit Redis namespace is required.");
  }

  return new DeadlineRedisStore({
    prefix: `settl:rate-limit:${cleanNamespace}:`,
    sendCommand: (...args) => withRateLimitDeadline(signal => sendRedisCommand(args, signal)),
  });
}

export function isRedisRateLimitEnabled() {
  return redisEnabled;
}

export async function checkRateLimitRedis(timeoutMs) {
  if (!redisEnabled) return "not_required";
  if (!redisClient?.isReady) return "unavailable";

  // An unresponsive connection can have a ping in flight after the HTTP deadline.
  // Reuse it so repeated probes do not queue more commands on that connection.
  healthPing ??= redisClient.ping()
    .then(reply => reply === "PONG" ? "ok" : "unavailable")
    .catch(() => "unavailable")
    .finally(() => { healthPing = undefined; });

  let timer;
  try {
    return await Promise.race([
      healthPing,
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, "unavailable"); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Close the shared connection in integration tests and graceful shutdown. */
export async function closeRateLimitRedis() {
  if (!redisClient) return;

  const client = redisClient;
  redisClient = undefined;
  connectionPromise = undefined;

  if (client.isOpen) {
    await client.disconnect();
  }
}
