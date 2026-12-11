import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, connect } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import {
  closeRateLimitRedis,
  connectRateLimitRedis,
  createRateLimitStore,
  isRedisRateLimitEnabled,
} from "../src/config/rateLimitStore.js";

describe("Shared Redis rate-limit store", { skip: !isRedisRateLimitEnabled() }, () => {
  before(async () => {
    await connectRateLimitRedis();
  });

  after(async () => {
    await closeRateLimitRedis();
  });

  it("shares one client's limit across independent application instances", async () => {
    const namespace = `integration-${process.pid}-${randomUUID()}`;
    const createAppInstance = () => {
      const app = express();
      app.set("trust proxy", 1);
      app.use(rateLimit({
        windowMs: 60_000,
        limit: 1,
        standardHeaders: false,
        legacyHeaders: false,
        store: createRateLimitStore(namespace),
      }));
      app.get("/limited", (_req, res) => res.status(200).json({ ok: true }));
      return app;
    };

    const instanceA = createAppInstance();
    const instanceB = createAppInstance();
    const clientIp = "198.51.100.42";

    const first = await request(instanceA)
      .get("/limited")
      .set("X-Forwarded-For", clientIp);
    const second = await request(instanceB)
      .get("/limited")
      .set("X-Forwarded-For", clientIp);

    assert.equal(first.status, 200);
    assert.equal(second.status, 429);
  });

  it("returns a retryable 503 on stalled Redis replies, then resumes enforcing the rate limit", {
    timeout: 20_000,
  }, async t => {
    const upstream = new URL(process.env.REDIS_URL);
    if (upstream.protocol !== "redis:" || !["127.0.0.1", "localhost"].includes(upstream.hostname)) {
      t.skip("The outage test uses a local plaintext Redis relay.");
      return;
    }
    const sockets = new Set();
    const proxy = createServer(inbound => {
      const outbound = connect({ host: upstream.hostname, port: Number(upstream.port || 6379) });
      sockets.add(outbound);
      inbound.pipe(outbound).pipe(inbound);
      inbound.on("error", () => outbound.destroy());
      outbound.on("error", () => inbound.destroy());
      inbound.on("close", () => outbound.destroy());
      outbound.on("close", () => { sockets.delete(outbound); inbound.destroy(); });
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const viaRelay = new URL(upstream);
    viaRelay.hostname = "127.0.0.1";
    viaRelay.port = String(proxy.address().port);
    const appUrl = new URL("../src/app.js", import.meta.url);
    const redisConfigUrl = new URL("../src/config/rateLimitStore.js", import.meta.url);
    const backend = spawn(process.execPath, ["--input-type=module", "-e", `
      import app from ${JSON.stringify(appUrl.href)};
      import { connectRateLimitRedis } from ${JSON.stringify(redisConfigUrl.href)};
      await connectRateLimitRedis();
      const server = app.listen(0, "127.0.0.1", () => process.send(server.address().port));
    `], { env: { ...process.env, REDIS_URL: viaRelay.href }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(backend, "exit");
    t.after(async () => {
      backend.kill();
      for (const socket of sockets) socket.destroy();
      proxy.close();
      await exited;
    });
    const port = await Promise.race([
      once(backend, "message").then(([value]) => value),
      exited.then(([code]) => { throw new Error(`Test backend exited with status ${code}`); }),
    ]);
    const address = `2001:db8:${randomUUID().slice(0, 4)}:a00::1`;
    const hit = () => request(`http://127.0.0.1:${port}`).post("/api/auth/google")
      .set("X-Forwarded-For", address).send({});

    await hit().expect(400);
    for (const socket of sockets) socket.pause();
    const start = performance.now();
    const unavailable = await hit().timeout({ deadline: 2_500 }).expect(503);
    assert.match(unavailable.body.message, /try again/i);
    assert.match(unavailable.headers["retry-after"], /^\d+$/);
    assert.ok(performance.now() - start < 2_500);
    for (const socket of sockets) socket.resume();
    await delay(100);
    await hit().expect(400);

    // A Redis reply held past the deadline may still have incremented the
    // count. Once Redis recovers, the original shared limit still applies.
    const responses = [];
    for (let index = 0; index < 10; index++) responses.push((await hit()).status);
    assert.deepEqual(responses, [...Array(7).fill(400), ...Array(3).fill(429)]);
  });
});
