import { mongo } from "mongoose";

export function configureStaging(env) {
  const mongoUri = env.STAGING_MONGO_URI?.trim();
  let database;
  try {
    if (mongoUri) database = new mongo.MongoClient(mongoUri).options.dbName;
  } catch {
    throw new Error("STAGING_MONGO_URI is invalid.");
  }
  if (!database?.endsWith("_staging")) {
    throw new Error("STAGING_MONGO_URI must name a database ending in _staging.");
  }
  if (!env.STAGING_JWT_SECRET?.trim()) throw new Error("STAGING_JWT_SECRET is required.");
  if (!env.STAGING_FRONTEND_URL?.trim()) throw new Error("STAGING_FRONTEND_URL is required.");
  const frontend = new URL(env.STAGING_FRONTEND_URL);
  if (frontend.protocol !== "https:" &&
      (frontend.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(frontend.hostname))) {
    throw new Error("STAGING_FRONTEND_URL must use HTTPS outside localhost.");
  }
  env.MONGO_URI = mongoUri;
  env.SETTL_ENV = "staging";
  env.JWT_SECRET = `staging:${env.STAGING_JWT_SECRET}`;
  env.FRONTEND_URL = frontend.origin;
  env.REDIS_URL = env.STAGING_REDIS_URL || "";
  env.RATE_LIMIT_STORE = env.REDIS_URL ? "redis" : "memory";
}
