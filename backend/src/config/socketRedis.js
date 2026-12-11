import Redis from "ioredis";
import { createAdapter } from "@socket.io/redis-adapter";

let publisher;
let subscriber;

export const isSocketRedisEnabled = () => Boolean(process.env.REDIS_URL?.trim());

export function socketRedisStatus() {
  if (!isSocketRedisEnabled()) return "not_required";
  return publisher?.status === "ready" && subscriber?.status === "ready" ? "ok" : "unavailable";
}

export async function attachSocketRedis(io) {
  if (!isSocketRedisEnabled()) return;
  publisher = new Redis(process.env.REDIS_URL.trim(), {
    lazyConnect: true,
    connectTimeout: 5_000,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
  });
  subscriber = publisher.duplicate();
  const reportError = (error) => console.error("Socket.IO Redis:", error.message);
  publisher.on("error", reportError);
  subscriber.on("error", reportError);

  try {
    await Promise.all([publisher.connect(), subscriber.connect()]);
    const environment = process.env.SETTL_ENV === "staging" ? "staging" : "production";
    // The adapter publishes without awaiting the result. Drop failed live
    // broadcasts while Redis is down rather than replaying them after recovery.
    const livePublisher = publisher;
    const send = livePublisher.publish.bind(livePublisher);
    livePublisher.publish = async (channel, message) => {
      if (livePublisher.status !== "ready") return 0;
      try {
        return await send(channel, message);
      } catch (error) {
        reportError(error);
        return 0;
      }
    };
    io.adapter(createAdapter(publisher, subscriber, { key: `settl:${environment}:socket.io` }));
    // A ping on the subscriber connection completes after its subscriptions.
    await subscriber.ping();
  } catch (error) {
    closeSocketRedis();
    throw error;
  }
}

export function closeSocketRedis() {
  publisher?.disconnect();
  subscriber?.disconnect();
  publisher = undefined;
  subscriber = undefined;
}
