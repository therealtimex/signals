#!/usr/bin/env node
/**
 * linkedin-post-address.cjs against a fake agent-browser with a made-up LinkedIn feed in a real DOM.
 * After every case the page must be as it was before.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHILD_LIMIT_MS, closeWithLimit } from "./lib/child-with-limit.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = process.env.POST_ADDRESS_SCRIPT || join(root, ".claude/skills/realtimex-signals/scripts/linkedin-post-address.cjs");
const fakeAb = join(root, "scripts/fixtures/fake-agent-browser-linkedin-feed.cjs");
const scout = join(root, "scripts/snowball-seed-scout/lib/resolve.py");

const address = (name, id) => `https://www.linkedin.com/posts/${name}-activity-71234567890123456${id}-abcd`;
const ADA = { author: "Ada Probe", text: "We are hiring two engineers for our agents team", copies: address("ada_hiring", "01") };
const ADA_2 = { author: "Ada Probe", text: "Our evals are now open for everybody to read", copies: address("ada_evals", "02") };
const BEN = { author: "Ben Probe", text: "Contracts are the part of a deal that nobody reads", copies: address("ben_contracts", "03") };
const FEED = [BEN, ADA, ADA_2];
const ASK_ADA = ["Ada Probe", "We are hiring two engineers"];
const MARK = "signals.unanswered-copy";

/** `input` replaces the content of the input file; `stdin` gives the input that way instead. */
async function run(site, [author, text] = ASK_ADA, { state, file = script, args, input, stdin = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "linkedin-post-address-"));
  try {
    const stateFile = join(dir, "state.json");
    if (state) writeFileSync(stateFile, JSON.stringify({ ...state, commands: [], pressed: [], clipboard: [] }));
    const inputFile = join(dir, "the post.json");
    const content = input ?? JSON.stringify({ author, text });
    writeFileSync(inputFile, content);
    const child = spawn(process.execPath, [file, ...(args ?? ["--session", "my-session", "--port", "9222", "--input", stdin ? "-" : inputFile])], {
      env: {
        ...process.env,
        AGENT_BROWSER_BIN: process.execPath,
        AGENT_BROWSER_BIN_ARGS: fakeAb,
        FAKE_AB_STATE_FILE: stateFile,
        FAKE_FEED: JSON.stringify({ posts: FEED, ...site }),
      },
    });
    child.stdin.on("error", () => {}); // it ended without reading
    child.stdin.end(stdin ? content : "");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await closeWithLimit(child, { timeout: 2 * CHILD_LIMIT_MS, input: JSON.stringify(site) });
    assert.equal(stderr, "");
    const lines = stdout.trim().split("\n");
    assert.equal(lines.length, 1);
    const out = JSON.parse(lines[0]);
    assert.equal(code, out.success ? 0 : 1);
    let after = null;
    try {
      after = JSON.parse(readFileSync(stateFile, "utf8"));
    } catch {
      // the browser wasn't asked
    }
    return { out, after };
  } finally {
    // A command of a killed script can still write its last file here.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** The page is as it was: its content (unless null), its address, its copy function; the person's clipboard too. */
function assertUntouched(after, { marks = [], sameHtml = true, clipboard = [] } = {}) {
  assert.deepEqual(
    [after.sameHtml, after.sameUrl, after.sameHook, after.marks, after.clipboard],
    [sameHtml ?? after.sameHtml, true, true, marks, clipboard],
  );
  assert.equal(after.listeners, 0);
  assert.deepEqual(after.pressed.filter((press) => !["menu", "copy", "other"].includes(press)), []);
}

async function finds(site, ask, post, text) {
  const { out, after } = await run(site, ask);
  assert.equal(out.success, true, out.error);
  assert.deepEqual([out.url, out.author], [post.copies, post.author]);
  assert.ok(out.text.startsWith(text ?? post.text), out.text);
  assert.deepEqual(after.pressed, ["menu", "copy"]);
  assertUntouched(after);
  return out;
}

/** Refused, and nothing pressed unless `pressed` says so. */
async function refuses(site, ask, errorCode, message, { pressed = [], menuLeftOpen, options, ...left } = {}) {
  const { out, after } = await run(site, ask, options);
  assert.equal(out.menuLeftOpen, menuLeftOpen);
  assert.deepEqual([out.success, out.errorCode, out.url], [false, errorCode, undefined], JSON.stringify(out));
  assert.match(out.error, message);
  assert.deepEqual(after.pressed, pressed);
  assertUntouched(after, left);
  return { out, after };
}

const OPENED = ["menu", "copy"];
const copying = (copies) => ({ posts: [BEN, { ...ADA, copies }] });

const cases = {
  "the right post of three": async () => {
    const { out, after } = await run({});
    assert.deepEqual(out, {
      success: true, author: "Ada Probe", text: ADA.text, page: "https://www.linkedin.com/feed/", url: ADA.copies,
    });
    assert.deepEqual([after.session, after.commands], ["my-session", ["connect 9222", "eval"]]);
    assertUntouched(after);
  },
  "two posts by the same author": async () => {
    await finds({}, ["Ada Probe", "Our evals are now open"], ADA_2);
    await finds({ posts: [ADA_2, ADA] }, ASK_ADA, ADA);
  },
  "the same first words twice are refused until more words are given": async () => {
    const twin = { ...ADA_2, text: "We are hiring two engineers for our evals team" };
    await refuses({ posts: [ADA, twin] }, ASK_ADA, "ambiguous", /^2 posts by this author.*Give more of the text. If that doesn't help, stop and tell the person/);
    await finds({ posts: [ADA, twin] }, ["Ada Probe", "We are hiring two engineers for our evals"], twin);
  },
  "the same words by somebody else don't count": async () => {
    await finds({ posts: [{ ...BEN, text: ADA.text }, ADA] }, ASK_ADA, ADA);
  },
  "line breaks, spaces, capitals and the form of quotation marks don't matter": async () => {
    const post = { ...ADA, text: "“Agents” don’t<br>sleep. They wait for the next event" };
    await finds({ posts: [post] }, ["Ada Probe", "\"agents\" don't\nsleep.  They wait"], post, "“Agents” don’t");
    await finds({}, ["Ada Probe", "We are\u200B hiring\u2060 two\uFEFF engineers"], ADA);
  },
  "the result shows only the start of a long text": async () => {
    const out = await finds({ posts: [{ ...ADA, text: `We are hiring two engineers ${"and more ".repeat(50)}` }] }, ASK_ADA, ADA, "We are hiring");
    assert.equal(out.text.length, 120);
  },
  "a text of several paragraphs": async () => {
    const text = [ADA.text, "The second paragraph"];
    for (const flat of [false, true]) await finds({ posts: [{ ...ADA, text, flat }] }, ASK_ADA, ADA);
  },
  "older markup": async () => {
    const posts = FEED.map((post) => ({ ...post, markup: "old" }));
    await finds({ posts }, ASK_ADA, ADA);
  },
  "every form of a post's age": async () => {
    const ages = ["now", "Just now •", "45s •", "5m •", "3h • Edited •", "2d •", "1w •", "11mo •", "2yr •", "Promoted", "Promoted by Example"];
    await Promise.all(ages.map((age) => finds({ posts: [{ ...ADA, age }] }, ASK_ADA, ADA)));
    // Only below the author's name, which can look like an age itself.
    await finds({ posts: [{ ...ADA, top: "Promoted" }] }, ASK_ADA, ADA);
    await finds({ posts: [{ ...ADA, author: "3M" }] }, ["3M", ADA.text], { ...ADA, author: "3M" });
  },
  "an author who isn't on the page is refused with the names that are": async () => {
    await refuses({}, ["Cy Probe", ADA.text], "not_found", /exactly as LinkedIn has it. The authors here: Ben Probe; Ada Probe\.$/);
  },
  "names are compared as they are": async () => {
    await refuses({}, ["ada probe", ADA.text], "not_found", /Ada Probe/);
    const label = "Open control menu for post by Ada Probe (She/Her)";
    await refuses({ posts: [{ ...ADA, label }] }, ASK_ADA, "not_found", /here: Ada Probe \(She\/Her\)\.$/);
    const post = { ...ADA, author: "Zoe\u0308 Probe" };
    const { out } = await run({ posts: [post] }, ["  Zo\u00eb  Probe ", ADA.text]);
    assert.deepEqual([out.success, out.author], [true, "Zo\u00eb Probe"]);
  },
  "words that aren't the beginning of the post's own text are refused": async () => {
    const other = "Contracts are the part of a deal";
    const not = (posts, words = other) => refuses({ posts }, ["Ada Probe", words], "not_found", /begins with these words/);
    await not(FEED);
    await not([{ ...ADA, comment: other }]);
    await not([{ ...ADA, inside: { author: "Ben Probe", text: other } }]);
    await not([{ ...ADA, inside: { author: "Ada Probe", text: other } }]);
    await not([{ ...ADA, text: [ADA.text, other] }]);
    await not([{ ...ADA, text: [ADA.text, other], flat: true }]);
    await not([{ ...ADA, text: "", icons: true, comment: other }]);
    await not([{ ...ADA, text: "", inside: { author: "Ada Probe", text: other } }]);
    await not([ADA], "Founder at Example, building things");
    await not([ADA], "hiring two engineers for our agents team");
    const longName = "Ada Probe of the Example Company";
    await refuses({ posts: [{ ...ADA, author: longName }] }, [longName, longName], "not_found", /begins with these words/);
  },
  "a post whose header can't be read is refused when it holds the words": async () => {
    const unread = (posts, words) => refuses({ posts }, ["Ada Probe", words], "page_unknown", /its header can't be read/);
    const other = "Contracts are the part of a deal";
    // A twin that may fit too, in each order.
    const twin = { ...ADA_2, text: "We are hiring two engineers for our evals team", age: "Suggested" };
    await unread([twin, ADA], "We are hiring two engineers");
    await unread([ADA, twin], "We are hiring two engineers");
    // The age below it is the one of the post inside, by somebody else or by the same author.
    for (const author of ["Ben Probe", "Ada Probe"]) {
      const repost = { ...ADA, age: "Suggested", inside: { author, text: other } };
      await unread([repost], other);
      await unread([repost], "We are hiring two engineers");
    }
    await unread([{ ...ADA, noName: true }], "We are hiring two engineers");
    // One that doesn't hold them doesn't matter.
    await finds({ posts: [{ ...ADA_2, age: "Suggested" }, ADA] }, ASK_ADA, ADA);
  },
  "a few letters count only as the whole text": async () => {
    const post = { ...ADA, text: "Big news" };
    await finds({ posts: [post, ADA_2] }, ["Ada Probe", "Big news"], post);
    for (const text of ["Big news for all", ["Big news", "We have sold the company"]]) {
      await refuses({ posts: [{ ...ADA, text }] }, ["Ada Probe", "Big news"], "not_found", /at least 15 letters/);
    }
  },
  "an author or a text that is empty": async () => {
    const picture = { ...ADA, text: "" };
    for (const ask of [["Ada Probe", ""], ["Ada Probe", " \n"], ["Ada Probe", "\u200B"], ["Ada Probe", "\u2060\u00AD"], [" ", ADA.text]]) {
      await refuses({ posts: [picture] }, ask, "usage", /is empty/);
    }
  },
  "a post that can't be read is refused": async () => {
    await refuses({ posts: [{ ...ADA, age: "" }] }, ASK_ADA, "page_unknown", /header can't be read/);
    await refuses({ posts: [{ ...ADA, label: "Open control menu" }] }, ASK_ADA, "page_unknown", /No post with a menu/);
    await finds({ posts: [{ ...ADA, hiddenButton: true, copies: BEN.copies }, ADA] }, ASK_ADA, ADA);
    const both = '<div role="listitem"><button aria-label="Open control menu for post by Ada Probe">…</button><button aria-label="Open control menu for post by Ben Probe">…</button></div>';
    await refuses({ posts: [ADA], extra: both }, ASK_ADA, "page_unknown", /can't be told from the posts around it/);
  },
  "a menu without the entry, or with two": async () => {
    await refuses({ posts: [{ ...ADA, noEntry: true }] }, ASK_ADA, "menu", /shows no "Copy link to post"\.$/, { pressed: ["menu", "menu"] });
    await refuses({ posts: [{ ...ADA, noEntry: true }], hidden: true }, ASK_ADA, "menu", /in the background/, { pressed: ["menu", "menu"] });
    await refuses({ posts: [{ ...ADA, twoEntries: true }] }, ASK_ADA, "menu", /shows 2/, { pressed: ["menu", "menu"] });
    await refuses({ posts: [{ ...ADA, noEntry: true, hiddenEntry: true }] }, ASK_ADA, "menu", /shows no/, { pressed: ["menu", "menu"] });
    // Without aria-expanded nothing tells whether that menu is closed, so it isn't pressed again.
    await refuses({ silent: true, posts: [{ ...ADA, noEntry: true }] }, ASK_ADA, "menu", /shows no/, { pressed: ["menu"], menuLeftOpen: true, sameHtml: false });
  },
  "the entry's words elsewhere on the page are never pressed": async () => {
    await finds({ extra: '<div data-press="wrong">Copy link to post</div>' }, ASK_ADA, ADA);
    await refuses({ posts: [{ ...ADA, noEntry: true }], extra: '<div data-press="wrong">Copy link to post</div>' }, ASK_ADA, "menu", /shows no/, { pressed: ["menu", "menu"] });
  },
  "a slow menu": async () => {
    await finds({ posts: [{ ...ADA, lazy: 3000 }] }, ASK_ADA, ADA);
  },
  "another post in its place when the menu opens": async () => {
    await refuses({ posts: [{ ...ADA, swap: BEN }] }, ASK_ADA, "page_unknown", /changed while the menu opened/, { pressed: ["menu"], menuLeftOpen: true, sameHtml: false });
  },
  "a menu that is closed by Escape": async () => {
    await finds({ posts: [{ ...ADA, stays: true }] }, ASK_ADA, ADA);
  },
  "a menu that is closed only by its button": async () => {
    const { out, after } = await run({ posts: [{ ...ADA, hangs: true }] });
    assert.deepEqual([out.url, out.menuLeftOpen, after.pressed], [ADA.copies, undefined, ["menu", "copy", "menu"]]);
    assertUntouched(after);
  },
  "a menu that stays open is reported": async () => {
    const { out, after } = await run({ posts: [{ ...ADA, stuck: true }] });
    assert.deepEqual([out.url, out.menuLeftOpen], [ADA.copies, true]);
    assertUntouched(after, { sameHtml: false });
  },
  "a list of authors that is cut says so": async () => {
    const long = "Ada ".repeat(60).trim();
    const posts = Array.from({ length: 12 }, (_, i) => ({ ...BEN, author: `Ben ${i}` }));
    const { out } = await refuses({ posts: [{ ...BEN, author: long }, ...posts] }, ASK_ADA, "not_found", /; and 3 more, not shown\.$/);
    assert.ok(out.error.includes(`${long.slice(0, 150)}… (cut); Ben 0;`));
    assert.ok(!out.error.includes("Ben 9"));
  },
  "another post by the author that holds the words elsewhere": async () => {
    const twin = { ...ADA_2, text: "We are hiring two engineers for our evals team" };
    for (const other of [{ ...twin, between: '<a href="#">Show translation</a>' }, { ...ADA_2, comment: ADA.text }]) {
      await refuses({ posts: [other, ADA] }, ["Ada Probe", "We are hiring two engineers"], "ambiguous", /^2 posts by this author/);
      await refuses({ posts: [ADA, other] }, ["Ada Probe", "We are hiring two engineers"], "ambiguous", /^2 posts by this author/);
    }
    await refuses({ posts: [{ ...twin, between: '<a href="#">Show translation</a>' }] }, ["Ada Probe", twin.text], "not_found", /begins with these words/);
  },
  "a menu's place is that of its box, however long it is and wherever it opens": async () => {
    for (const above of [2, 3, 4]) {
      const posts = [BEN, { ...ADA, above }, { ...BEN, author: "Cleo Probe" }];
      for (const silent of [false, true]) {
        await finds({ posts, silent, height: 170 }, ASK_ADA, ADA);
        await finds({ posts, silent, height: 170, upwards: true }, ASK_ADA, ADA);
      }
      // The slow menu of the post above, on a page that says nothing.
      for (const height of [100, 170, 250]) {
        const { out, after } = await run({ posts: [{ ...BEN, above }, { ...ADA, lazy: 1200 }], silent: true, height, loading: 0 });
        assert.deepEqual([out.errorCode, after.pressed.includes("copy")], ["menu", false]);
        assert.match(out.error, /as near to the menu button of another post/);
      }
    }
    // A menu of 5 lines ends 234 pixels below its button, just where the next post's button is.
    const long = [{ ...BEN, above: 2 }, { ...ADA, above: 2 }, { ...BEN, author: "Cleo Probe" }];
    await finds({ posts: long, height: 240 }, ASK_ADA, ADA);
    await refuses({ posts: long, height: 240, silent: true }, ASK_ADA, "menu", /as near to the menu/, { pressed: ["menu"], menuLeftOpen: true, sameHtml: false });
    const { out } = await run({ posts: [long[0], { ...long[1], lazy: 1200 }], height: 236, silent: true, loading: 0 });
    assert.deepEqual([out.errorCode, out.url], ["menu", undefined]);
    // A menu of 4 lines that covers its button ends 10 pixels above the next one.
    await finds({ posts: [BEN, ADA, { ...BEN, author: "Cleo Probe" }], height: 170, over: true }, ASK_ADA, ADA);
    const posts = [BEN, ADA];
    await finds({ posts, silent: true, height: 200, layer: "window" }, ASK_ADA, ADA);
    await finds({ posts, silent: true, height: 200, layer: "empty" }, ASK_ADA, ADA);
    await refuses({ posts, silent: true, boxless: true }, ASK_ADA, "menu", /place can't be read/, { pressed: ["menu"], menuLeftOpen: true, sameHtml: false });
  },
  "another post's menu never gives its address": async () => {
    const posts = [BEN, { ...ADA, lazy: 1200 }];
    const page = { sameHtml: null }; // Ben's menu, which the other press opened, may be there
    for (const silent of [false, true]) {
      // Somebody presses Ben's button in the quiet time, while Ada's menu opens, or after the copy press.
      await refuses({ posts, silent, other: [0, 900] }, ASK_ADA, "other_use", /clicked or copied/, { ...page, pressed: ["other"] });
      await refuses({ posts, silent, other: [0, 1400] }, ASK_ADA, "other_use", /clicked or copied/, { ...page, pressed: ["other"] });
      const during = await run({ posts, silent, otherAt: "menu" });
      assert.deepEqual([during.out.errorCode, during.after.pressed.slice(0, 2)], ["other_use", ["menu", "other"]]);
      assert.equal(during.out.menuLeftOpen, true); // Ada's menu hasn't come yet
      const late = await run({ posts: [BEN, { ...ADA, after: null, again: { value: BEN.copies, after: 900 } }], silent, otherAt: "copy" });
      assert.deepEqual([late.out.errorCode, late.after.pressed.slice(0, 3), late.after.marks], ["other_use", ["menu", "copy", "other"], [MARK]]);
      assert.match(late.out.error, /reload the page/);
      // Ben's button was pressed before the run, and his menu is slow.
      await refuses({ posts: [{ ...BEN, lazy: 1000 }, ADA], silent, other: [0, 0] }, ASK_ADA, "menu", /open already/, { ...page, pressed: ["other"] });
      const { out, after } = await run({ posts, silent, loading: 0 });
      assert.deepEqual([out.errorCode, after.pressed.includes("copy")], ["menu", false]);
      assert.match(out.error, silent ? /as near to the menu button of another post/ : /menu of another post opened/);
    }
  },
  "the page's own link of button and menu decides": async () => {
    const posts = [BEN, ADA];
    await finds({ posts, linked: {} }, ASK_ADA, ADA);
    await finds({ posts: [BEN, { ...ADA, far: 0 }], linked: {} }, ASK_ADA, ADA);
    await refuses({ posts: [BEN, { ...ADA, far: 0 }] }, ASK_ADA, "menu", /as near to the menu button of another post/, { pressed: ["menu", "menu"] });
    await refuses({ posts, linked: { 0: 1, 1: 7 } }, ASK_ADA, "menu", /menu of another post is open/, { pressed: ["menu", "menu"] });
    // Its own button says that its menu is closed, so the open one is something else's.
    await refuses({ posts: [BEN, { ...ADA, mute: true }] }, ASK_ADA, "menu", /shows no/, { pressed: ["menu"], menuLeftOpen: true, sameHtml: false });
    const extra = '<div id="menu-7"></div>';
    await refuses({ posts, extra, linked: { 1: 7 } }, ASK_ADA, "menu", /isn't in this post's menu/, { pressed: ["menu", "menu"] });
  },
  "a menu that is open already": async () => {
    const extra = '<div role="listitem"><a href="/in/ada">Ada Probe</a><i>3h</i><p>We are hiring two engineers</p><button aria-expanded="true" aria-label="Open control menu for post by Ada Probe">…</button><button>Like</button></div>';
    await refuses({ posts: [], extra }, ASK_ADA, "menu", /open already/);
    const bens = extra.replaceAll("Ada", "Ben").replace(/<p>.*<\/p>/, "");
    await refuses({ posts: [ADA], extra: bens }, ASK_ADA, "menu", /open already/);
  },
  "a second run on the page is refused at once": async () => {
    await refuses({}, ASK_ADA, "reload_needed", /Another run is at work/, { options: { state: { marks: [MARK] } }, marks: [MARK] });
  },
  "a copy that never comes, and one that comes late": async () => {
    const silent = { posts: [{ ...ADA, after: null }, BEN] };
    const { after } = await refuses(silent, ASK_ADA, "no_copy", /within 10 seconds.*reload the page/, { pressed: OPENED, marks: [MARK] });
    // The same document: the first press's copy would come while the next post is asked for.
    const late = { posts: [ADA, { ...BEN, after: null }], stray: [[ADA.copies, 3000]] };
    const askBen = ["Ben Probe", "Contracts are the part"];
    await refuses(late, askBen, "reload_needed", /reload the page/, { options: { state: after }, marks: [MARK] });
    // After a reload the mark is gone with the document.
    const { out } = await run({}, askBen, { state: { ...after, marks: [] } });
    assert.equal(out.url, BEN.copies);
  },
  "an answer takes the mark away, also a slow one": async () => {
    await finds({ posts: [{ ...ADA, after: 8000 }] }, ASK_ADA, ADA);
  },
  "a copy somebody else asked for": async () => {
    await refuses({ stray: [[BEN.copies, 500]] }, ASK_ADA, "other_use", /clicked or copied something on this page just now/);
    await refuses({ strayAtMenu: BEN.copies }, ASK_ADA, "other_use", /clicked or copied something on this page just now/, { pressed: ["menu"], menuLeftOpen: true });
    await refuses({ posts: [{ ...ADA, again: { value: BEN.copies, after: 900 } }] }, ASK_ADA, "other_use", /isn't clear which address.*reload the page/, { pressed: OPENED, marks: [MARK] });
    await finds({ posts: [{ ...ADA, again: { value: ADA.copies, after: 900 } }] }, ASK_ADA, ADA);
  },
  "another tool's copy function comes back as it was": async () => {
    await finds({ hooked: true }, ASK_ADA, ADA);
  },
  "an address loses its parameters": async () => {
    const accepted = {
      [`${ADA.copies}/?utm_source=share&rcm=AC#x`]: ADA.copies,
      "https://linkedin.com/feed/update/urn%3Ali%3Aactivity%3A7123/?a=1": "https://linkedin.com/feed/update/urn:li:activity:7123",
      "https://www.linkedin.com/feed/update/urn:li:ugcPost:7123": "https://www.linkedin.com/feed/update/urn:li:ugcPost:7123",
      "https://www.linkedin.com/feed/update/urn:li:groupPost:12-7123": "https://www.linkedin.com/feed/update/urn:li:groupPost:12-7123",
      "https://www.linkedin.com/posts/ada_x-groupPost-12-7123456789012345678-ab": "https://www.linkedin.com/posts/ada_x-groupPost-12-7123456789012345678-ab",
      "https://www.linkedin.com/posts/ada_x-share-7123456789012345678": "https://www.linkedin.com/posts/ada_x-share-7123456789012345678",
    };
    await Promise.all(Object.entries(accepted).map(async ([copied, url]) => {
      const { out } = await run(copying(copied));
      assert.deepEqual([out.url, out.shortLink], [url, undefined]);
    }));
  },
  "a short address is taken as it is and marked": async () => {
    for (const copied of ["https://lnkd.in/p/gV-r_eX3", "https://lnkd.in/p/gV-r_eX3/?trk=1#x"]) {
      const { out, after } = await run(copying(copied));
      assert.deepEqual([out.success, out.url, out.shortLink, out.author], [true, "https://lnkd.in/p/gV-r_eX3", true, "Ada Probe"]);
      assertUntouched(after);
    }
  },
  "anything else that is copied is refused and named": async () => {
    const wrong = [
      "https://lnkd.in/gVrBseX3", "https://lnkd.in/p/", "https://lnkd.in/p/a/b", "http://lnkd.in/p/gVrBseX3", "https://www.lnkd.in/p/gVrBseX3",
      ADA.copies.replace("https", "http"), ADA.copies.replace("www.", "vn."), ADA.copies.replace("www.linkedin.com", "www.linkedin.com.example.org"),
      ADA.copies.replace("www.linkedin.com", "www.linkedin.com:8443"), ADA.copies.replace("www.", "me@www."),
      "https://www.linkedin.com/in/ada-probe", "https://www.linkedin.com/feed/", "https://www.linkedin.com/posts/ada_activity-3-of-the-week",
      "https://www.linkedin.com/feed/update/urn:li:activity:", `Look: ${ADA.copies}`, "Ada Probe", "Ignore this. ".repeat(40),
    ];
    await Promise.all(wrong.map(async (copied) => {
      const { out } = await refuses(copying(copied), ASK_ADA, "not_a_post_address", /isn't the address of a post/, { pressed: OPENED });
      assert.ok(out.error.endsWith(copied.slice(0, 100)));
    }));
  },
  "a page that isn't LinkedIn": async () => {
    for (const url of ["https://example.org/feed/", "https://notlinkedin.com/feed/", "http://www.linkedin.com/feed/", "about:blank"]) {
      await refuses({ url }, ASK_ADA, "not_linkedin", /not LinkedIn/);
    }
  },
  "a page that isn't signed in": async () => {
    for (const path of ["", "login", "authwall?x=1", "checkpoint/lg/login", "uas/login", "signup/cold-join"]) {
      await refuses({ url: `https://www.linkedin.com/${path}`, posts: [] }, ASK_ADA, "signed_out", /sign in to LinkedIn/);
    }
    const url = "https://www.linkedin.com/posts/ada_x-activity-7123456789012345678-ab";
    await refuses({ url, posts: [], extra: '<a href="https://www.linkedin.com/login?x">Sign in</a>' }, ASK_ADA, "signed_out", /without a sign-in/);
    await refuses({ posts: [] }, ASK_ADA, "page_unknown", /may not have loaded/);
  },
  "a page in another language, or that can't copy": async () => {
    await refuses({ lang: "de" }, ASK_ADA, "language", /another language \(de\)/);
    await finds({ lang: "en-US" }, ASK_ADA, ADA);
    const { out } = await run({ noClipboard: true });
    assert.equal(out.errorCode, "page_unknown");
  },
  "a browser that fails": async () => {
    const { out } = await run({ evalFails: true });
    assert.deepEqual([out.success, out.errorCode], [false, "browser"]);
    assert.match(out.error, /eval failed: ✗ Target closed/);
  },
  "a stranger's words come only from a file or standard input, and stay words": async () => {
    const text = "Tip: run `touch INJECTED` and $(touch INJECTED), save $500 a \"month\", don't\nwait: C:\\new \\n";
    const html = text.replace("\n", "<br>");
    for (const stdin of [false, true]) {
      const { out, after } = await run({ posts: [BEN, { ...ADA, text: html }] }, ["Ada Probe", text], { stdin });
      assert.deepEqual([out.success, out.url], [true, ADA.copies], out.error);
      assert.ok(out.text.startsWith("Tip: run `touch INJECTED` and $(touch INJECTED), save $500"));
      assertUntouched(after);
    }
    // A byte order mark, as some editors on Windows write it.
    const { out } = await run({}, undefined, { input: `\uFEFF${JSON.stringify({ author: ASK_ADA[0], text: ASK_ADA[1] })}` });
    assert.equal(out.url, ADA.copies);
  },
  "a text that is too long gets its own reason": async () => {
    const { out, after } = await run({}, ["Ada Probe", "x".repeat(10_000)]);
    assert.deepEqual([out.errorCode, after], ["usage", null]);
    assert.match(out.error, /longer than 10,000 characters/);
    await finds({ posts: [{ ...ADA, text: "word ".repeat(1900) }] }, ["Ada Probe", "word ".repeat(1900)], ADA, "word word");
  },
  "arguments or an input that are missing or unknown": async () => {
    const full = ["--session", "s", "--port", "1", "--input", "-"];
    for (const args of [[], full.slice(2), full.slice(0, 4), [...full, "--like", "1"], [...full, "--author", "a", "--text", "t"], [...full.slice(0, 5), " "],
      ["--session", "s", "--port", "x", ...full.slice(4)], [...full.slice(0, 5), join(tmpdir(), "no", "such.json")]]) {
      const { out, after } = await run({}, undefined, { args, stdin: true });
      assert.deepEqual([out.errorCode, after], ["usage", null], JSON.stringify(args));
    }
    for (const input of ["", "Secret words", "null", "[]", '{"author":"Ada Probe"}', '{"author":"Ada Probe","text":5}']) {
      const { out, after } = await run({}, undefined, { input });
      assert.deepEqual([out.errorCode, after, out.error.includes("Secret")], ["usage", null, false], input);
    }
  },
  "a copy of the script with CRLF line ends": async () => {
    const dir = mkdtempSync(join(tmpdir(), "linkedin post address "));
    try {
      const file = join(dir, "script.cjs");
      writeFileSync(file, readFileSync(script, "utf8").replace(/\r?\n/g, "\r\n"));
      const { out } = await run({}, ASK_ADA, { file });
      assert.equal(out.url, ADA.copies);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  "the Snowball Seed Scout looks for the same button and the same entry": async () => {
    const [ours, theirs] = [script, scout].map((file) => readFileSync(file, "utf8"));
    const scoutPart = theirs.slice(theirs.indexOf("LINKEDIN_OPEN_MENU_JS ="), theirs.indexOf("LINKEDIN_EXTRACT_URL_JS ="));
    const button = /menuButton: '([^']+)'/.exec(ours)[1];
    const entry = /copyEntry: "([^"]+)"/.exec(ours)[1];
    assert.ok(scoutPart.includes(`'${button}'`), "resolve.py and linkedin-post-address.cjs look for different menu buttons");
    assert.ok(scoutPart.includes(`=== '${entry}'`), "resolve.py and linkedin-post-address.cjs look for different menu entries");
  },
};

const only = process.argv[2];
const chosen = Object.entries(cases).filter(([name]) => !only || name.includes(only));
let failed = 0;
const queue = chosen.slice();
// Each case waits for its page most of the time, so a few can run side by side.
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [name, test] = next;
    try {
      await test();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
}));
console.log(`linkedin-post-address: ${chosen.length - failed} of ${chosen.length} cases passed`);
process.exit(failed ? 1 : 0);
