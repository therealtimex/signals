#!/usr/bin/env node
/**
 * linkedin-publish.cjs against a fake agent-browser whose pages are a real DOM: LinkedIn's current
 * feed (no account navigation, buttons known only by their label) and the older markup.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, ".claude/skills/signals-publish/scripts/linkedin-publish.cjs");
const fakeAb = join(root, "scripts/fixtures/fake-agent-browser-linkedin.cjs");
const fakeFetch = join(root, "scripts/fixtures/fake-signals-publish-fetch.cjs");
const TEXT = 'First line\n\nSecond "quoted" line';
const NEW_POST = "https://www.linkedin.com/feed/update/urn:li:activity:7123456789/";
const BLANK = "about:blank#signals-own-tab";
const FEED = "https://www.linkedin.com/feed/";

async function publish({ site = {}, payload = {}, dryRun = false, speed = 10 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "linkedin-publish-"));
  try {
    const payloadPath = join(dir, "payload.json");
    const stateFile = join(dir, "state.json");
    // The script waits up to 15 s for something that never comes: let its clock run faster.
    const clock = join(dir, "clock.cjs");
    writeFileSync(clock, `const now = Date.now, start = now(); Date.now = () => start + (now() - start) * ${speed};`);
    writeFileSync(payloadPath, JSON.stringify({
      jobId: "job-li", contentItemId: "item-li", targetId: "tgt-li", text: TEXT,
      expectedHandle: "/in/session-owner", ...payload,
    }));
    const child = spawn(process.execPath, [script, "--port", "9222", "--payload", payloadPath, ...(dryRun ? ["--dry-run"] : [])], {
      env: {
        ...process.env,
        AGENT_BROWSER_BIN: process.execPath,
        AGENT_BROWSER_BIN_ARGS: fakeAb,
        FAKE_AB_STATE_FILE: stateFile,
        FAKE_LI: JSON.stringify(site),
        FAKE_SIGNALS_PUBLISH_PAYLOAD_FILE: payloadPath,
        SIGNALS_BASE_URL: "http://127.0.0.1:3010",
        NODE_OPTIONS: `--require ${JSON.stringify(fakeFetch)} --require ${JSON.stringify(clock)}`,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { clicks: [] };
    return { out: JSON.parse(stdout.trim().split("\n").pop() || "null"), state, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
    const { out, state } = await publish({ site: { toastAfter: 3 }, speed: 1 });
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
