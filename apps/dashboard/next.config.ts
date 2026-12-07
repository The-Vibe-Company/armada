import type { NextConfig } from "next";

const config: NextConfig = {
  // The fixture journey server can run alongside the development dashboard.
  ...(process.env.ARMADA_FIXTURE_E2E === "1"
    ? { distDir: ".e2e/next", typescript: { tsconfigPath: "tsconfig.e2e.json" } }
    : {}),
  // @armada/core ships TypeScript source, which Next compiles with the app.
  transpilePackages: ["@armada/core"],
  reactStrictMode: true,
  reactCompiler: true,
  poweredByHeader: false,
  // Pages renamed for what they hold: the Build pages (#808) and Credentials, now Harness (#805). Old links, bookmarks
  // and the OAuth return keep working, query included (Next carries it over).
  async redirects() {
    return [
      { source: "/connections", destination: "/tools", permanent: false },
      { source: "/credentials", destination: "/harness", permanent: true },
      { source: "/credentials/:path*", destination: "/harness", permanent: true },
    ];
  },
  experimental: {
    turbopackRustReactCompiler: true,
    // Going back to a tab seen in the last 30 s reuses it instead of rendering it again; actions revalidate it.
    staleTimes: { dynamic: 30 },
    optimizePackageImports: ["radix-ui", "lucide-react", "@armada/core"],
  },
};

export default config;
