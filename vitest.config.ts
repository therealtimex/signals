import { defineConfig } from "vitest/config";
import path from "path";
import { COMBINATION_FILES } from "./src/test/combination-files";

const COVERAGE_INCLUDE = [
  "src/lib/auth/crypto.ts",
  "src/lib/agents/router.ts",
  "src/lib/platforms/x/mappers.ts",
  "src/lib/platforms/linkedin/mappers.ts",
  "src/lib/workflows/format-error.ts",
  "src/lib/db/queries/contacts.ts",
  "src/lib/db/queries/goals.ts",
  "src/lib/rtx/env.ts",
  "src/lib/rtx/sdk.ts",
  "src/lib/rtx/requested-permissions.ts",
  "src/lib/rtx/bootstrap.ts",
  "src/lib/instance/instance.ts",
  "src/lib/instance/guard.ts",
  "src/lib/instance/data-dir.ts",
];

// Migrates one template database per run; each test file's data dir starts as a copy of it
// (src/test/setup-template-db.ts). For the projects that use the root setupFiles.
const TEMPLATE_DB_GLOBAL_SETUP = "./src/test/template-db-global-setup.ts";

const TIMEOUTS = {
  // Fixture-heavy suites (300-contact profile-pipeline builds) run 1-2s uninstrumented and
  // several times that under coverage, which trips Vitest's 5s default on slower runners.
  // GitHub's machines differ by up to two times from run to run, and one test was stopped at 20s
  // that takes 10s here. The limit is only there to end a test that hangs.
  testTimeout: 120_000,
  // Allow slower fixture setup on CI. Vitest defaults to three workers on four CPUs.
  ...(process.env.CI === "true" ? { hookTimeout: 60_000 } : {}),
};

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    // One data root per run (removed at the end); setup-env makes each file's data dir inside it.
    // Every project that `extends: true` inherits this; only the first call makes the root.
    globalSetup: ["./src/test/test-data-root.ts"],
    setupFiles: [
      "./src/test/setup-env.ts",
      "./src/test/setup-file-db.ts",
      "./src/test/setup-event-loop-yield.ts",
    ],
    coverage: {
      provider: "v8",
      include: COVERAGE_INCLUDE,
      exclude: ["**/*.test.ts", "**/*.latency.test.ts"],
      thresholds: {
        lines: 80,
        functions: 75,
        branches: 48,
        statements: 80,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          globalSetup: [TEMPLATE_DB_GLOBAL_SETUP, "./src/test/unit-db-global-setup.ts"],
          setupFiles: ["./src/test/setup-no-network.ts"],
          ...TIMEOUTS,
          include: ["src/**/*.test.ts"],
          exclude: [
            "**/node_modules/**",
            "**/e2e/**",
            "src/**/*.latency.test.ts",
            "src/**/*.contract.test.ts",
            "src/**/*.import-safety.test.ts",
            "src/**/*.embedded.test.ts",
            "src/**/*.integration.test.ts",
            "src/**/*.isolation.test.ts",
            ...COMBINATION_FILES,
          ],
        },
      },
      {
        extends: true,
        test: {
          // Very many combinations against a real database: without coverage, and in one time zone.
          name: "combinations",
          globalSetup: [TEMPLATE_DB_GLOBAL_SETUP],
          setupFiles: ["./src/test/setup-no-local-time.ts", "./src/test/setup-no-network.ts"],
          ...TIMEOUTS,
          include: COMBINATION_FILES,
          exclude: ["**/node_modules/**"],
        },
      },
      {
        extends: true,
        test: {
          // Contract probes assert against a *sibling repo's* runtime code, so no
          // default invocation may depend on whether that checkout exists or what
          // state it is in. `--project` is not enough: a bare `vitest run` executes
          // every configured project, so the include itself is gated on an explicit
          // opt-in. Without it this project matches nothing.
          name: "contract",
          globalSetup: [TEMPLATE_DB_GLOBAL_SETUP],
          include:
            process.env.SIGNALS_CONTRACT_PROBES === "1"
              ? ["src/**/*.contract.test.ts"]
              : [],
          exclude: ["**/node_modules/**"],
          // The probes read an explicit host from RTX_* and SIGNALS_BASE_URL, which setup-env
          // clears for every other project. `provide`, not an env variable, so a shell cannot
          // switch the clearing off for an ordinary run (KEEP_HOST_ENV in src/test/test-isolation.ts).
          provide: { keepHostEnv: true },
        },
      },
      {
        extends: true,
        test: {
          name: "latency",
          globalSetup: [TEMPLATE_DB_GLOBAL_SETUP],
          include: ["src/**/*.latency.test.ts"],
          exclude: ["**/node_modules/**"],
          pool: "forks",
          poolOptions: {
            forks: {
              singleFork: true,
            },
          },
        },
      },
      {
        extends: true,
        test: {
          name: "import-safety",
          setupFiles: [],
          include: ["src/**/*.import-safety.test.ts"],
          exclude: ["**/node_modules/**"],
          pool: "forks",
          poolOptions: {
            forks: {
              singleFork: true,
            },
          },
        },
      },
      {
        extends: true,
        test: {
          name: "embedded",
          globalSetup: [TEMPLATE_DB_GLOBAL_SETUP],
          include: ["src/**/*.embedded.test.ts"],
          exclude: ["**/node_modules/**"],
          pool: "forks",
          poolOptions: {
            forks: {
              singleFork: true,
            },
          },
        },
      },
      {
        extends: true,
        test: {
          // Integration migrates a data dir and starts a production server (globalSetup), so like
          // `contract` it is opt-in: a bare `vitest run` executes every project, and only
          // `npm run test:integration` sets SIGNALS_INTEGRATION=1. Without it this matches nothing.
          name: "integration",
          include:
            process.env.SIGNALS_INTEGRATION === "1" ? ["src/**/*.integration.test.ts"] : [],
          exclude: ["**/node_modules/**"],
          setupFiles: ["./src/test/integration/setup-env.ts"],
          globalSetup: ["./scripts/integration-global-setup.mjs"],
          pool: "forks",
          poolOptions: {
            forks: {
              singleFork: true,
            },
          },
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
      {
        extends: true,
        test: {
          // Checks the data-dir cleanup where it is hardest: files sharing one process, one of
          // them fully skipped. Run only by `npm run test:test-isolation`, which sets
          // SIGNALS_ISOLATION_CHECK=1; without it this matches nothing.
          name: "isolation",
          include:
            process.env.SIGNALS_ISOLATION_CHECK === "1" ? ["src/test/isolation/*.isolation.test.ts"] : [],
          exclude: ["**/node_modules/**"],
          pool: "forks",
          poolOptions: {
            forks: {
              singleFork: true,
            },
          },
        },
      },
    ],
  },
});
