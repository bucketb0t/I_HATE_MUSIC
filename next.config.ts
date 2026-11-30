import type { NextConfig } from "next";

const nextConfig: NextConfig =
  process.env.EARTH_IN_SOUND_E2E === "1"
    ? { distDir: "test-results/next-build" }
    : {};

export default nextConfig;
