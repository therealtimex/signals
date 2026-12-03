import { describe, expect, it } from "vitest";
import {
  main,
  peeledTagTarget,
  verifySource,
  verifyTag,
} from "../../../scripts/ci/verify-release-source.mjs";

const REPO = "acme/signals";
const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
const TREE = "d".repeat(40);
const OTHER_TREE = "e".repeat(40);

type Result = { status: number | null; stdout?: string; stderr?: string };
type Scenario = {
  pulls?: unknown;
  trees?: Record<string, string>;
  checkPages?: unknown[];
  compare?: unknown;
  lsRemote?: string;
  head?: string;
  fail?: (cmd: string, args: string[]) => Result | undefined;
};

const ok = (value: unknown): Result => ({ status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value) });

const mergedPr = (overrides: Record<string, unknown> = {}) => ({
  number: 632,
  merged_at: "2026-12-03T08:00:00Z",
  base: { ref: "main" },
  merge_commit_sha: SHA,
  head: { sha: HEAD },
  ...overrides,
});

const checkRun = (name: string, status = "completed", conclusion: string | null = "success") => ({ name, status, conclusion });

/** A fake `gh`/`git` runner; records calls. Unknown calls fail like a missing command. */
function fakeRun(scenario: Scenario) {
  const calls: string[] = [];
  const run = (cmd: string, args: string[]): Result => {
    calls.push(`${cmd} ${args.join(" ")}`);
    const injected = scenario.fail?.(cmd, args);
    if (injected) return injected;
    if (cmd === "gh") {
      const path = args[args.length - 1]!;
      if (path.includes("/compare/")) return ok(scenario.compare ?? { status: "ahead" });
      if (path.includes("/pulls")) return ok(scenario.pulls ?? [mergedPr()]);
      const page = /[?&]page=(\d+)/.exec(path);
      if (path.includes("/check-runs") && page) {
        const pages = scenario.checkPages ?? [{ total_count: 2, check_runs: [checkRun("Quality gate"), checkRun("react-doctor", "completed", "skipped")] }];
        return ok(pages[Number(page[1]) - 1] ?? { total_count: (pages[0] as { total_count: number }).total_count, check_runs: [] });
      }
    }
    if (cmd === "git") {
      if (args[0] === "rev-parse" && args[2] === "HEAD^{commit}") return ok(scenario.head ?? SHA);
      if (args[0] === "rev-parse") {
        const trees = scenario.trees ?? { [SHA]: TREE, [HEAD]: TREE };
        const id = args[2]!.replace("^{tree}", "");
        return trees[id] ? ok(trees[id]) : { status: 128, stderr: "fatal: bad revision" };
      }
      if (args[0] === "fetch") return ok("");
      if (args[0] === "ls-remote") return ok(scenario.lsRemote ?? "");
    }
    return { status: 127, stderr: `unexpected call: ${cmd} ${args.join(" ")}` };
  };
  return { run, calls };
}

function source(scenario: Scenario = {}, ref = "refs/heads/main") {
  const { run, calls } = fakeRun(scenario);
  const lines: string[] = [];
  const attempt = () => verifySource({ repo: REPO, sha: SHA, ref, requireHead: true, run, log: (l: string) => lines.push(l) });
  return { attempt, calls, lines };
}

