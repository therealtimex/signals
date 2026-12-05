#!/usr/bin/env node
/**
 * Fail-closed checks that bind a release to the commit that triggered it (release.yml).
 *
 *   node scripts/ci/verify-release-source.mjs source --repo OWNER/REPO --sha SHA --ref REF [--require-head]
 *   node scripts/ci/verify-release-source.mjs tag --sha SHA --tag vX.Y.Z --phase before|after [--require-head]
 *
 * source: SHA must be the merge commit of exactly one PR merged into main, its tree must equal the
 *   PR's head tree (the head CI checked), and every check run on that head must be completed with
 *   success, skipped or neutral (at least one; total_count must equal the runs read). A tag ref
 *   (refs/tags/v*) must name SHA on origin, and SHA must be on main and pass the same rule.
 * tag: before publication the remote tag must be absent or peel to SHA; after it, it must exist
 *   and peel to SHA.
 *
 * Any read error, non-zero exit, empty or partial list, or unexpected value exits 1. Evidence goes
 * to stderr; stdout prints "ok" only when every check passed.
 */
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * @typedef {{ status: number | null, signal?: string | null, error?: unknown, stdout?: string, stderr?: string }} RunResult
 * @typedef {(cmd: string, args: string[]) => RunResult} Runner
 * @typedef {(line: string) => void} Logger
 */

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_RE = /^v\d+\.\d+\.\d+$/;
const MAIN_REF = "refs/heads/main";
const GREEN = new Set(["success", "skipped", "neutral"]);
const PER_PAGE = 100;
const MAX_PAGES = 20;

export class ReleaseSourceError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleaseSourceError";
  }
}

function fail(message) {
  throw new ReleaseSourceError(message);
}

