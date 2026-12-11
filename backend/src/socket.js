import { Server } from "socket.io";
import mongoose from "mongoose";
import Group from "./models/Group.js";
import User from "./models/User.js";
import RevokedSession from "./models/RevokedSession.js";
import { isTrustedBrowserOrigin } from "./middleware/browserRequest.js";
import { readSocketTicket } from "./utils/socketTicket.js";
import { isSocketRedisEnabled } from "./config/socketRedis.js";

let io;
const memberRoom = (groupId, userId) => `group:${groupId}:member:${userId}`;
const sessionRevocationEvent = "settl_session_version_changed";

export async function emitToGroupMembers(groupId, event, payload) {
  if (!io) return;
  try {
    const group = await Group.findOne({ _id: groupId, isDeleting: { $ne: true } }).select("members.user").lean();
    const rooms = group?.members.map(({ user }) => memberRoom(group._id, user));
    if (rooms?.length) io.to(rooms).emit(event, payload);
  } catch (error) {
    console.error("Could not send group update:", error.message);
  }
}

export function revokeGroupMemberAccess(groupId, userId) {
  io?.in(`user:${userId}`).socketsLeave([String(groupId), memberRoom(groupId, userId)]);
}

function disconnectOlderLocalSessions(server, userId, sessionVersion) {
  for (const socketId of server.sockets.adapter.rooms.get(`user:${userId}`) || []) {
    const socket = server.sockets.sockets.get(socketId);
    if (socket && socket.data.sessionVersion < sessionVersion) socket.disconnect(true);
  }
}

export function disconnectRevokedSessions(userId, sessionVersion) {
  if (!io) return;
  disconnectOlderLocalSessions(io, userId, sessionVersion);
  if (isSocketRedisEnabled()) {
    try {
      io.serverSideEmit(sessionRevocationEvent, userId, sessionVersion);
    } catch (error) {
      console.warn("Could not broadcast session revocation:", error.message);
    }
  }
}

export function disconnectSession(sessionId) {
  io?.in(`session:${sessionId}`).disconnectSockets(true);
}

const initSocket = (server) => {
  const socketServer = new Server(server, {
    // A WebSocket stays on the same instance without relying on proxy affinity.
    transports: isSocketRedisEnabled() ? ["websocket"] : ["polling", "websocket"],
    cors: {
      origin: (origin, callback) => callback(null, isTrustedBrowserOrigin(origin)),
      methods: ["GET", "POST"],
    },
    allowRequest: (req, callback) => callback(null,
      req.headers.origin === undefined || isTrustedBrowserOrigin(req.headers.origin)),
  });
  io = socketServer;
  socketServer.on(sessionRevocationEvent, (userId, version) => {
    if (typeof userId === "string" && mongoose.isObjectIdOrHexString(userId) && Number.isSafeInteger(version)) {
      disconnectOlderLocalSessions(socketServer, userId, version);
    }
  });

  socketServer.use(async (socket, next) => {
    try {
      // Sign-in cookies belong to the frontend host. Use a separate ticket
      // from the authenticated API for the connection to the realtime host.
      const claims = readSocketTicket(socket.handshake.auth?.ticket);
      const userId = claims.id;
      if (!mongoose.isObjectIdOrHexString(userId) || typeof claims.sessionId !== "string" ||
          !Number.isSafeInteger(claims.sessionEndsAt) ||
          claims.sessionEndsAt * 1000 <= Date.now()) throw new Error("Session expired");
      socket.data.expiresAt = claims.sessionEndsAt * 1000;
      const [user, revoked] = await Promise.all([
        User.findById(userId).select("isEmailVerified sessionVersion").lean(),
        RevokedSession.exists({ _id: claims.sessionId }),
      ]);
      const sessionVersion = claims.sessionVersion ?? 0;
      if (!user?.isEmailVerified || revoked || (user.sessionVersion ?? 0) !== sessionVersion) {
        throw new Error("Session is no longer valid");
      }
      socket.data.userId = userId;
      socket.data.sessionVersion = sessionVersion;
      socket.data.sessionId = claims.sessionId;
      next();
    } catch {
      next(new Error("Unauthorized"));
    }
  });

  socketServer.on("connection", (socket) => {
    const expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(0, socket.data.expiresAt - Date.now()));
    socket.once("disconnect", () => clearTimeout(expiryTimer));
    console.log("User connected:", socket.id);

    // Private user room used for personal financial notifications.
    socket.join([`user:${socket.data.userId}`, `session:${socket.data.sessionId}`]);
    // Cover a revocation that commits while the handshake is joining its rooms.
    Promise.all([
      RevokedSession.exists({ _id: socket.data.sessionId }),
      User.findById(socket.data.userId).select("isEmailVerified sessionVersion").lean(),
    ]).then(([revoked, account]) => {
      if (revoked || !account?.isEmailVerified || (account.sessionVersion ?? 0) !== socket.data.sessionVersion) {
        socket.disconnect(true);
      }
    }).catch(() => socket.disconnect(true));

    // user joins a group room
    socket.on("join_group", async (groupId) => {
      if (typeof groupId !== "string" || !mongoose.isObjectIdOrHexString(groupId)) return;
      const id = groupId.toLowerCase();
      try {
        const isMember = await Group.exists({ _id: id, "members.user": socket.data.userId, isDeleting: { $ne: true } });
        if (socket.connected && isMember) {
          await socket.join([id, memberRoom(id, socket.data.userId)]);
          socket.emit("group_joined", id);
        }
      } catch (error) {
        console.error("Could not join group updates:", error.message);
      }
    });

    // user leaves a group room
    socket.on("leave_group", (groupId) => {
      if (typeof groupId !== "string" || !mongoose.isObjectIdOrHexString(groupId)) return;
      const id = groupId.toLowerCase();
      socket.leave(id);
      socket.leave(memberRoom(id, socket.data.userId));
    });

    socket.on("disconnect", () => {
      console.log("User disconnected:", socket.id);
    });
  });

  // Reconcile sessions even if a cross-instance revocation broadcast was missed.
  let checking = false;
  const sessionCheck = setInterval(async () => {
    if (checking || !socketServer.sockets.sockets.size) return;
    checking = true;
    const sockets = [...socketServer.sockets.sockets.values()];
    try {
      const ids = [...new Set(sockets.map(socket => socket.data.userId))];
      const sessionIds = [...new Set(sockets.map(socket => socket.data.sessionId))];
      const [users, revoked] = await Promise.all([
        User.find({ _id: { $in: ids } }).select("sessionVersion isEmailVerified").lean(),
        RevokedSession.find({ _id: { $in: sessionIds } }).select("_id").lean(),
      ]);
      const revokedIds = new Set(revoked.map(session => session._id));
      const accounts = new Map(users.map(user => [String(user._id), user]));
      for (const socket of sockets) {
        const account = accounts.get(socket.data.userId);
        if (!account?.isEmailVerified || revokedIds.has(socket.data.sessionId) ||
            (account.sessionVersion ?? 0) !== socket.data.sessionVersion) {
          socket.disconnect(true);
        }
      }
    } catch (error) {
      console.warn("Could not check active socket sessions:", error.message);
    } finally {
      checking = false;
    }
  }, 15_000);
  sessionCheck.unref();
  server.once("close", () => clearInterval(sessionCheck));
  return socketServer;
};

const getIO = () => {
  if (!io) throw new Error("Socket not initialized");
  return io;
};

export { initSocket, getIO };