describe("verify-release-source: source gate", () => {
  it("passes for the merge of one PR into main whose head tree matches and whose checks are green", () => {
    const { attempt, calls, lines } = source();
    expect(attempt()).toEqual({ pr: 632, head: HEAD, tree: TREE, headTree: TREE, checkRuns: 2 });
    expect(calls).toContain(`gh api -H Accept: application/vnd.github+json repos/${REPO}/commits/${HEAD}/check-runs?filter=all&per_page=100&page=1`);
    expect(calls).toContain(`git fetch --no-tags --depth=1 origin ${HEAD}`);
    expect(lines.join("\n")).toContain(`PR #632: merged into main, merge_commit_sha = ${SHA}, head ${HEAD}`);
    expect(lines.join("\n")).toContain(`trees: ${SHA} -> ${TREE}; PR head ${HEAD} -> ${TREE}`);
    expect(lines.join("\n")).toContain("check runs on " + HEAD + ": 2 of total_count 2 (skipped 1, success 1)");
  });

  it.each([
    ["0 PRs", { pulls: [] }, /expected exactly 1 PR, got 0/],
    ["2 PRs", { pulls: [mergedPr(), mergedPr({ number: 633 })] }, /expected exactly 1 PR, got 2 \(#632, #633\)/],
    ["a PR that isn't merged", { pulls: [mergedPr({ merged_at: null })] }, /PR #632 is not merged/],
    ["a PR merged into another base", { pulls: [mergedPr({ base: { ref: "release" } })] }, /merged into "release", not main/],
    ["a different merge_commit_sha", { pulls: [mergedPr({ merge_commit_sha: OTHER })] }, /merge_commit_sha c+ is not a+/],
    ["a PR without a head sha", { pulls: [mergedPr({ head: {} })] }, /head sha undefined is not a commit id/],
    ["a non-array pulls response", { pulls: { message: "Not Found" } }, /unexpected response shape/],
    ["a different tree", { trees: { [SHA]: TREE, [HEAD]: OTHER_TREE } }, /tree of a+ \(d+\) differs from PR #632 head b+ tree \(e+\)/],
    ["a failed check", { checkPages: [{ total_count: 2, check_runs: [checkRun("Quality gate"), checkRun("react-doctor", "completed", "failure")] }] }, /1 not completed green: react-doctor \(completed\/failure\)/],
    ["a cancelled check", { checkPages: [{ total_count: 1, check_runs: [checkRun("Quality gate", "completed", "cancelled")] }] }, /not completed green/],
    ["a pending check", { checkPages: [{ total_count: 2, check_runs: [checkRun("Quality gate"), checkRun("Integration", "in_progress", null)] }] }, /Integration \(in_progress\/null\)/],
    ["0 checks", { checkPages: [{ total_count: 0, check_runs: [] }] }, /none \(total_count 0\)/],
    ["total_count larger than the runs returned", { checkPages: [{ total_count: 3, check_runs: [checkRun("Quality gate"), checkRun("lint")] }] }, /read 2 of total_count 3/],
    ["a check-runs response without total_count", { checkPages: [{ check_runs: [checkRun("Quality gate")] }] }, /unexpected response shape/],
    ["HEAD other than the triggering commit", { head: OTHER }, /checked-out HEAD c+ is not the triggering commit a+/],
  ])("fails for %s", (_label, scenario, message) => {
    expect(source(scenario as Scenario).attempt).toThrow(message);
  });

  it("reads every page of check runs and passes when they add up", () => {
    const first = Array.from({ length: 100 }, (_, i) => checkRun(`job ${i}`));
    const { attempt, calls } = source({ checkPages: [{ total_count: 101, check_runs: first }, { total_count: 101, check_runs: [checkRun("last", "completed", "neutral")] }] });
    expect(attempt().checkRuns).toBe(101);
    expect(calls.filter((c) => c.includes("/check-runs"))).toHaveLength(2);
  });

  it("fails when total_count changes between pages", () => {
    const first = Array.from({ length: 100 }, (_, i) => checkRun(`job ${i}`));
    expect(source({ checkPages: [{ total_count: 101, check_runs: first }, { total_count: 102, check_runs: [checkRun("x")] }] }).attempt).toThrow(/total_count changed from 101 to 102/);
  });

  it("fails on a gh exit 1", () => {
    const { attempt } = source({ fail: (cmd, args) => (cmd === "gh" && args.at(-1)!.includes("/pulls") ? { status: 1, stderr: "HTTP 502" } : undefined) });
    expect(attempt).toThrow(/gh api .*\/pulls\?per_page=100: exit 1: HTTP 502/);
  });

  it("fails on a gh exit 1 while reading check runs", () => {
    const { attempt } = source({ fail: (cmd, args) => (cmd === "gh" && args.at(-1)!.includes("/check-runs") ? { status: 1, stderr: "HTTP 403" } : undefined) });
    expect(attempt).toThrow(/check-runs.*exit 1: HTTP 403/);
  });

  it("fails on non-JSON gh output", () => {
    const { attempt } = source({ fail: (cmd) => (cmd === "gh" ? { status: 0, stdout: "<html>" } : undefined) });
    expect(attempt).toThrow(/response is not JSON/);
  });

  it.each([
    ["rev-parse", /git rev-parse --verify a+\^\{tree\}: exit 1/],
    ["fetch", /git fetch --no-tags --depth=1 origin b+: exit 1/],
  ])("fails on a git exit 1 (%s)", (sub, message) => {
    const { attempt } = source({ fail: (cmd, args) => (cmd === "git" && args[0] === sub && !args.includes("HEAD^{commit}") ? { status: 1, stderr: "" } : undefined) });
    expect(attempt).toThrow(message);
  });

  it("fails when git prints something other than a commit id", () => {
    const { attempt } = source({ trees: { [SHA]: "not-a-tree", [HEAD]: TREE } });
    expect(attempt).toThrow(/expected a 40-hex id/);
  });

  it("fails when the runner throws or is killed", () => {
    expect(source({ fail: (cmd) => (cmd === "gh" ? { status: null, signal: "SIGTERM" } as Result : undefined) }).attempt).toThrow(/signal SIGTERM/);
    const { run } = fakeRun({});
    expect(() => verifySource({ repo: REPO, sha: SHA, ref: "refs/heads/main", run: (cmd: string, args: string[]) => { if (cmd === "gh") throw new Error("spawn gh ENOENT"); return run(cmd, args); } })).toThrow(/spawn gh ENOENT/);
  });

  it.each([
    ["repo", { repo: "nope" }, /--repo must be OWNER\/REPO/],
    ["sha", { sha: "abc" }, /--sha must be a 40-hex commit id/],
    ["ref", { ref: "refs/heads/feature" }, /--ref must be refs\/heads\/main or refs\/tags\/vX.Y.Z/],
    ["tag ref", { ref: "refs/tags/latest" }, /--ref must be/],
  ])("rejects a bad %s before any call", (_label, override, message) => {
    const { run, calls } = fakeRun({});
    expect(() => verifySource({ repo: REPO, sha: SHA, ref: "refs/heads/main", run, ...override })).toThrow(message);
    expect(calls).toEqual([]);
  });

  describe("tag mode", () => {
    const TAGGED = `${OTHER}\trefs/tags/v0.2.28\n${SHA}\trefs/tags/v0.2.28^{}`;

    it("passes for a tag that names a main commit passing the same rule", () => {
      const { attempt, calls, lines } = source({ compare: { status: "identical" }, lsRemote: TAGGED }, "refs/tags/v0.2.28");
      expect(attempt().pr).toBe(632);
      expect(calls).toContain("git ls-remote origin refs/tags/v0.2.28 refs/tags/v0.2.28^{}");
      expect(calls).toContain(`gh api -H Accept: application/vnd.github+json repos/${REPO}/compare/${SHA}...main`);
      expect(lines[1]).toContain("is on main (compare identical)");
    });

    it.each([
      ["another commit", `${OTHER}\trefs/tags/v0.2.28`, /names c+, not a+/],
      ["nothing", "", /names nothing \(absent\), not a+/],
    ])("fails when the tag names %s on origin", (_label, lsRemote, message) => {
      const { attempt, calls } = source({ lsRemote }, "refs/tags/v0.2.28");
      expect(attempt).toThrow(message);
      expect(calls.some((c) => c.includes("/pulls"))).toBe(false);
    });

    it.each([["behind"], ["diverged"], [undefined]])("fails for a tagged commit not on main (compare %s)", (status) => {
      const { attempt, calls } = source({ compare: { status }, lsRemote: TAGGED }, "refs/tags/v0.2.28");
      expect(attempt).toThrow(/is not on main/);
      expect(calls.some((c) => c.includes("/pulls"))).toBe(false);
    });

    it("applies the PR, tree and checks rule to the tagged commit", () => {
      expect(source({ pulls: [], lsRemote: TAGGED }, "refs/tags/v0.2.28").attempt).toThrow(/expected exactly 1 PR, got 0/);
      expect(source({ trees: { [SHA]: TREE, [HEAD]: OTHER_TREE }, lsRemote: TAGGED }, "refs/tags/v0.2.28").attempt).toThrow(/differs/);
    });
  });
});

describe("verify-release-source: tag binding", () => {
  const tag = (scenario: Scenario, phase: "before" | "after") => {
    const { run, calls } = fakeRun(scenario);
    return { attempt: () => verifyTag({ sha: SHA, tag: "v0.2.28", phase, requireHead: true, run }), calls };
  };

  it("before: an absent tag passes", () => {
    const { attempt, calls } = tag({ lsRemote: "" }, "before");
    expect(attempt()).toEqual({ tag: "v0.2.28", target: null });
    expect(calls).toContain("git ls-remote origin refs/tags/v0.2.28 refs/tags/v0.2.28^{}");
  });

  it.each(["before", "after"] as const)("%s: a tag at this SHA passes (lightweight and annotated)", (phase) => {
    expect(tag({ lsRemote: `${SHA}\trefs/tags/v0.2.28` }, phase).attempt().target).toBe(SHA);
    expect(tag({ lsRemote: `${OTHER}\trefs/tags/v0.2.28\n${SHA}\trefs/tags/v0.2.28^{}` }, phase).attempt().target).toBe(SHA);
  });

  it.each(["before", "after"] as const)("%s: a tag at another SHA fails", (phase) => {
    expect(tag({ lsRemote: `${OTHER}\trefs/tags/v0.2.28` }, phase).attempt).toThrow(/names c+, not the triggering commit a+/);
    expect(tag({ lsRemote: `${SHA}\trefs/tags/v0.2.28\n${OTHER}\trefs/tags/v0.2.28^{}` }, phase).attempt).toThrow(/names c+/);
  });

  it("after: an absent tag fails", () => {
    expect(tag({ lsRemote: "" }, "after").attempt).toThrow(/does not exist on origin after publication/);
  });

  it("fails on a git exit 1 from ls-remote", () => {
    expect(tag({ fail: (cmd, args) => (args[0] === "ls-remote" ? { status: 1, stderr: "auth" } : undefined) }, "before").attempt).toThrow(/git ls-remote .*exit 1: auth/);
  });

  it("fails when HEAD isn't the triggering commit", () => {
    expect(tag({ head: OTHER }, "before").attempt).toThrow(/checked-out HEAD/);
  });

  it("rejects unexpected ls-remote output", () => {
    expect(() => peeledTagTarget(`${SHA}\trefs/tags/v0.2.280`, "v0.2.28")).toThrow(/unexpected ref/);
    expect(() => peeledTagTarget("garbage", "v0.2.28")).toThrow(/unexpected line/);
    expect(() => peeledTagTarget(`${SHA}\trefs/tags/v0.2.28^{}`, "v0.2.28")).toThrow(/without refs\/tags\/v0.2.28/);
  });

  it.each([
    [{ tag: "0.2.28" }, /--tag must be vX.Y.Z/],
    [{ phase: "during" }, /--phase must be before or after/],
    [{ sha: "HEAD" }, /--sha must be/],
  ])("rejects bad input %o", (override, message) => {
    const { run } = fakeRun({});
    expect(() => verifyTag({ sha: SHA, tag: "v0.2.28", phase: "before", run, ...override })).toThrow(message);
  });
});

describe("verify-release-source: CLI", () => {
  it("exits 0 and logs ok when every check passes", () => {
    const { run } = fakeRun({});
    const lines: string[] = [];
    expect(main(["source", "--repo", REPO, "--sha", SHA, "--ref", "refs/heads/main", "--require-head"], { run, log: (l: string) => lines.push(l) })).toBe(0);
    expect(lines.at(-1)).toBe("ok");
  });

  it.each([
    [["source", "--repo", REPO, "--sha", SHA, "--ref", "refs/heads/main"], { pulls: [] }],
    [["tag", "--sha", SHA, "--tag", "v0.2.28", "--phase", "after"], { lsRemote: "" }],
    [["publish"], {}],
    [["source", "--repo"], {}],
    [["source", "--bogus", "x"], {}],
  ])("exits 1 and logs FAILED: %o", (argv, scenario) => {
    const { run } = fakeRun(scenario as Scenario);
    const lines: string[] = [];
    expect(main(argv as string[], { run, log: (l: string) => lines.push(l) })).toBe(1);
    expect(lines.at(-1)).toMatch(/^FAILED: /);
  });
});
