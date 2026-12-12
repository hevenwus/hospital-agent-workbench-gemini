import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: "standalone",
  async rewrites() {
    const apiBase = (
      process.env.API_PROXY_TARGET?.trim() || "http://127.0.0.1:8000"
    ).replace(/\/$/, "");
    return [
      {
        source: "/backend/:path*",
        destination: `${apiBase}/:path*`,
      },
    ];
  },
};

export default nextConfig;
