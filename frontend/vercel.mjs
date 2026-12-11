import { deploymentBackend } from "./backend-origin.mjs";

const backend = deploymentBackend(process.env);

export const config = {
  rewrites: [
    { source: "/api/:path*", destination: `${backend}/api/:path*` },
    { source: "/(.*)", destination: "/" },
  ],
};
