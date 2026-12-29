import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

const SHARED_FIXTURES_ONLY = {
  group: ["**/*.test", "**/*.test.ts", "**/*.test.tsx"],
  message:
    "Import shared fixtures from src/test/*, never from another *.test file: importing a test module re-registers its suites in the importer (#370).",
};

/** A program without a time limit can stop a whole test run: no limit of the test runner ends it (#871). */
const CHILDREN_WITH_LIMIT = ["node:child_process", "child_process"].map((name) => ({
  name,
  importNames: ["default", "spawnSync", "execFileSync", "execSync"],
  message: "In a test, import spawnSync and execFileSync from scripts/lib/child-with-limit.mjs: they end a program that never ends.",
}));

const eslintConfig = defineConfig([
  ...nextVitals,
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "dist/**",
    "coverage/**",
    "test-results/**",
    "playwright-report/**",
    "node_modules/**",
    "next-env.d.ts",
  ]),
  {
    rules: {
      // React 19 compiler rules — too strict for existing patterns; tighten in #16.
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/purity": "off",
    },
  },
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [SHARED_FIXTURES_ONLY] },
      ],
    },
  },
  {
    // The last block that matches a file sets the whole rule, so this one repeats the pattern above.
    files: ["src/**/*.test.ts", "src/**/*.test.tsx", "src/test/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [SHARED_FIXTURES_ONLY], paths: CHILDREN_WITH_LIMIT }],
    },
  },
  {
    files: ["scripts/**/test-*.mjs", "scripts/**/*.test.mjs"],
    rules: { "no-restricted-imports": ["error", { paths: CHILDREN_WITH_LIMIT }] },
  },
]);

export default eslintConfig;
