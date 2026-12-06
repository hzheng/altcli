import type { NextConfig } from "next";
const config: NextConfig = {
  // Next locks the dist dir per dev server; the e2e suite runs one server per viewport from this workspace.
  ...(process.env.ALTCLI_DIST_DIR ? { distDir: process.env.ALTCLI_DIST_DIR } : {}),
  // Compile the current checkout for each browser test server. A reused cache can serve CSS from an earlier handoff.
  ...(process.env.ALTCLI_DIST_DIR?.startsWith(".next-e2e-altcli-") ? { experimental: { turbopackFileSystemCacheForDev: false } } : {}),
  poweredByHeader: false,
  serverExternalPackages: ["better-sqlite3", "node-pty", "ws"],
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
    ] }];
  },
};
export default config;
