import { existsSync, lstatSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

/**
 * Turbopack refuses a `node_modules` symlink that resolves outside the project
 * root ("Symlink node_modules is invalid, it points out of the filesystem
 * root") — which is exactly the layout of a linked git worktree sharing the
 * main checkout's dependencies. Widening the root to the deepest ancestor
 * shared by the worktree and the symlink target makes those builds work
 * without copying node_modules.
 *
 * This also handles a native-module overlay with a locally built SQLite module
 * and a linked Next package. It stays inert for ordinary installs, so CI and release
 * builds (where `npm ci` writes a real directory) keep the default root and the
 * standalone output tracing that depends on it.
 */
function resolveTurbopackRoot() {
  const projectRoot = import.meta.dirname;
  const modules = resolve(projectRoot, "node_modules");

  if (!existsSync(modules)) return undefined;
  const linkedPackage = lstatSync(modules).isSymbolicLink()
    ? modules : resolve(modules, "next");
  if (!existsSync(linkedPackage) || !lstatSync(linkedPackage).isSymbolicLink()) return undefined;
  const target = realpathSync(linkedPackage);
  const projectParts = projectRoot.split(sep);
  const targetParts = target.split(sep);
  const shared = [];

  for (let i = 0; i < Math.min(projectParts.length, targetParts.length); i += 1) {
    if (projectParts[i] !== targetParts[i]) break;
    shared.push(projectParts[i]);
  }

  const root = shared.join(sep) || sep;
  return root === projectRoot ? undefined : root;
}

const turbopackRoot = resolveTurbopackRoot();

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  images: { unoptimized: true },
  // Only Signals itself may show Signals in a frame: the PDF preview on a contact's timeline does.
  // X-Frame-Options says the same to browsers that don't know frame-ancestors.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
        ],
      },
    ];
  },
  outputFileTracingExcludes: {
    "/*": ["node_modules/sharp/**/*", "node_modules/@img/**/*"],
  },
  // `next build` checks types without the test files: with them the check needs about 2 GB of heap,
  // which is all that Node normally takes on a computer with less than about 15 GB of memory.
  // `npm run typecheck` checks every file. The npm package has no tsconfig.build.json.
  typescript: {
    tsconfigPath: existsSync(resolve(import.meta.dirname, "tsconfig.build.json"))
      ? "tsconfig.build.json"
      : "tsconfig.json",
  },
  serverExternalPackages: ["better-sqlite3", "playwright", "playwright-core"],
  devIndicators: false,
  // A request src/proxy.ts handles is buffered and cut at this size, 10 MB by default. Under a
  // SIGNALS_ALLOWED_HOSTS name that includes uploads, which may be a 512 MB video. Refused requests
  // are buffered up to this size too, as /api/media already does with any upload it parses.
  experimental: { proxyClientMaxBodySize: "600mb" },
  // Since 16.3, dev resources are refused to origins outside this list
  // (localhost is implicit). Tooling opens Signals at 127.0.0.1, where a refused
  // HMR socket leaves the page reloading itself about once a minute.
  allowedDevOrigins: ["127.0.0.1"],
  // Since 16.3, `next dev` appends a managed block to AGENTS.md whenever it
  // detects a coding agent in its environment; AGENTS.md here is curated.
  agentRules: false,
  ...(turbopackRoot ? { turbopack: { root: turbopackRoot } } : {}),
};

export default nextConfig;
