export function configureProduction(env) {
  if (env.NODE_ENV !== "production" || env.SETTL_ENV === "staging") return;

  if (Buffer.byteLength(env.JWT_SECRET?.trim() || "") < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 bytes in production.");
  }

  let frontend;
  try {
    frontend = new URL(env.FRONTEND_URL?.trim() || "");
  } catch {
    throw new Error("FRONTEND_URL must be a valid HTTPS origin in production.");
  }
  const host = frontend.hostname.replace(/\.$/, "");
  if (frontend.protocol !== "https:" || frontend.href !== `${frontend.origin}/` ||
    host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(host) || host === "[::1]") {
    throw new Error("FRONTEND_URL must be a non-loopback HTTPS origin without a path, query, or fragment in production.");
  }
  env.FRONTEND_URL = frontend.origin;
}
