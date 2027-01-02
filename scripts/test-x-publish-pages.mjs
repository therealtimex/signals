#!/usr/bin/env node
/**
 * x-publish.cjs on pages of X's old and new design in a real DOM (fixtures/fake-agent-browser-x.cjs).
 * With an argument, only the cases whose name contains it run.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { closeWithLimit } from "./lib/child-with-limit.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = (name) => join(root, "scripts/fixtures", name);
const TEXT = 'Launch day!\n\nWe wrote "everything" down.';

/** `isRepeated`: the script runs twice in the same browser, and the second result counts. */
async function run({ site = {}, payload = {}, dryRun = false, isRepeated = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "x-pages-"));
  try {
    const [payloadPath, stateFile] = [join(dir, "payload.json"), join(dir, "state.json")];
    writeFileSync(payloadPath, JSON.stringify({
      jobId: "job-x", contentItemId: "item-x", targetId: "tgt_test_x", text: TEXT, expectedHandle: "@SmokeUser", ...payload,
    }));
    const script = join(root, ".claude/skills/signals-publish/scripts/x-publish.cjs");
    const start = () => spawn(process.execPath, [script, "--port", "9222", "--payload", payloadPath, ...(dryRun ? ["--dry-run"] : [])], {
      env: {
        ...process.env,
        AGENT_BROWSER_BIN: process.execPath,
        AGENT_BROWSER_BIN_ARGS: fixture("fake-agent-browser-x.cjs"),
        FAKE_AB_STATE_FILE: stateFile,
        FAKE_X: JSON.stringify(site),
        FAKE_SIGNALS_PUBLISH_PAYLOAD_FILE: payloadPath,
        SIGNALS_BASE_URL: "http://127.0.0.1:3010",
        NODE_OPTIONS: ["fake-signals-publish-fetch.cjs", "clock-moved-by-waits.cjs"].map((name) => `--require ${JSON.stringify(fixture(name))}`).join(" "),
      },
    });
    if (isRepeated) {
      const first = start();
      first.stdout.resume();
      await closeWithLimit(first, { timeout: 120_000, input: JSON.stringify({ site, payload }) });
    }
    const child = start();
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    await closeWithLimit(child, { timeout: 120_000, input: JSON.stringify({ site, payload }) });
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
    return { out: JSON.parse(stdout.trim().split("\n").pop() || "null"), state };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const LONG = "A text of more than forty letters, which X can show cut in the window of a quote";
const FORTY = "abcdefghij".repeat(4);
const HINDI = "नदी के किनारे 1.5 किमी";
const RANGE = "Open 9–17, tickets 10–15 €, kids 3-5 €";
const TWO_WAYS = { quotes: ["example", "Cafe\u0301 \u2764 1"], sourceText: "Caf\u00e9 \u2764\ufe0f 1\u20e3" };
const REPOST = { kind: "repost", sourcePostUrl: "https://x.com/example/status/12345", text: undefined };
const QUOTE = { ...REPOST, kind: "quote", text: "One line" };
const sends = (state) => state.clicks.filter((click) => click?.endsWith("-send"));

async function publishes(site, payload = {}) {
  const { out, state } = await run({ site, payload });
  assert.deepEqual([out.success, out.error, sends(state)], [true, undefined, ["window-send"]], JSON.stringify(out));
  const text = payload.text ?? TEXT;
  // The old text box of the test page keeps no empty lines.
  assert.equal(state.posts[0].text, site.design === "old" ? text.replace(/\n+/g, "\n") : text);
  assert.equal(state.posts[0].isUploading, false, "sent before the upload was over");
  assert.equal(state.isWatchLeft, undefined, "the listener was still there when the page was left");
  assert.deepEqual([out.platformPostId, out.platformUrl], [state.posts[0].id, `https://x.com/smokeuser/status/${state.posts[0].id}`]);
  return state;
}

/** Stops for this reason, without a click on any button that sends. `typed`: whether it may have typed before. */
async function stops(site, reason, { payload, errorCode = "unknown", typed = false } = {}) {
  const { out, state } = await run({ site, payload });
  assert.deepEqual([out.success, out.errorCode, out.postSubmitted, sends(state)], [false, errorCode, undefined, []], JSON.stringify(out));
  assert.match(out.error, reason);
  assert.match(out.error, /Nothing was sent\.$/);
  if (!typed) assert.equal(state.commands.some((command) => command.startsWith("keyboard")), false, "typed before it stopped");
}

const cases = {
  "publishes on the new design, in the window and not in the box outside": async () => {
    const state = await publishes({});
    assert.equal(state.typedInto, "window-box");
  },
  "publishes on the old design": () => publishes({ design: "old" }),
  "uses the old marks when a page has both": () => publishes({ design: "both" }, { text: "One line" }),
  "a dry run fills the window and doesn't send": async () => {
    const { out, state } = await run({ dryRun: true });
    assert.deepEqual([out.success, out.dryRun, out.handle, sends(state)], [true, true, "@SmokeUser", []]);
    assert.equal(state.typedInto, "window-box");
  },
  "takes the account from the profile link of the new design": async () => {
    const { out } = await run({ dryRun: true, payload: { expectedHandle: undefined } });
    assert.deepEqual([out.success, out.handle], [true, "@smokeuser"]);
  },
  "a second dry run begins with a fresh window": async () => {
    const { out } = await run({ dryRun: true, isRepeated: true, payload: { mediaPaths: ["/tmp/a.png"] } });
    assert.deepEqual([out.success, out.error], [true, undefined]);
  },
  "confirms a post however X shows its addresses": async () => {
    const texts = [
      "Launch day! https://example.com/launch", "Read https://Example.com/launch-day/notes before Friday", "Launch day!\n\nhttps://example.com/\n\n#launch",
      "Docs https://example.com/a and code https://example.com/b", "https://example.com/launch", "Look at this https://x.com/foo/status/123",
      "Details:https://example.com/launch",
    ];
    for (const text of texts) {
      for (const site of [{}, { address: "whole" }, { noCard: true }, { design: "old" }]) await publishes(site, { text });
    }
    const words = "one two three four five six seven eight nine ten eleven twelve";
    await publishes({ design: "old", address: "short" }, { text: `https://example.com/a ${words} https://x.com/foo/status/123` });
    await publishes({ noLang: true }, { text: "https://example.com/launch-day/notes @example #launch" });
  },
  "doesn't take another post with the same words for the new one": async () => {
    const [inside, last, only] = ["Read https://example.com/launch-day/notes before Friday", "Launch day! https://example.com/launch", "https://example.com/launch"];
    await publishes({ sameWords: "other" }, { text: inside });
    await publishes({ sameWords: true }, { text: last });
    for (const design of ["new", "old"]) await publishes({ design, longer: "Launch day is over" }, { text: "Launch day" });
    await publishes({ twoArticles: true }, { text: last });
    for (const text of [last, "Look at this https://x.com/foo/status/123"]) await publishes({ longer: `${text} is live` }, { text });
    await publishes({ sameWords: "other" }, { text: `${"word ".repeat(20)}https://example.com/launch-day/notes now` });
    const [long, cut] = ["https://example.com/launch-day/notes-of-the-team", { design: "old", address: "cut" }];
    await publishes(cut, { text: long });
    const unsure = [
      [long, { ...cut, longer: `${long}-and-more`, hidden: true }], [long, { ...cut, longer: `${long}-and-more` }], [long, { noCard: true, longer: `${long}-and-more`, hidden: true }],
      [inside, { sameWords: "other", hidden: true }], [last, { sameWords: true, hidden: true }], [last, { sameWords: "card" }], [only, { sameWords: "card" }],
      [only, { newer: true }], [only, { newer: true, hidden: true }], [only, { longer: "See https://example.com/launch today" }], [only, { longer: "See https://example.com/launch-day today" }],
      ["Launch day", { longer: "Launch days", hidden: true }], ["Read example.com/a", { longer: "Read example.com/a-b", hidden: true }],
    ];
    for (const [text, site] of unsure) {
      const { out } = await run({ site, payload: { text } });
      assert.deepEqual([out.success, out.errorCode], [false, "verify_uncertain"], JSON.stringify([text, site, out]));
    }
  },
  "loads the profile again when it doesn't show the new post yet": async () => {
    for (const design of ["new", "old"]) await publishes({ design, secondLoad: true }, { text: "One line" });
  },
  "doesn't load a profile again that is still empty": async () => {
    for (const design of ["new", "old"]) await publishes({ design, lateProfile: true }, { text: "One line" });
    const { out, state } = await run({ site: { lateProfile: "never" } });
    assert.deepEqual([out.errorCode, state.loads], ["verify_uncertain", 1]);
  },
  "finds the new post when the window can't be read after the click": () => publishes({ breaks: true }),
  "finds the new post when the first reading of the profile fails": async () => {
    for (const design of ["new", "old"]) await publishes({ design, profileFails: true }, { text: "One line" });
  },
  "leaves the page only when the window has closed": async () => {
    const state = await publishes({ closesLate: true });
    assert.deepEqual([state.closingLooks, state.isLeftEarly], [4, undefined]);
  },
  "confirms a post with emoji, which X can show as pictures": async () => {
    for (const design of ["new", "old"]) await publishes({ design }, { text: "Launch 🚀 day" });
  },
  "finds the new post, not a newer one that quotes it": async () => {
    for (const design of ["new", "old"]) {
      for (const site of [{ ownQuote: true }, { sameQuote: true }]) await publishes({ design, ...site }, { text: "One line" });
    }
    await publishes({ sameQuote: true }, { text: "https://example.com/launch" });
    await publishes({}, { text: "Look at this https://x.com/smokeuser/status/20" });
    for (const design of ["new", "old"]) {
      const { out } = await run({ site: { design, ownQuote: true, hidden: true }, payload: { text: "One line" } });
      assert.equal(out.errorCode, "verify_uncertain", JSON.stringify(out));
    }
  },
  "publishes on the old design when it loads slowly": () => publishes({ design: "old", slow: true }, { text: "One line" }),
  "publishes with pictures": async () => {
    for (const design of ["new", "old", "both"]) {
      const state = await publishes({ design }, { text: "One line", mediaPaths: ["/tmp/a.png", "/tmp/b.mp4"] });
      assert.equal(state.uploadedTo, "window-files");
    }
  },
  "waits for an upload that begins late": () => publishes({ upload: "late" }, { mediaPaths: ["/tmp/a.png"] }),
  "refuses another account, before and after typing": async () => {
    const wrong = { errorCode: "wrong_account" };
    const { out, state } = await run({ site: { account: "somebody" } });
    assert.deepEqual([out.errorCode, state.typedInto, state.clicks], ["wrong_account", undefined, []]);
    await stops({ accountLater: "somebody" }, /expected @SmokeUser, detected @somebody/, { ...wrong, typed: true });
    await stops({ design: "old", accountLater: "somebody" }, /detected @somebody/, { ...wrong, typed: true });
    await stops({ accountInUpload: "somebody" }, /detected @somebody/, { ...wrong, typed: true, payload: { mediaPaths: ["/tmp/a.png"] } });
    await stops({ accountInUpload: "home" }, /can no longer tell which X account/, { typed: true, payload: { mediaPaths: ["/tmp/a.png"] } });
    await stops({ noAccountLater: true }, /doesn't recognise X's page/);
  },
  "never guesses between two profile links": () => stops({ secondAccount: "somebody" }, /doesn't recognise X's page/),
  "stops when more than one element fits, or none": async () => {
    await stops({ boxes: 2 }, /2 text boxes/);
    await stops({ buttons: 2 }, /2 buttons "Post"/);
    await stops({ buttons: 0 }, /0 buttons "Post"/);
    await stops({ question: true }, /another window open/);
    await stops({ question: "typed" }, /another window open/, { typed: true });
    await stops({ inputs: 2 }, /2 fields for files/, { payload: { mediaPaths: ["/tmp/a.png"] } });
  },
  "sends only exactly the text": async () => {
    const options = { typed: true };
    await stops({ typed: "Launch day!" }, /doesn't hold exactly the text/, options);
    await stops({ typed: TEXT.replace("\n\n", "\n") }, /doesn't hold exactly the text/, options);
    await stops({ changes: true }, /exactly the text/, options);
  },
  "doesn't click a button that is off": async () => {
    for (const off of ["disabled", "aria"]) await stops({ off }, /keeps the button "Post" off\. The text may be too long/, { typed: true });
  },
  "sends only with all pictures, and none from before": async () => {
    const payload = { mediaPaths: ["/tmp/a.png", "/tmp/b.png"] };
    for (const pictures of [0, 1, 3]) await stops({ pictures }, new RegExp(`${pictures} of 2 pictures`), { payload, errorCode: "upload_failed", typed: true });
    await stops({ loses: true }, /shows 1 pictures or videos, not 2/, { payload, errorCode: "upload_failed", typed: true });
    await stops({ upload: "endless" }, /hasn't finished uploading/, { payload, errorCode: "upload_failed", typed: true });
    await stops({ upload: "blank" }, /hasn't finished uploading/, { payload, errorCode: "upload_failed", typed: true });
    await stops({ upload: "failed" }, /couldn't upload a file/, { payload, errorCode: "upload_failed", typed: true });
    await stops({ draftPicture: true }, /already holds a picture/);
    await stops({ counter: true }, /progress bar that Signals doesn't know/, { payload, errorCode: "upload_failed", typed: true });
    await publishes({ counter: true });
  },
  "says what isn't possible on the new design yet": async () => {
    await stops({}, /can't write threads on X's new design yet/, { payload: { threadTexts: ["Second"] } });
    const sourcePostUrl = "https://x.com/example/status/12345";
    await stops({}, /can't repost on X's new design yet/, { payload: { kind: "repost", sourcePostUrl } });
    await stops({}, /can't quote a post on X's new design yet/, { payload: { kind: "quote", sourcePostUrl } });
  },
  "says when the window doesn't appear in time": () => stops({ noWindow: true }, /window for the post didn't appear in time, or X has changed its page/, { errorCode: "timeout" }),
  "tells an unknown page from a missing sign-in, another language and an empty page": async () => {
    await stops({ design: "other" }, /doesn't recognise X's page. X has probably changed it/);
    await stops({ lang: "fr" }, /another language \(fr\).*only in English/);
    await stops({ design: "signed-out" }, /not logged in/, { errorCode: "session_expired" });
    for (const design of ["empty", "offline"]) await stops({ design }, /page didn't load/, { errorCode: "timeout" });
  },
  "clicks the button once": async () => {
    for (const site of [{ hidden: true }, { hidden: true, stays: true }, { click: "timeout", hidden: true }, { design: "old", click: "timeout", hidden: true }, { click: "gone", hidden: true }, { click: "answered", hidden: true },
      { design: "old", click: "answered", hidden: true }, { click: "covered", watch: "lost" }, { click: "unanswered" }]) {
      const { out, state } = await run({ site });
      assert.deepEqual([out.success, out.postSubmitted, out.errorCode, sends(state)], [false, true, "verify_uncertain", ["covered", "unanswered"].includes(site.click) ? [] : ["window-send"]], JSON.stringify(site));
      assert.match(out.error, /do not click Tweet again/);
    }
  },
  "reports a click that the browser refused as an error": async () => {
    for (const design of ["new", "old"]) {
      const { out, state } = await run({ site: { design, click: "covered" } });
      assert.deepEqual([out.success, out.errorCode, out.postSubmitted, state.posts, state.watch], [false, "unknown", undefined, [], null]);
      assert.match(out.error, /is covered by .*\. Nothing was sent\.$/s);
    }
  },
  "the button gets one click": async () => {
    for (const site of [{ click: "more", stays: true }, { design: "old", click: "more", stays: true }, { design: "old", click: "redrawn", stays: true }]) {
      assert.equal((await publishes(site)).posts.length, 1, JSON.stringify(site));
    }
  },
  "finds the post after the click": async () => {
    for (const design of ["new", "old"]) for (const click of ["answered", "timeout", "gone"]) {
      assert.equal((await publishes({ design, click })).hadTime, true, "the page got no time to send");
    }
  },
  "stops before the click when the page can't be prepared for it": async () => {
    for (const design of ["new", "old"]) await stops({ design, watch: "fails" }, /couldn't prepare the click/, { typed: true });
    const { out, state } = await run({ site: { watch: "unsaid" } });
    assert.deepEqual([out.errorCode, out.postSubmitted, sends(state), state.watch], ["unknown", undefined, [], null]);
  },
  "reposts and quotes with the button of the approved post": async () => {
    for (const site of [{}, { above: 0 }, { above: 2 }, { above: 2, quoted: true }, { edited: true }, { menu: "timeout" }, { watch: "lost" }, { aboveId: "123456" }, { late: 3 }]) {
      for (const payload of [REPOST, QUOTE]) {
        const { out, state } = await run({ site: { design: "old", ...site }, payload });
        assert.deepEqual([out.success, out.kind, state.menus, state.reposts, state.posts.length], [true, payload.kind, ["12345"], ...(payload === REPOST ? [1, 0] : [0, 1])], JSON.stringify(out));
      }
    }
  },
  "finds the approved post by each form of its address": async () => {
    const forms = ["https://X.com/Example/Status/12345?s=20", "https://x.com/example/status/12345/photo/1", "https://twitter.com/example/statuses/12345", "https://t.co/abc"];
    for (const payload of [...forms.map((sourcePostUrl) => ({ sourcePostUrl })), { sourcePostUrl: undefined, sourcePostId: "12345" }, { sourcePostUrl: "https://t.co/late", leadsAfter: 4 }]) {
      const { leadsAfter } = payload;
      const { out, state } = await run({ site: { design: "old", leadsTo: "https://x.com/example/status/12345", leadsAfter }, payload: { ...REPOST, ...payload } });
      assert.deepEqual([out.success, out.platformPostId, state.menus, state.commands.some((command) => command.includes("/photo/"))], [true, "12345", ["12345"], false], JSON.stringify([payload, out]));
    }
  },
  "stops before the click when the approved post isn't on its page": async () => {
    const [none, two] = [/doesn't show the approved post with a button to repost it/, /more than one repost button/];
    for (const [site, reason, sourcePostUrl = REPOST.sourcePostUrl] of [[{ gone: true }, none], [{ gone: true, quoted: true }, none], [{ reposted: true }, none], [{ bareTime: true }, none], [{ leaves: true }, none], [{ leadsTo: "https://x.com/example/status/12345", leadsAfter: 99 }, none, "https://t.co/late"], [{ twice: true }, two]]) {
      for (const payload of [REPOST, QUOTE]) {
        const { out, state } = await run({ site: { design: "old", ...site }, payload: { ...payload, sourcePostUrl } });
        assert.deepEqual([out.success, out.postSubmitted, state.menus, sends(state)], [false, undefined, [], []], JSON.stringify([site, out]));
        assert.match(out.error, reason);
        assert.match(out.error, /Nothing was sent\.$/);
      }
    }
  },
  "quotes on the old design, in the window that the post's button opens": async () => {
    for (const [site, mediaPaths] of [[{}], [{}, ["/tmp/a.png"]], [{ design: "both" }], [{ keepsUrl: true }], [{ inlineBox: true, miscounts: true }, ["/tmp/a.png"]],
      [{ quotes: ["Example", `${LONG.slice(0, 20)}…`], sourceText: LONG }], [{ quotes: ["example", `${LONG.slice(0, 60)} and more`], sourceText: LONG }], [{ quotes: ["example", "Words in another language", "12345"] }],
      [{ sourceText: "" }], [{ sourceText: "🚀" }], [{ name: "@smith" }], [{ ownName: true }], [{ quotes: ["example", "Words in another language", "12345"], videoOf: "77" }], [{ sourceText: 'See <a href="/fan/status/77">this</a>' }], [{ sourceText: 'See <a href="/i/status/12345">this</a>' }], [{ quotes: ["example", "Read example.com/a first"], sourceText: "Read https://example.com/a first" }],
      [{ quotes: ["example", `${FORTY} and more`], sourceText: FORTY }], [{ quotes: ["example", `${FORTY} and more`], sourceText: `${FORTY} with another end` }],
      [{ quotes: ["example", "Read example.com and www.example.org/b… first"], sourceText: "Read https://www.Example.com and https://example.org/b/long first" }], [{ quotes: ["example", "Read https://exam… or example.com:8080/b first"], sourceText: "Read https://example.com/a or https://example.com:8080/b first" }], [{ quotes: ["example", "Read https://example.com?a=1 first"], sourceText: "Read example.com?a=1#b first" }], [{ sourceText: HINDI }], [{ sourceText: RANGE }], [TWO_WAYS], [{ quotes: ["example"], sourceText: "https://example.com/a" }]]) {
      const { out, state } = await run({ site: { design: "old", ...site }, payload: { ...QUOTE, mediaPaths } });
      assert.deepEqual([out.success, out.kind, sends(state)], [true, "quote", ["window-send"]], JSON.stringify([site, out]));
      assert.deepEqual(state.posts.map(({ id, text, quoted }) => [id, text, quoted]), [[out.platformPostId, "One line", "12345"]]);
      assert.deepEqual([out.platformUrl, state.uploads], [`https://x.com/smokeuser/status/${out.platformPostId}`, mediaPaths ? [mediaPaths] : []]);
      if (mediaPaths) assert.equal(state.uploadedTo, "window-files");
    }
    for (const site of [{}, { sourceText: HINDI }, { sourceText: RANGE }, TWO_WAYS, { sourceText: "🚀" }, { quotes: ["example", `${FORTY} and more`], sourceText: FORTY }]) {
      const { out, state } = await run({ dryRun: true, site: { design: "old", ...site }, payload: QUOTE });
      assert.deepEqual([out.success, out.dryRun, out.kind, sends(state)], [true, true, "quote", []], JSON.stringify([site, out]));
    }
  },
  "stops before the click when the window doesn't quote the approved post": async () => {
    const wrong = /doesn't show the approved post as the one that is quoted/;
    for (const [site, reason] of [...[
      { quotes: ["parent", "Before it"] }, { quotes: ["example", "Another text"] }, { quotes: ["example"] }, { quotes: "none" }, { quotes: "none", sourceText: "" }, { quotes: "none", suggests: "@example", sourceText: "" }, { quotes: ["example", LONG, "11"], sourceText: LONG },
      { quotes: ["example2"], sourceText: "" }, { quotes: ["example", LONG, "11"], videoOf: "77", sourceText: LONG }, { quotes: ["parent", "Before it"], ownName: true, account: "example" }, { quotes: ["example", "Another text"], sourceText: "🚀" }, { quotes: ["example", "Wednesday is off"], sourceText: "We" }, { quotes: ["example", "Now we can say it: yes"], sourceText: "No" },
    ].map((site) => [site, wrong]), [{ noWindow: true }, /wait for the window of the quote/]]) {
      for (const dryRun of [false, true]) {
        const { out, state } = await run({ dryRun, site: { design: "old", ...site }, payload: { ...QUOTE, text: "Thanks\n@example", expectedHandle: site.account ?? "@SmokeUser" } });
        assert.deepEqual([out.success, out.postSubmitted, sends(state)], [false, undefined, []], JSON.stringify([site, out]));
        assert.match(out.error, reason);
        assert.match(out.error, /Nothing was sent\.$/);
      }
    }
  },
  "stops before the click when the window doesn't show the approved post's words": async () => {
    const [source, bold] = ["See https://example.com/aを見て", "𝗮".repeat(20)];
    for (const site of [
      // The names, the buttons and the settings in the window aren't the post's text.
      ...["example", "@Example", "Jane Doe", "Post", "Everyone can reply", FORTY, `${FORTY} and more`].map((sourceText) => ({ quotes: ["example"], name: sourceText.startsWith(FORTY) ? FORTY : "Jane Doe", sourceText })),
      { quotes: ["example"], name: FORTY.slice(1), sourceText: FORTY }, { quotes: ["example", `${FORTY.slice(1)} and more`], sourceText: FORTY.slice(1) }, { quotes: ["example", `${FORTY.slice(0, 39)} and more`], sourceText: `${FORTY} and more` },
      ...[["Only 99.000 today", "Only 10.000 today"], ["Version 0.2.40 is out", "Version 0.2.39 is out"], ["", "4.99"], ...[".", ",", ":", "/", "-", "–", "\u2212"].map((sign) => ["Only 15 % today", `Only 1${sign}5 % today`]), ["ทุนี", "ที่นี่"], ["\u0661\u0665", "\u0661\u066b\u0665"], ["\u0661\u0665", "\u0661\u066c\u0665"], ["", "Node.js"], ["Node.js https://example.com", "Vue.js https://example.com"], ["See", source], ["New post: https://example.com/a-long-na…", "New post: we open on Monday"],
        ["Another text…"], ["🚀…"], ["A text… of more", LONG], ["A text… https://example.com/a", LONG], ["New post: example.com/a-long-na…", "New post: we open, see https://example.com/b"], ["Read example.com.au https://example.com", "Read example.com.nz https://example.com"], [LONG.slice(0, 20), LONG], [`${bold} gold`, `${bold} silver`]].map(([text, sourceText]) => ({ quotes: ["example", text], sourceText })), { quotes: ["parent", "Before it", "12345"] },
    ]) {
      for (const dryRun of [false, true]) {
        const { out, state } = await run({ dryRun, site: { design: "old", ...site }, payload: QUOTE });
        assert.deepEqual([out.success, out.postSubmitted, sends(state)], [false, undefined, []], JSON.stringify([site, out]));
        assert.match(out.error, /doesn't show the approved post as the one that is quoted\. Nothing was sent\.$/);
      }
    }
  },
  "stops when the button of the approved post gets no click": async () => {
    for (const [site, reason] of [[{ menu: "none" }, /got no click/], [{ menu: "covered" }, /is covered by/], [{ menu: "timeout", watch: "lost" }, /timed out/], [{ watch: "fails" }, /couldn't prepare the click/]]) {
      for (const payload of [REPOST, QUOTE]) {
        const { out, state } = await run({ site: { design: "old", above: 2, ...site }, payload });
        assert.deepEqual([out.success, out.postSubmitted, state.reposts, sends(state), state.posts], [false, undefined, 0, [], []], JSON.stringify([site, out]));
        if (site.watch !== "lost") assert.equal(state.watch, null, "the listener is still there");
        assert.match(out.error, reason);
        assert.match(out.error, /Nothing was sent\.$/);
      }
    }
  },
  "reposts on the old design with one click": async () => {
    const repost = async (site) => {
      const { out, state } = await run({ site: { design: "old", ...site }, payload: REPOST });
      return [out.success, out.errorCode, out.postSubmitted, state.reposts, state.watch, /Nothing was sent\.$/.test(out.error)];
    };
    assert.deepEqual(await repost({}), [true, undefined, undefined, 1, null, false]);
    assert.deepEqual(await repost({ click: "more" }), [true, undefined, undefined, 1, null, false]);
    assert.deepEqual(await repost({ click: "answered" }), [true, undefined, undefined, 1, null, false]);
    assert.deepEqual(await repost({ click: "covered" }), [false, "unknown", undefined, 0, null, true]);
    assert.deepEqual(await repost({ watch: "fails" }), [false, "unknown", undefined, 0, null, true]);
    assert.deepEqual((await repost({ click: "timeout", watch: "lost" })).slice(0, 4), [false, "verify_uncertain", true, 1]);
  },
  "each click begins with a new listener, and none stays behind": () => {
    const { WATCH_MS, endWatch, watchClicks } = createRequire(import.meta.url)("../.claude/skills/signals-publish/scripts/x-click-once.cjs");
    const window = new Window();
    const { document } = window;
    const ask = (pageFunction, input) => new Function("document", "window", `return (${pageFunction})(${JSON.stringify(input)})`)(document, window);
    const timers = [];
    window.setTimeout = (end, limit) => timers.push({ end, limit });
    window.clearTimeout = (id) => (timers[id - 1].end = () => {});
    const watch = (css) => ask(watchClicks, { css, limit: WATCH_MS });
    document.body.innerHTML = '<button id="a"><b>Post</b></button><button id="c">Close</button>';
    let got = 0;
    document.body.addEventListener("click", () => (got += 1));
    const click = (css) => {
      const event = new window.MouseEvent("click", { bubbles: true, cancelable: true, composed: true });
      document.querySelector(css).dispatchEvent(event);
      return [got, event.defaultPrevented];
    };
    assert.equal(watch("#nothing"), false);
    assert.equal(watch("#a"), true);
    assert.deepEqual([click("#c"), click("b"), click("b"), click("#c")], [[1, false], [2, false], [2, true], [3, false]]);
    assert.equal(watch("#a"), true);
    timers[0].end();
    assert.deepEqual([click("b"), click("b")], [[4, false], [4, true]]);
    assert.deepEqual([ask(endWatch), ask(endWatch), click("b"), click("b")], [2, null, [5, false], [6, false]]);
    // The page ends it by itself.
    assert.equal(watch("#a"), true);
    timers[2].end();
    assert.deepEqual([click("b"), click("b"), ask(endWatch), timers[2].limit], [[7, false], [8, false], null, WATCH_MS]);
  },
};

let failed = 0;
const chosen = Object.entries(cases).filter(([name]) => name.includes(process.argv[2] ?? ""));
assert.ok(chosen.length > 0, "no case has this name");
const waiting = [...chosen];
await Promise.all(Array.from({ length: Math.max(4, availableParallelism()) }, async () => {
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    try {
      await next[1]();
    } catch (error) {
      failed += 1;
      console.error(`FAILED: ${next[0]}\n${error.stack}`);
    }
  }
}));
console.log(`x-publish on both designs: ${failed} failed / ${chosen.length - failed} passed (${chosen.length} tests)`);
process.exit(failed ? 1 : 0);
