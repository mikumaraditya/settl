const readOnlyMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export function isTrustedBrowserOrigin(origin) {
  const frontend = process.env.FRONTEND_URL || "http://localhost:5173";
  try {
    return origin === new URL(frontend).origin;
  } catch {
    return false;
  }
}

export function protectBrowserWrite(req, res, next) {
  if (readOnlyMethods.has(req.method)) return next();

  const origin = req.get("Origin");
  const browserRequest = origin !== undefined || req.get("Sec-Fetch-Site") !== undefined || Boolean(req.cookies?.token);
  if ((origin !== undefined && !isTrustedBrowserOrigin(origin)) ||
      (browserRequest && req.get("X-Settl-Request") !== "1")) {
    return res.status(403).json({ message: "This request did not come from the Settl app." });
  }
  return next();
}
