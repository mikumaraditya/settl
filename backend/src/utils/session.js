import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

export function getSessionToken(req) {
  const bearer = /^Bearer (\S+)$/i.exec(req.get("Authorization") || "")?.[1];
  return bearer || req.cookies?.token;
}

export function readSession(token) {
  const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"], maxAge: "8h" });
  const sessionEndsAt = Math.min(claims.exp ?? Infinity, claims.iat + 8 * 3600);
  if (claims.aud !== undefined || !mongoose.isObjectIdOrHexString(claims.id)) throw new Error("Invalid session");
  // Sessions issued before jti support are keyed by a hash, without storing credentials.
  const sessionId = claims.jti || createHash("sha256").update(token).digest("hex");
  return { ...claims, sessionId, sessionEndsAt };
}
