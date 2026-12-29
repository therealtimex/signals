#!/usr/bin/env node
/**
 * linkedin-publish.cjs against a fake agent-browser whose pages are a real DOM: LinkedIn's current
 * feed (no account navigation, buttons known only by their label) and the older markup.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { CHILD_LIMIT_MS } from "./lib/child-with-limit.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, ".claude/skills/signals-publish/scripts/linkedin-publish.cjs");
const fakeAb = join(root, "scripts/fixtures/fake-agent-browser-linkedin.cjs");
const fakeFetch = join(root, "scripts/fixtures/fake-signals-publish-fetch.cjs");
const clock = join(root, "scripts/fixtures/clock-moved-by-waits.cjs");
/** With that clock, a script that looks again and again without a wait would never give up. */
const RUN_LIMIT_MS = 2 * CHILD_LIMIT_MS;
const TEXT = 'First line\n\nSecond "quoted" line';
const NEW_POST = "https://www.linkedin.com/feed/update/urn:li:activity:7123456789/";
const BLANK = "about:blank#signals-own-tab";
const FEED = "https://www.linkedin.com/feed/";

/** The file a dry run leaves while its click on Repost may have posted. */
const markName = (itemId) => `signals-linkedin-repost-${createHash("sha256").update(itemId).digest("hex").slice(0, 32)}`;

