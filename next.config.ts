import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Keep server-only document-extraction libs out of the bundle (they're loaded
  // at runtime in the Node route handler, not traced into the client/edge bundle).
  serverExternalPackages: ["unpdf", "mammoth"],
  // Allow large streamed responses and keep server actions snappy.
  experimental: {
    optimizePackageImports: ["lucide-react", "framer-motion"],
  },
  // mermaid + katex pull in some node-ish deps; keep the client bundle lean.
  webpack: (config, { isServer }) => {
    config.resolve.fallback = { ...config.resolve.fallback, fs: false };
    // `node:sqlite` is a Node built-in (server-only). Mark it external so
    // webpack doesn't try to bundle/resolve it in the server build.
    if (isServer) {
      config.externals = Array.isArray(config.externals)
        ? [...config.externals, { "node:sqlite": "commonjs node:sqlite" }]
        : [config.externals, { "node:sqlite": "commonjs node:sqlite" }].filter(
            Boolean,
          );
    }
    return config;
  },
};

export default nextConfig;
