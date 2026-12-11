import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import mongoose from "mongoose";
import request from "supertest";

import app from "../src/app.js";
import { configureProduction } from "../src/config/production.js";

describe("Production startup configuration", () => {
  const secret = "test-only-production-secret-at-least-32-bytes";
  const origin = "https://settl.example.com";

  it("fails before attempting to connect to MongoDB if a production setting is invalid", () => {
    const cwd = mkdtempSync(join(tmpdir(), "settl-startup-"));
    const entry = fileURLToPath(new URL("../server.js", import.meta.url));
    try {
      for (const [JWT_SECRET, FRONTEND_URL, expected] of [
        ["", origin, /JWT_SECRET must be configured/],
        ["too-short", origin, /JWT_SECRET must be configured/],
        [secret, "", /FRONTEND_URL must be a valid HTTPS origin/],
        [secret, "http://settl.example.com", /FRONTEND_URL must be a non-loopback HTTPS origin/],
        [secret, "https://localhost:5173", /FRONTEND_URL must be a non-loopback HTTPS origin/],
        [secret, "https://settl.example.com/path?key=fixture", /FRONTEND_URL must be a non-loopback HTTPS origin/],
      ]) {
        const result = spawnSync(process.execPath, [entry], {
          cwd, encoding: "utf8", timeout: 6_000,
          env: { ...process.env, NODE_ENV: "production", SETTL_ENV: "", JWT_SECRET, FRONTEND_URL, MONGO_URI: "invalid-test-uri" },
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1);
        assert.match(result.stderr, expected);
        assert.doesNotMatch(result.stderr, /test-only-production-secret|key=fixture|invalid-test-uri/);
        assert.doesNotMatch(result.stdout, /MongoDB connected|Server running/);
      }
    } finally {
      rmdirSync(cwd);
    }
  });

  it("normalizes the HTTPS origin and leaves local staging configuration intact", () => {
    const env = { NODE_ENV: "production", JWT_SECRET: secret, FRONTEND_URL: origin + "/" };
    configureProduction(env);
    assert.equal(env.FRONTEND_URL, origin);
    const local = { NODE_ENV: "production", SETTL_ENV: "staging", FRONTEND_URL: "http://127.0.0.1:5174" };
    assert.doesNotThrow(() => configureProduction(local));
    assert.equal(local.FRONTEND_URL, "http://127.0.0.1:5174");
  });
});

describe("Express proxy configuration", () => {
  it("trusts exactly the Render reverse-proxy hop", () => {
    assert.equal(app.get("trust proxy"), 1);
  });

  it("resolves the visitor IP from the forwarded header behind one proxy", async () => {
    const proxyApp = express();
    proxyApp.set("trust proxy", app.get("trust proxy"));
    proxyApp.get("/ip", (req, res) => res.json({ ip: req.ip }));

    const response = await request(proxyApp)
      .get("/ip")
      .set("X-Forwarded-For", "198.51.100.42");

    assert.equal(response.status, 200);
    assert.equal(response.body.ip, "198.51.100.42");
  });
});

it("reports the backend unavailable when MongoDB is disconnected", async () => {
  const response = await request(app).get("/health");
  assert.equal(response.status, 503);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.body.status, "unavailable");
  assert.equal(response.body.checks.mongodb, "unavailable");
});

it("reports the backend unavailable when a connected MongoDB stops responding", async (t) => {
  const connection = mongoose.connection;
  const ping = t.mock.fn((_command, { signal }) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const originalDb = connection.db;
  Object.defineProperty(connection, "readyState", { configurable: true, value: 1 });
  connection.db = { command: ping };
  t.after(() => {
    delete connection.readyState;
    connection.db = originalDb;
  });

  const response = await request(app).get("/health").timeout({ deadline: 2_500 });
  assert.equal(response.status, 503);
  assert.equal(response.body.checks.mongodb, "unavailable");
  assert.equal(ping.mock.callCount(), 1);
});