async function publish({ site = {}, payload = {}, dryRun = false, mark, taken = false, trouble = {}, keep } = {}) {
  // `keep` is the folder of an earlier run: the same browser, temporary folder and Signals.
  const dir = keep ?? mkdtempSync(join(tmpdir(), "linkedin-publish-"));
  try {
    const payloadPath = join(dir, "payload.json");
    const stateFile = join(dir, "state.json");
    writeFileSync(payloadPath, JSON.stringify({
      jobId: "job-li", contentItemId: "item-li", targetId: "tgt-li", text: TEXT,
      expectedHandle: "/in/session-owner", ...payload,
    }));
    if (mark) writeFileSync(join(dir, markName(mark)), "Repost");
    const runFile = join(dir, "run");
    const requestsFile = join(dir, "requests");
    rmSync(requestsFile, { force: true });
    if (taken) writeFileSync(runFile, "another run");
    const child = spawn(process.execPath, [script, "--port", "9222", "--payload", payloadPath, ...(dryRun ? ["--dry-run"] : [])], {
      env: {
        ...process.env,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        AGENT_BROWSER_BIN: process.execPath,
        AGENT_BROWSER_BIN_ARGS: fakeAb,
        FAKE_AB_STATE_FILE: stateFile,
        FAKE_LI: JSON.stringify(site),
        FAKE_SIGNALS_PUBLISH_PAYLOAD_FILE: payloadPath,
        FAKE_SIGNALS_RUN_FILE: runFile,
        FAKE_SIGNALS_REQUESTS_FILE: requestsFile,
        FAKE_SIGNALS_TROUBLE: JSON.stringify(trouble),
        SIGNALS_BASE_URL: "http://127.0.0.1:3010",
        NODE_OPTIONS: `--require ${JSON.stringify(fakeFetch)} --require ${JSON.stringify(clock)}`,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    let isOver = false;
    const limit = setTimeout(() => (isOver = child.kill("SIGKILL")), RUN_LIMIT_MS);
    await new Promise((resolve) => child.on("close", resolve));
    clearTimeout(limit);
    assert.ok(!isOver, `linkedin-publish.cjs was still running after ${RUN_LIMIT_MS / 1000} s with ${JSON.stringify({ site, payload, dryRun })}\n${stdout}${stderr}`);
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { clicks: [] };
    const marks = readdirSync(dir).filter((name) => name.startsWith("signals-linkedin-repost-"));
    const requests = existsSync(requestsFile) ? readFileSync(requestsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    return { marks, isTaken: existsSync(runFile), asked: requests.flatMap(({ action }) => action ?? []), urls: requests.map(({ url }) => url), out: JSON.parse(stdout.trim().split("\n").pop() || "null"), state, stderr };
  } finally {
    // A command of a killed script can still write its last file here.
    if (!keep) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function refusesPictureGoneAtMark({ payload, noPhoto = false }, shown) {
  const { out, state } = await publish({ site: { dropAt: "mark", noPhoto }, payload });
  assert.equal(state.dropped, true);
  const typed = state.commands.some((command) => command.startsWith("keyboard"));
  assert.deepEqual([out.success, out.errorCode, typed, state.posted], [false, "upload_failed", false, false]);
  assert.match(out.error, new RegExp(`shows ${shown} media files`));
}

const cases = {
  "a dry run fills the composer as the signed-in member and doesn't post": async () => {
    const { out, state } = await publish({ dryRun: true });
    assert.deepEqual([out.success, out.dryRun, out.handle], [true, true, "/in/session-owner"]);
    assert.deepEqual(state.clicks, ["start", "editor"]);
    assert.ok(state.html.includes("Second"));
  },
  "publishes and reports the new post's link, not another post in the feed": async () => {
    const { out, state } = await publish({ payload: { expectedHandle: "https://www.linkedin.com/in/Session-Owner/" } });
    assert.deepEqual([out.success, out.platformUrl, out.platformPostId], [true, NEW_POST, "7123456789"]);
    assert.deepEqual(state.clicks, ["start", "editor", "post"]);
  },
  "publishes on the older markup": async () => {
    const { out } = await publish({ site: { oldMarkup: true } });
    assert.deepEqual([out.success, out.platformUrl], [true, NEW_POST]);
  },
  "confirms the picture before it writes the text": async () => {
    const { out, state } = await publish({ payload: { mediaPaths: ["/tmp/a.png"] } });
    assert.equal(out.success, true);
    assert.deepEqual(state.clicks, ["start", "media", "next", "editor", "post"]);
    const at = (part) => state.commands.findIndex((command) => command.includes(part));
    const confirmed = state.commands.findIndex((command, i) => i > at("upload") && command.includes("const composer"));
    assert.ok(at("upload") > 0 && confirmed > 0 && confirmed < at("keyboard"), state.commands.join("\n"));
  },
  "without a link to the new post the result stays uncertain": async () => {
    const { out, state } = await publish({ site: { noToast: true } });
    assert.deepEqual([out.success, out.postSubmitted, out.errorCode], [false, true, "verify_uncertain"]);
    assert.equal(state.posted, true);
  },
  "gives Signals' blank tab back after a verified post, and only then": async () => {
    const [posted, unverified, refused, otherTab] = await Promise.all([
      publish({ site: { startUrl: BLANK } }),
      publish({ site: { startUrl: BLANK, noToast: true } }),
      publish({ site: { startUrl: BLANK, postDisabled: true } }),
      publish({ site: { startUrl: "https://www.linkedin.com/messaging/" } }),
    ]);
    assert.deepEqual([posted.out.success, posted.out.platformUrl, posted.state.url], [true, NEW_POST, BLANK]);
    assert.deepEqual([unverified.out.errorCode, unverified.state.url], ["verify_uncertain", FEED]);
    assert.deepEqual([refused.out.errorCode, refused.state.url], ["post_button_disabled", FEED]);
    assert.deepEqual([otherTab.out.success, otherTab.state.url], [true, FEED]);
  },
  "names the member itself when the job expects nobody in particular": async () => {
    const { out } = await publish({ dryRun: true, payload: { expectedHandle: undefined } });
    assert.equal(out.handle, "/in/session-owner");
  },
  "refuses another member, even when the feed links to the expected one": async () => {
    const { out, state } = await publish({ site: { self: "someone-else", feedProfile: "session-owner" } });
    assert.deepEqual([out.success, out.errorCode, out.detectedHandle], [false, "wrong_account", "someone-else"]);
    assert.deepEqual(state.clicks, []);
  },
  "refuses a signed-out session": async () => {
    const { out, state } = await publish({ site: { self: "" } });
    assert.deepEqual([out.success, out.errorCode], [false, "session_expired"]);
    assert.deepEqual(state.clicks, []);
  },
  "takes every sign-in page for signed out": async () => {
    const pages = ["", "login", "uas/login?x=1", "signup/cold-join", "checkpoint/challenge/1", "authwall?trk=x"];
    const results = await Promise.all(pages.map((page) => publish({ site: { selfUrl: `https://www.linkedin.com/${page}` } })));
    assert.deepEqual(results.map(({ out }) => out.errorCode), pages.map(() => "session_expired"));
  },
  "reads a member only from the path of a LinkedIn address": async () => {
    const pages = ["https://www.linkedin.com/feed/?next=/in/session-owner/", "https://example.com/in/session-owner/"];
    const results = await Promise.all(pages.map((page) => publish({ site: { selfUrl: page } })));
    assert.deepEqual(results.map(({ out }) => [out.success, out.errorCode]), pages.map(() => [false, "unknown"]));
  },
  "refuses when the member can't be read": async () => {
    const { out, state } = await publish({ site: { selfUrl: "https://www.linkedin.com/feed/", feedProfile: "session-owner" } });
    assert.deepEqual([out.success, out.errorCode], [false, "unknown"]);
    assert.match(out.error, /Could not read which LinkedIn member/);
    assert.deepEqual(state.clicks, []);
  },
  "doesn't post an empty editor": async () => {
    const { out, state } = await publish({ site: { typed: "" } });
    assert.deepEqual([out.success, out.errorCode, state.posted], [false, "tiptap_desync", false]);
  },
  "a failure after the click never looks like one that may be tried again": async () => {
    for (const failAfterPost of ["click", "wait", "eval"]) {
      const { out, state, stderr } = await publish({ site: { startUrl: BLANK, failAfterPost } });
      assert.deepEqual(
        [out.success, out.postSubmitted, out.errorCode, out.handle, state.posted, state.url],
        [false, true, "verify_uncertain", "/in/session-owner", true, FEED],
        failAfterPost,
      );
      assert.match(out.error, /do not click Post again/);
      assert.match(stderr, /^linkedin-publish: clicking Post; from here on the post may be out$/m);
    }
  },
  "posts only the text of the job": async () => {
    const wrong = [{ draft: "An old draft" }, { typed: "First line" }, { typed: 'Second "quoted" line\nFirst line' }];
    for (const site of wrong) {
      const { out, state, stderr } = await publish({ site });
      assert.deepEqual([out.success, out.postSubmitted, out.errorCode, state.posted], [false, undefined, "tiptap_desync", false]);
      assert.doesNotMatch(stderr, /clicking Post/);
    }
  },
  "takes an activity, share or ugcPost link, and no link without an ID": async () => {
    const links = {
      "https://www.linkedin.com/feed/update/urn:li:share:72001/": "72001",
      "https://www.linkedin.com/feed/update/urn%3Ali%3AugcPost%3A72002/": "72002",
      "https://www.linkedin.com/posts/session-owner_activity-7555123456789012345-abcd": "7555123456789012345",
      "https://www.linkedin.com/posts/owner_our-market-share-50-percent-activity-7555123456789012345-abcd":
        "7555123456789012345",
    };
    for (const [newPost, id] of Object.entries(links)) {
      const { out } = await publish({ site: { newPost } });
      assert.deepEqual([out.success, out.platformPostId, out.platformUrl], [true, id, newPost]);
    }
    const without = [
      "https://www.linkedin.com/feed/update/",
      "https://www.linkedin.com/feed/update/?x=urn:li:activity:7666",
      "https://www.linkedin.com/posts/owner_activity-3-of-the-week",
    ];
    for (const newPost of without) {
      const { out } = await publish({ site: { newPost } });
      assert.deepEqual([out.success, out.postSubmitted, out.errorCode], [false, true, "verify_uncertain"], newPost);
    }
  },
  "never takes a new post in the feed for its own": async () => {
    const feedPostAfter = "https://www.linkedin.com/feed/update/urn:li:activity:999/";
    const { out } = await publish({ site: { noToast: true, feedPostAfter } });
    assert.deepEqual([out.success, out.errorCode], [false, "verify_uncertain"]);
    const both = await publish({ site: { feedPostAfter } });
    assert.deepEqual([both.out.success, both.out.platformUrl], [true, NEW_POST]);
  },
  "stops before the click when it can't read LinkedIn's messages": async () => {
    const { out, state } = await publish({ site: { linksFail: true } });
    assert.deepEqual([out.success, out.postSubmitted, out.errorCode, state.posted], [false, undefined, "unknown", false]);
  },
  "uses only the composer's media button": async () => {
    const { out, state } = await publish({ site: { mediaInFeed: true }, payload: { mediaPaths: ["/tmp/a.png"] } });
    assert.deepEqual([out.success, out.errorCode, state.clicks], [false, "timeout", ["start"]]);
  },
  "doesn't post without the picture, and takes no link preview for it": async () => {
    for (const text of [TEXT, "Read https://example.com/news"]) {
      const { out, state } = await publish({ site: { attached: 0 }, payload: { text, mediaPaths: ["/tmp/a.png"] } });
      assert.deepEqual([out.success, out.errorCode, state.posted], [false, "upload_failed", false], text);
      assert.match(out.error, /shows 0 of 1 media files/);
    }
    const { out } = await publish({ payload: { text: "Read https://example.com/news", mediaPaths: ["/tmp/a.png"] } });
    assert.equal(out.success, true);
  },
  "doesn't post when the picture goes again while the text is typed, with or without a link": async () => {
    for (const text of [TEXT, "Read https://example.com/news"]) {
      const payload = { text, mediaPaths: ["/tmp/a.png"] };
      const [gone, redrawn] = await Promise.all([
        publish({ site: { dropOnTyping: true }, payload }),
        publish({ site: { redrawOnTyping: true }, payload }),
      ]);
      assert.deepEqual([gone.out.success, gone.out.errorCode, gone.state.posted], [false, "upload_failed", false], text);
      assert.match(gone.out.error, /no longer in the LinkedIn composer/);
      assert.equal(redrawn.out.success, true, text);
    }
  },
  "uploads several files at once and posts only when all of them are there": async () => {
    const payload = { mediaPaths: ["/tmp/a.png", "/tmp/b.png"] };
    const [all, one] = await Promise.all([publish({ payload }), publish({ payload, site: { attached: 1 } })]);
    assert.equal(all.out.success, true);
    assert.deepEqual(all.state.commands.filter((command) => command.startsWith("upload")), ['upload input[type="file"] /tmp/a.png /tmp/b.png']);
    assert.deepEqual([one.out.success, one.out.errorCode, one.state.posted], [false, "upload_failed", false]);
    assert.match(one.out.error, /shows 1 of 2 media files/);
  },
  "writes and posts nothing when the only picture goes right before the script marks it": async () => {
    const payload = { mediaPaths: ["/tmp/a.png"] };
    await refusesPictureGoneAtMark({ payload, noPhoto: true }, "0 of 1");
    await refusesPictureGoneAtMark({ payload }, "0 of 1");
    assert.equal((await publish({ site: { noPhoto: true }, payload })).out.success, true);
  },
  "writes and posts nothing when one of two pictures goes right before the script marks them": async () => {
    await refusesPictureGoneAtMark({ payload: { mediaPaths: ["/tmp/a.png", "/tmp/b.png"] } }, "1 of 2");
  },
  "looks for the pictures last, right before the click on Post": async () => {
    const { out, state } = await publish({ site: { dropAt: "messages" }, payload: { mediaPaths: ["/tmp/a.png"] } });
    assert.deepEqual([state.dropped, out.success, out.errorCode, state.posted], [true, false, "upload_failed", false]);
    const { state: posted } = await publish({ payload: { mediaPaths: ["/tmp/a.png"] } });
    const click = posted.commands.findLastIndex((command) => command.startsWith("click"));
    assert.match(posted.commands[click - 1], /^eval .*\n.*const composer/);
  },
  "waits for LinkedIn's message when it comes late": async () => {
    const { out, state } = await publish({ site: { toastAfter: 3 } });
    assert.deepEqual([out.success, out.platformUrl, state.reads], [true, NEW_POST, 4]);
  },
  "in another language it finds buttons by class, and stops without posting when there is none": async () => {
    const { out, state } = await publish({ site: { german: true } });
    assert.deepEqual([out.success, out.errorCode, state.clicks], [false, "timeout", []]);
    assert.equal((await publish({ site: { german: true, oldMarkup: true } })).out.success, true);
  },
  "doesn't click a disabled Post button": async () => {
    const { out, state } = await publish({ site: { postDisabled: true } });
    assert.deepEqual([out.success, out.errorCode, state.posted], [false, "post_button_disabled", false]);
  },
};

const { OPENS_MENU, isAuthorName, isSameText } = createRequire(import.meta.url)("../.claude/skills/signals-publish/scripts/linkedin-repost-page.cjs");
const SOURCE = "https://www.linkedin.com/feed/update/urn:li:activity:7300000000000000001/";
const REPOST = { kind: "quote", sourcePostUrl: SOURCE, sourcePost: { author: "Alex Example", opening: "Most teams measure the wrong thing. Here is" } };
const repost = ({ site, payload, ...rest } = {}) => publish({ site, payload: { ...REPOST, ...payload }, ...rest });
const REPOST_CLICKS = ["repost", "with-thoughts", "editor", "post"];

/** Post wasn't clicked, the result says why, and no run holds the job. */
async function stopsBeforePost(site, errorCode, message, clicks = [], payload = {}) {
  const { out, state, isTaken, asked } = await repost({ site, payload });
  const name = JSON.stringify({ site, payload });
  assert.deepEqual([out.success, out.postSubmitted, out.errorCode, state.posted], [false, undefined, errorCode, false], `${name} ${out.error}`);
  assert.match(out.error, message, name);
  assert.deepEqual(state.clicks, clicks, name);
  assert.deepEqual([isTaken, asked], [false, clicks.length > 0 ? ["take", "give_back"] : []], name);
}

/** The repost may be out: the result says so, invites no other try, and the job stays taken. */
async function staysUncertain(options, message) {
  const run = await repost(options);
  const name = JSON.stringify(options);
  assert.deepEqual([run.out.success, run.out.postSubmitted, run.out.errorCode], [false, true, "verify_uncertain"], `${name} ${run.out.error}`);
  assert.match(run.out.error, message, name);
  assert.doesNotMatch(run.out.error, /nothing was posted|try again/i, name);
  if (!options.dryRun) assert.deepEqual([run.isTaken, run.asked.includes("give_back")], [true, false], name);
  return run;
}

/** A folder for several runs of the same job. */
async function inOneWorld(run) {
  const keep = mkdtempSync(join(tmpdir(), "linkedin-publish-"));
  try {
    await run(keep);
  } finally {
    rmSync(keep, { recursive: true, force: true });
  }
}

Object.assign(cases, {
  "a repost goes above the approved post, and its new link is proven": async () => {
    const { out, state } = await repost({ site: { startUrl: BLANK } });
    assert.deepEqual([out.success, out.platformUrl, out.platformPostId, out.handle], [true, NEW_POST, "7123456789", "/in/session-owner"]);
    assert.deepEqual(state.clicks, REPOST_CLICKS);
    // Only the approved post and, once, the address from LinkedIn's message; then the blank tab again.
    assert.deepEqual(state.opened, ["https://www.linkedin.com/in/me/", SOURCE, NEW_POST, BLANK]);
  },
  "a dry run of a repost does everything but the click on Post": async () => {
    const { out, state } = await repost({ dryRun: true });
    assert.deepEqual([out.success, out.dryRun, state.posted], [true, true, false]);
    assert.deepEqual(state.clicks, REPOST_CLICKS.slice(0, 3));
    assert.ok(state.html.includes("Second"));
  },
  "never clicks the entry that reposts at once, nor a button that may do so": async () => {
    const aroundButton = 'aria-expanded="false" aria-haspopup="menu"';
    for (const site of [
      { plainButton: true }, { plainButton: true, aroundButton }, { plainButton: true, popup: "false", aroundButton },
      { popup: "false" }, { popup: "dialog", aroundButton },
    ]) {
      const [{ out, state }] = await Promise.all([
        repost({ site, dryRun: true }), stopsBeforePost(site, "source_unavailable", /doesn't say that it opens a menu/),
      ]);
      assert.deepEqual([out.success, out.errorCode, state.clicks], [false, "source_unavailable", []], JSON.stringify(site));
    }
    for (const site of [{ popup: "true" }, { popup: "menu", aroundButton: 'aria-haspopup="false"' }]) {
      assert.deepEqual((await repost({ site: { plainButton: true, ...site } })).state.clicks, REPOST_CLICKS, JSON.stringify(site));
    }
    await stopsBeforePost({ entries: 2 }, "unknown", /2 times/, ["repost"]);
  },
  "a button opens a menu only by its own aria-haspopup, or by its aria-expanded without one": () => {
    const { document } = new Window();
    const values = [null, "", "true", "false", "menu", "dialog", "listbox", "tree", "grid", "MENU", " menu", "undefined"];
    const opening = values.flatMap((popup) => values.map((expanded) => {
      const button = document.createElement("button");
      button.innerHTML = '<span aria-haspopup="menu" aria-expanded="false">Repost</span>';
      if (popup !== null) button.setAttribute("aria-haspopup", popup);
      if (expanded !== null) button.setAttribute("aria-expanded", expanded);
      return button.matches(OPENS_MENU) ? [popup, expanded] : null;
    })).filter(Boolean);
    assert.deepEqual(opening, [[null, "true"], [null, "false"], ...["true", "menu"].flatMap((popup) => values.map((expanded) => [popup, expanded]))]);
  },
  "doesn't click Repost when the button has changed since the first look": async () => {
    const site = { menuGoneAfter: 1 };
    const [run, dry] = await Promise.all([repost({ site }), repost({ site, dryRun: true })]);
    for (const { out, state } of [run, dry]) {
      assert.deepEqual([out.success, out.postSubmitted, out.errorCode, state.clicks], [false, undefined, "source_unavailable", []]);
      assert.match(out.error, /doesn't say that it opens a menu.*Nothing was posted/);
    }
    assert.deepEqual([run.asked, run.isTaken, dry.marks], [["take", "give_back"], false, []]);
    const last = await staysUncertain({ site: { menuGoneAfter: 2 } }, /./);
    assert.deepEqual(last.state.clicks, []);
  },
  "without a menu after the click on Repost the result is uncertain": async () => {
    for (const site of [{ noMenu: true }, { entries: 0 }]) {
      const { state, stderr } = await staysUncertain({ site }, /LinkedIn Repost was clicked.*do not click Repost again/);
      assert.deepEqual(state.clicks, ["repost"]);
      assert.match(stderr, /clicking Repost/);
    }
  },
  "asks Signals for the job right before the click on Repost, and keeps it after Post": async () => {
    const { asked, isTaken, urls, marks } = await repost();
    assert.deepEqual([asked, isTaken, marks], [["take"], true, []]);
    assert.ok(urls[0].endsWith("/api/content/publish-jobs/job-li?adapter=linkedin-quote"), urls[0]);
    assert.ok(urls.every((url) => url.startsWith("http://127.0.0.1:3010/")));
    const plain = await publish();
    assert.deepEqual([plain.out.success, plain.asked, plain.isTaken], [true, [], false]);
    assert.ok(plain.urls[0].endsWith("/api/content/publish-jobs/job-li"));
  },
  "clicks nothing while another run holds the job": async () => {
    const { state, asked } = await staysUncertain({ taken: true }, /Another run.*This run clicked nothing/);
    assert.deepEqual([state.clicks, state.commands, asked], [[], [], []]);
  },
  "clicks nothing when another run takes the job after this one has looked": async () => {
    const { state, asked } = await staysUncertain({ trouble: { take: "other run first" } }, /Another run.*This run clicked nothing/);
    assert.deepEqual([state.clicks, asked], [[], ["take"]]);
  },
  "clicks nothing without a clear yes from Signals": async () => {
    for (const [how, isTaken, note] of [["refused", false, false], ["error", false, true], ["no answer", false, true], ["lost", false, false]]) {
      const { out, state, ...after } = await repost({ trouble: { take: how } });
      assert.deepEqual([out.success, out.postSubmitted, out.errorCode, state.clicks], [false, undefined, "unknown", []], how);
      assert.match(out.error, /didn't give the job to this run.*Nothing was posted\./, how);
      assert.deepEqual([after.isTaken, /may be out/.test(out.error)], [isTaken, note], how);
      assert.deepEqual(after.asked, how === "refused" ? ["take"] : ["take", "give_back"], how);
    }
  },
  "says so when it can't give the job back, and doesn't ask twice": async () => {
    for (const how of ["error", "no answer"]) {
      const { out, asked, isTaken } = await repost({ site: { postDisabled: true }, trouble: { give_back: how } });
      assert.deepEqual([out.errorCode, asked, isTaken], ["post_button_disabled", ["take", "give_back"], true]);
      assert.match(out.error, /Signals didn't confirm that this run is over/);
    }
    // After a clear yes, a refusal is an answer.
    const { out, asked } = await repost({ site: { postDisabled: true }, trouble: { give_back: "refused" } });
    assert.deepEqual(asked, ["take", "give_back"]);
    assert.doesNotMatch(out.error, /didn't confirm/);
  },
  "a run that was cut off after a click that may post is never repeated": async () => {
    for (const [killAt, posts] of [["repost", undefined], ["with-thoughts", undefined], ["post", 1]]) await inOneWorld(async (keep) => {
      const first = await repost({ keep, site: { killAt } });
      assert.deepEqual([first.out, first.isTaken], [null, true], killAt);
      const { state } = await staysUncertain({ keep }, /Another run/);
      assert.deepEqual([state.posts, state.clicks.at(-1)], [posts, killAt]);
    });
  },
  "a stopped run can be repeated, also after a dry run": async () => {
    await inOneWorld(async (keep) => {
      assert.equal((await repost({ keep, dryRun: true })).out.success, true);
      assert.equal((await repost({ keep, site: { entries: 2 } })).out.errorCode, "unknown");
      const { out, state } = await repost({ keep });
      assert.deepEqual([out.success, state.posts], [true, 1]);
    });
  },
  "a dry run asks Signals for nothing, and its click on Repost counts for every later run": async () => {
    const dry = await repost({ dryRun: true });
    assert.deepEqual([dry.out.success, dry.urls, dry.marks], [true, [], []]);
    const noMenu = await staysUncertain({ dryRun: true, site: { noMenu: true } }, /LinkedIn Repost was clicked/);
    assert.deepEqual(noMenu.marks, [markName("item-li")]);
    for (const dryRun of [false, true]) {
      const { state } = await staysUncertain({ dryRun, mark: "item-li", payload: { jobId: "a-later-job" } }, /Another run/);
      assert.deepEqual(state.clicks, []);
    }
    const [other, plain] = await Promise.all([repost({ mark: "another-item" }), publish({ mark: "item-li" })]);
    assert.deepEqual([other.out.success, plain.out.success], [true, true]);
  },
  "opens the new post only on linkedin.com itself": async () => {
    const { out, state } = await repost({ site: { newPost: "https://evil.linkedin.com/feed/update/urn:li:activity:7123456789/" } });
    assert.deepEqual([out.errorCode, state.opened.length], ["verify_uncertain", 2]);
  },
  "stops when the page isn't the approved post": async () => {
    await stopsBeforePost({ gone: true }, "source_unavailable", /may be deleted, private or not visible/);
    await stopsBeforePost({ author: "Alex Example Smith" }, "source_unavailable", /another author/);
    await stopsBeforePost({ text: "Something else that this person wrote on another day." }, "source_unavailable", /approved first words/);
    await stopsBeforePost({ postUrl: "https://www.linkedin.com/feed/update/urn:li:activity:7300000000000000002/" }, "source_unavailable", /another post/);
    await stopsBeforePost({ urn: "urn:li:activity:7300000000000000002" }, "source_unavailable", /another post/);
    await stopsBeforePost({ postUrl: "https://www.linkedin.com/feed/" }, "source_unavailable", /doesn't say which post/);
    await stopsBeforePost({ postUrl: "https://example.com/feed/update/urn:li:activity:7300000000000000001/" }, "source_unavailable", /didn't open on LinkedIn/);
    await stopsBeforePost({ text: "Something else entirely.", comment: "Most teams measure the wrong thing. Here is what we changed." }, "source_unavailable", /approved first words/);
    await stopsBeforePost({ author: "Kim Other", commenter: "Alex Example" }, "source_unavailable", /another author/);
    await stopsBeforePost({ author: "Kim Other", reactedBy: "Alex Example" }, "source_unavailable", /another author/);
    await stopsBeforePost({ noAuthorLink: true, commenter: "Alex Example" }, "source_unavailable", /another author/);
    await stopsBeforePost({ noAuthorLink: true, noReactions: true, commenter: "Alex Example" }, "source_unavailable", /another author/);
    await stopsBeforePost({ menuInPage: true }, "source_unavailable", /already in the page/);
    await stopsBeforePost({ related: true }, "source_unavailable", /more than one post/);
    await stopsBeforePost({ postUrl: "https://www.linkedin.com/authwall?x=1" }, "session_expired", /isn't signed in/);
  },
  "takes the same post under its share number, and a button whose label says more": async () => {
    const { out, state } = await repost({ site: { postUrl: "https://www.linkedin.com/feed/update/urn:li:share:7299999999999999999/", buttonLabel: "Repost this post" } });
    assert.deepEqual([out.success, state.clicks], [true, REPOST_CLICKS]);
  },
  "a post without a text needs its number, on the page and in the window": async () => {
    const payload = { sourcePost: { author: "Alex Example", opening: "" } };
    const share = "https://www.linkedin.com/feed/update/urn:li:share:7299999999999999999/";
    assert.equal((await repost({ site: { text: "" }, payload })).out.success, true);
    await stopsBeforePost({ text: "", postUrl: share }, "source_unavailable", /has no text/, [], payload);
    await stopsBeforePost({ text: "", cardLink: share }, "source_unavailable", /doesn't show the approved post/, REPOST_CLICKS.slice(0, 3), payload);
  },
  "posts only while the window shows the approved post below the text": async () => {
    for (const [site, message] of [
      [{ noCard: true }, /approved author/],
      [{ noCard: true, above: "<p>Alex Example</p><p>Most teams measure the wrong thing. Here is what we changed.</p>" }, /approved author/],
      [{ cardAuthor: "Kim Other" }, /approved author/],
      [{ cardText: "The original post that Alex had reposted." }, /approved post/],
      [{ cardLink: SOURCE.replace("0001/", "0002/") }, /another post/],
    ]) await stopsBeforePost(site, "source_unavailable", message, REPOST_CLICKS.slice(0, 3));
    assert.equal((await repost({ site: { cardText: "Most teams measure the wrong thing. Here…more" } })).out.success, true);
  },
  "writes in the repost's own window, not in the comment field of the page": async () => {
    const { out, state } = await repost({ site: { commentDraft: "A comment" }, dryRun: true });
    assert.equal(out.success, true);
    assert.ok(!state.clicks.includes("comment"));
    await stopsBeforePost({ fields: 2 }, "timeout", /one text field/, REPOST_CLICKS.slice(0, 2));
    await stopsBeforePost({ draft: "An old draft" }, "tiptap_desync", /another text/, REPOST_CLICKS.slice(0, 3));
    await stopsBeforePost({ postDisabled: true }, "post_button_disabled", /disabled/, REPOST_CLICKS.slice(0, 3));
  },
  "takes a short beginning before a link only from the page with the approved number": async () => {
    const payload = { sourcePost: { author: "Alex Example", opening: "Read our new report:" } };
    const text = "Read our new report: https://lnkd.in/abc";
    assert.equal((await repost({ site: { text }, payload })).out.success, true);
    const share = "https://www.linkedin.com/feed/update/urn:li:share:7299999999999999999/";
    await stopsBeforePost({ text, postUrl: share }, "source_unavailable", /approved first words/, [], payload);
    await stopsBeforePost({ text: "Read our new report: it is out" }, "source_unavailable", /approved first words/, [], payload);
  },
  "says that a repost is there only when its page shows the text and the approved author": async () => {
    const opensNothingElse = [];
    for (const [site, message, opened] of [
      [{ noToast: true }, /no link to it/, 0],
      [{ newPost: SOURCE }, /links to the reposted post/, 0],
      [{ repostGone: true }, /doesn't show its text/, 1],
      [{ repostText: "Other words" }, /doesn't show its text/, 1],
      [{ repostAuthor: "Kim Other" }, /doesn't show the approved author/, 1],
      [{ repostAuthor: "Kim Other", repostHeader: "Alex Example" }, /doesn't show the approved author/, 1],
      [{ repostUrl: "https://www.linkedin.com/authwall?x=1" }, /asked for a sign-in when the new repost was opened/, 1],
      [{ repostUrl: "https://www.linkedin.com/login" }, /asked for a sign-in/, 1],
      [{ repostUrl: "https://example.com/" }, /didn't open on LinkedIn/, 1],
      [{ noUrlAfterPost: true }, /didn't open on LinkedIn/, 1],
      ...["click", "eval", "open", "wait"].map((command) => [{ failAfterPost: command }, /Target closed/, 0]),
    ]) {
      const { out, state } = await staysUncertain({ site }, message);
      assert.equal(state.posts, 1, JSON.stringify(site));
      assert.match(out.error, /do not click Post again/);
      const after = state.opened.slice(2);
      assert.equal(after.length, opened, JSON.stringify(after));
      opensNothingElse.push(...after);
    }
    assert.ok(opensNothingElse.every((url) => url === NEW_POST));
    const text = "This is what we saw last week, too, in three teams.";
    await staysUncertain({ payload: { text }, site: { repostText: `${text} And more.` } }, /doesn't show its text/);
  },
  "refuses a payload that isn't an approved repost before it opens anything": async () => {
    for (const payload of [
      { kind: "repost" }, { sourcePost: undefined }, { sourcePost: { author: " ", opening: "x" } }, { sourcePost: { author: "Alex Example" } },
      { sourcePostUrl: "https://lnkd.in/abc" }, { sourcePostUrl: `${SOURCE}?utm=1` }, { mediaPaths: ["/tmp/a.png"] }, { text: " " },
    ]) await stopsBeforePost({}, "unknown", /./, [], payload);
  },
  "compares names and first words strictly": async () => {
    const LONG = "Most teams measure the wrong thing. Here is what we changed.";
    for (const [shown, known, whole, expected] of [
      [LONG, "Most teams measure the wrong thing. Here", false, true],
      [LONG, "Most teams measure", false, false],
      ["Short post", "Short post", false, true],
      ["Short  post 🎉", "Short post", false, true],
      ["Most teams measure\nthe wrong thing.\nHere is what we changed.", LONG, true, true],
      ["Most teams measure the wrong thing. Here…see more", LONG, true, true],
      ["Most teams measure the wrong thing. Here", LONG, true, false],
      ["Most teams measure the wrong thing. Here", LONG, false, false],
      [`${LONG} And more`, LONG, true, false],
      ["Read what we found out in these two years: https://lnkd.in/x now", "Read what we found out in these two years: https://example.com/a", true, true],
      ["https://lnkd.in/x", "https://example.com/a", false, false],
      ["", "", false, false],
      ["That’s “it”", "That's \"it\"", false, true],
      ["\u2066Short\u2069 po\u00ADst\u200F", "Short\u2060 post", false, true],
      ["Step  done", "Step 1\uFE0F\u20E3 done", false, true],
      ["Read this: https://lnkd.in/x", "Read this:", false, false],
    ]) assert.equal(isSameText(shown, known, whole), expected, JSON.stringify([shown, known, whole]));
    assert.equal(isAuthorName("Kim O’Neil", "Kim O'Neil"), true);
    for (const [shown, expected] of [
      ["Alex Example", true], ["Alex ExampleAlex Example", true], ["Alex Example • 2nd", true], ["Alex Example, PhD", true],
      ["Alex Example Smith", false], ["Dr. Alex Example", false], ["Alex Examples", false], ["", false],
    ]) assert.equal(isAuthorName(shown, "Alex Example"), expected, shown);
  },
});

const queue = Object.entries(cases);
let failures = 0;
async function worker() {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [name, run] = next;
    try {
      await run();
      console.log(`ok - ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`not ok - ${name}\n${error.message}`);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
if (failures > 0) {
  console.error(`${failures} linkedin-publish test(s) failed`);
  process.exit(1);
}
console.log("linkedin-publish tests passed");
