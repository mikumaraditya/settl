import process from "node:process";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { deploymentBackend } from "./backend-origin.mjs";

export default defineConfig(({ mode }) => {
  const localStaging = mode === "staging";
  const env = localStaging
    ? { ...loadEnv(mode, process.cwd(), ["SETTL_", "VITE_"]), ...process.env }
    : process.env;
  const deployed = env.VERCEL_ENV || localStaging ? deploymentBackend(env) : "";
  const target = deployed || "http://localhost:5000";
  return {
    plugins: [react(), tailwindcss()],
    define: { "import.meta.env.VITE_DEPLOYMENT_BACKEND_URL": JSON.stringify(deployed) },
    server: {
      host: localStaging ? "127.0.0.1" : "0.0.0.0",
      proxy: {
        "/api": { target, changeOrigin: true, secure: Boolean(deployed) },
        "/socket.io": { target, ws: true, changeOrigin: true, secure: Boolean(deployed) },
      },
    },
  };
});