/** @type {Runner} */
export function defaultRun(cmd, args) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  });
  return { status: result.status, signal: result.signal, error: result.error, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function exec(run, cmd, args) {
  let result;
  try {
    result = run(cmd, args);
  } catch (error) {
    fail(`${cmd} ${args.join(" ")}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!result || result.error || result.signal || result.status !== 0) {
    const why = result?.error ? String(result.error.message ?? result.error) : result?.signal ? `signal ${result.signal}` : `exit ${result?.status}`;
    fail(`${cmd} ${args.join(" ")}: ${why}${result?.stderr ? `: ${String(result.stderr).trim().slice(0, 500)}` : ""}`);
  }
  return String(result.stdout ?? "").trim();
}

function ghJson(run, path) {
  const out = exec(run, "gh", ["api", "-H", "Accept: application/vnd.github+json", path]);
  try {
    return JSON.parse(out);
  } catch {
    fail(`gh api ${path}: response is not JSON`);
  }
}

function gitSha(run, args, what) {
  const out = exec(run, "git", args);
  if (!SHA_RE.test(out)) fail(`${what}: expected a 40-hex id from git ${args.join(" ")}, got ${JSON.stringify(out.slice(0, 80))}`);
  return out;
}

function requireHead(run, sha, log) {
  const head = gitSha(run, ["rev-parse", "--verify", "HEAD^{commit}"], "HEAD");
  if (head !== sha) fail(`checked-out HEAD ${head} is not the triggering commit ${sha}`);
  log(`HEAD is the triggering commit ${sha}`);
}

/** Every check run on `sha`, read with filter=all; fails unless the list is complete and non-empty. */
export function readCheckRuns(run, repo, sha) {
  const runs = [];
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = ghJson(run, `repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=${PER_PAGE}&page=${page}`);
    if (!body || typeof body !== "object" || !Number.isInteger(body.total_count) || !Array.isArray(body.check_runs)) {
      fail(`check runs on ${sha}, page ${page}: unexpected response shape`);
    }
    if (total === null) total = body.total_count;
    else if (body.total_count !== total) fail(`check runs on ${sha}: total_count changed from ${total} to ${body.total_count} between pages`);
    runs.push(...body.check_runs);
    if (runs.length >= total || body.check_runs.length === 0) break;
  }
  if (total === 0) fail(`check runs on ${sha}: none (total_count 0)`);
  if (runs.length !== total) fail(`check runs on ${sha}: read ${runs.length} of total_count ${total}`);
  return runs;
}

function summarize(runs) {
  const counts = {};
  for (const r of runs) {
    const key = r?.status === "completed" ? String(r?.conclusion) : `${r?.status ?? "unknown"}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.entries(counts).sort().map(([k, v]) => `${k} ${v}`).join(", ");
}

/**
 * The source gate. Returns the evidence; throws ReleaseSourceError on any failure.
 * @param {{ repo?: string, sha?: string, ref?: string, requireHead?: boolean, run?: Runner, log?: Logger }} opts
 */
export function verifySource({ repo, sha, ref, requireHead: head = false, run = defaultRun, log = (_line) => {} }) {
  if (!REPO_RE.test(String(repo ?? ""))) fail(`--repo must be OWNER/REPO, got ${JSON.stringify(repo)}`);
  if (!SHA_RE.test(String(sha ?? ""))) fail(`--sha must be a 40-hex commit id, got ${JSON.stringify(sha)}`);
  const tagMode = typeof ref === "string" && ref.startsWith("refs/tags/");
  if (ref !== MAIN_REF && !(tagMode && TAG_RE.test(ref.slice("refs/tags/".length)))) {
    fail(`--ref must be ${MAIN_REF} or refs/tags/vX.Y.Z, got ${JSON.stringify(ref)}`);
  }
  if (head) requireHead(run, sha, log);

  if (tagMode) {
    // The pushed tag must name this commit on origin, and that commit must be on main: main is
    // ahead of it or the same commit.
    const tagName = ref.slice("refs/tags/".length);
    const target = peeledTagTarget(exec(run, "git", ["ls-remote", "origin", ref, `${ref}^{}`]), tagName);
    if (target !== sha) fail(`tag ${ref} on origin names ${target ?? "nothing (absent)"}, not ${sha}`);
    const cmp = ghJson(run, `repos/${repo}/compare/${sha}...main`);
    const status = cmp?.status;
    if (status !== "ahead" && status !== "identical") fail(`tag ${ref}: ${sha} is not on main (compare status ${JSON.stringify(status)})`);
    log(`tag ${ref}: ${sha} is on main (compare ${status})`);
  }

  const pulls = ghJson(run, `repos/${repo}/commits/${sha}/pulls?per_page=100`);
  if (!Array.isArray(pulls)) fail(`pulls for ${sha}: unexpected response shape`);
  if (pulls.length !== 1) fail(`pulls for ${sha}: expected exactly 1 PR, got ${pulls.length}${pulls.length ? ` (#${pulls.map((p) => p?.number).join(", #")})` : ""}`);
  const pr = pulls[0];
  const number = pr?.number;
  if (!Number.isInteger(number)) fail(`pulls for ${sha}: PR has no number`);
  if (!pr.merged_at) fail(`PR #${number} is not merged`);
  if (pr.base?.ref !== "main") fail(`PR #${number} was merged into ${JSON.stringify(pr.base?.ref)}, not main`);
  if (pr.merge_commit_sha !== sha) fail(`PR #${number} merge_commit_sha ${pr.merge_commit_sha} is not ${sha}`);
  const prHead = pr.head?.sha;
  if (!SHA_RE.test(String(prHead ?? ""))) fail(`PR #${number} head sha ${JSON.stringify(prHead)} is not a commit id`);
  log(`PR #${number}: merged into main, merge_commit_sha = ${sha}, head ${prHead}`);

  const tree = gitSha(run, ["rev-parse", "--verify", `${sha}^{tree}`], `tree of ${sha}`);
  exec(run, "git", ["fetch", "--no-tags", "--depth=1", "origin", prHead]);
  const headTree = gitSha(run, ["rev-parse", "--verify", `${prHead}^{tree}`], `tree of ${prHead}`);
  log(`trees: ${sha} -> ${tree}; PR head ${prHead} -> ${headTree}`);
  if (tree !== headTree) fail(`tree of ${sha} (${tree}) differs from PR #${number} head ${prHead} tree (${headTree})`);

  const runs = readCheckRuns(run, repo, prHead);
  const bad = runs.filter((r) => r?.status !== "completed" || !GREEN.has(r?.conclusion));
  log(`check runs on ${prHead}: ${runs.length} of total_count ${runs.length} (${summarize(runs)})`);
  if (bad.length) {
    fail(`check runs on ${prHead}: ${bad.length} not completed green: ${bad.slice(0, 10).map((r) => `${r?.name} (${r?.status}/${r?.conclusion})`).join("; ")}`);
  }
  return { pr: number, head: prHead, tree, headTree, checkRuns: runs.length };
}

/** Parses `git ls-remote origin refs/tags/T refs/tags/T^{}` into the commit the tag names, or null. */
export function peeledTagTarget(lsRemote, tag) {
  const ref = `refs/tags/${tag}`;
  let direct = null;
  let peeled = null;
  for (const line of lsRemote.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const [id, name, ...rest] = line.split(/\s+/);
    if (rest.length || !SHA_RE.test(id ?? "")) fail(`git ls-remote: unexpected line ${JSON.stringify(line.slice(0, 120))}`);
    if (name === ref) direct = id;
    else if (name === `${ref}^{}`) peeled = id;
    else fail(`git ls-remote: unexpected ref ${JSON.stringify(name)}`);
  }
  if (peeled && !direct) fail(`git ls-remote: ${ref}^{} without ${ref}`);
  return peeled ?? direct;
}

/**
 * The tag binding. phase "before": the tag is absent, or names sha. phase "after": it names sha.
 * @param {{ sha?: string, tag?: string, phase?: string, requireHead?: boolean, run?: Runner, log?: Logger }} opts
 */
export function verifyTag({ sha, tag, phase, requireHead: head = false, run = defaultRun, log = (_line) => {} }) {
  if (!SHA_RE.test(String(sha ?? ""))) fail(`--sha must be a 40-hex commit id, got ${JSON.stringify(sha)}`);
  if (!TAG_RE.test(String(tag ?? ""))) fail(`--tag must be vX.Y.Z, got ${JSON.stringify(tag)}`);
  if (phase !== "before" && phase !== "after") fail(`--phase must be before or after, got ${JSON.stringify(phase)}`);
  if (head) requireHead(run, sha, log);
  const out = exec(run, "git", ["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  const target = peeledTagTarget(out, tag);
  if (target === null) {
    if (phase === "after") fail(`tag ${tag} does not exist on origin after publication`);
    log(`tag ${tag}: absent on origin; it will be created at ${sha}`);
    return { tag, target: null };
  }
  if (target !== sha) fail(`tag ${tag} on origin names ${target}, not the triggering commit ${sha}`);
  log(`tag ${tag}: names ${sha} on origin`);
  return { tag, target };
}

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const opts = { mode };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--require-head") opts.requireHead = true;
    else if (["--repo", "--sha", "--ref", "--tag", "--phase"].includes(arg)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) fail(`${arg} needs a value`);
      opts[arg.slice(2)] = value;
      i += 1;
    } else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  return opts;
}

/**
 * @param {string[]} argv
 * @param {{ run?: Runner, log?: Logger }} [deps]
 */
export function main(argv, { run = defaultRun, log = (line) => console.error(`verify-release-source: ${line}`) } = {}) {
  try {
    const opts = parseArgs(argv);
    if (opts.mode === "source") verifySource({ ...opts, run, log });
    else if (opts.mode === "tag") verifyTag({ ...opts, run, log });
    else fail("usage: verify-release-source.mjs source --repo OWNER/REPO --sha SHA --ref REF [--require-head] | tag --sha SHA --tag vX.Y.Z --phase before|after [--require-head]");
    log("ok");
    return 0;
  } catch (error) {
    log(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = main(process.argv.slice(2));
  if (code === 0) console.log("ok");
  process.exit(code);
}
