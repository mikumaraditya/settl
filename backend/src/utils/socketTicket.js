import jwt from "jsonwebtoken";

const audience = "settl-socket";
const lifetimeSeconds = 60;

export function createSocketTicket(session) {
  const { sessionEndsAt, sessionId } = session;
  const expiresAt = Math.min(sessionEndsAt, Math.floor(Date.now() / 1000) + lifetimeSeconds);
  return jwt.sign({
    id: session.id,
    sessionId,
    sessionVersion: session.sessionVersion ?? 0,
    sessionEndsAt,
    exp: expiresAt,
  }, process.env.JWT_SECRET, { audience, algorithm: "HS256" });
}

export function readSocketTicket(ticket) {
  return jwt.verify(ticket, process.env.JWT_SECRET, { audience, algorithms: ["HS256"] });
}
