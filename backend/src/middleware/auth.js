import User from "../models/User.js";
import RevokedSession from "../models/RevokedSession.js";
import { getSessionToken, readSession } from "../utils/session.js";

const protect = async (req, res, next) => {
  if (req.sessionAccount) return next();
  const token = getSessionToken(req);

  if (!token) {
    return res.status(401).json({ message: "No token, not authorized" });
  }

  let decoded;
  try {
    decoded = readSession(token);
  } catch {
    return res.status(401).json({ message: "Token invalid" });
  }
  try {
    const [account, revoked] = await Promise.all([
      User.findById(decoded.id).select("sessionVersion name email upiId isEmailVerified +googleSubject").lean(),
      RevokedSession.exists({ _id: decoded.sessionId }),
    ]);
    if (!account || revoked || (account.sessionVersion ?? 0) !== (decoded.sessionVersion ?? 0)) {
      return res.status(401).json({ message: "Session is no longer valid" });
    }
    req.user = decoded;
    req.sessionAccount = account;
    next();
  } catch (error) {
    next(error);
  }
};

export default protect;
