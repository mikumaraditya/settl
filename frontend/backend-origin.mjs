const currentProductionBackend = "https://settl-backend-0wtq.onrender.com";

export function deploymentBackend(env, staging = env.VERCEL_ENV !== "production") {
  const configured = staging ? env.SETTL_STAGING_BACKEND_URL : env.VITE_API_URL || currentProductionBackend;
  if (!configured) throw new Error("SETTL_STAGING_BACKEND_URL is required for staging and preview builds.");
  const target = new URL(configured);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  if (target.username || target.password || target.pathname !== "/" || target.search || target.hash ||
      (target.protocol !== "https:" && !(target.protocol === "http:" && loopback && !env.VERCEL_ENV))) {
    throw new Error("The Settl backend URL must be an origin using HTTPS outside local development.");
  }
  if (staging && (target.hostname === new URL(currentProductionBackend).hostname ||
      (env.VITE_API_URL && target.origin === new URL(env.VITE_API_URL).origin))) {
    throw new Error("Staging must use a different backend from production.");
  }
  return target.origin;
}
