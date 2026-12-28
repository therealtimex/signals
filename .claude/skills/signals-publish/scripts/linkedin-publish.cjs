#!/usr/bin/env node
/**
 * Deterministic LinkedIn publish via host agent-browser CLI (external skill dependency).
 *
 * Usage:
 *   node scripts/linkedin-publish.cjs --port <cdpPort> --payload <job.json> [--dry-run]
 *
 * A payload with `kind: "quote"` is a repost with own words: it goes through "Repost with your thoughts"
 * on the page of the approved post (`sourcePostUrl`, `sourcePost`), and stops when anything there is in doubt.
 */
"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { existsSync, readFileSync, unlinkSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");
const { askForRepostJob, verifyPublishJob } = require("./publish-job-guard.cjs");
const { parseEvalJsonValue } = require("./parse-eval-json-array.cjs");
const { OPENS_MENU, PAGE_JS, WITH_THOUGHTS_LABEL, approvedRepost } = require("./linkedin-repost-page.cjs");

const SESSION = process.env.SIGNALS_PUBLISH_AB_SESSION || "signals-publish";
const AB_BIN = process.env.AGENT_BROWSER_BIN || "agent-browser";
const AB_PREFIX = process.env.AGENT_BROWSER_BIN_ARGS
  ? process.env.AGENT_BROWSER_BIN_ARGS.split(" ").filter(Boolean)
  : [];
const LINKEDIN_FEED_URL = "https://www.linkedin.com/feed/";
const LINKEDIN_SELF_PROFILE_URL = "https://www.linkedin.com/in/me/";
/** Pages LinkedIn shows when nobody is signed in. The server has the same list (LINKEDIN_SIGNED_OUT_PATHS). */
const LINKEDIN_SIGNED_OUT_PATHS = ["/login", "/signup", "/checkpoint", "/authwall"];
/** The address of the blank tab Signals keeps for its LinkedIn checks (LINKEDIN_CHECK_TAB_URL). */
const SIGNALS_BLANK_TAB_URL = "about:blank#signals-own-tab";
const WAIT_TIMEOUT_MS = 15_000;

let resultEmitted = false;
/** The acting member, set right before Post is clicked: from then on the post may be out. */
let submittedAs = null;
/** What was clicked that may have posted. */
let submittedWith = "Post";
/** The repost job that this run holds in Signals, or may hold: { payload, run, isSure }. */
let held = null;
/** Another run for this repost may have posted it; this one clicked nothing. */
let otherRunMayHavePosted = false;

function logPhase(message) {
  process.stderr.write(`linkedin-publish: ${message}\n`);
}

function emit(result) {
  resultEmitted = true;
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.success ? 0 : 1);
}

/** Gives the job back once, because this run posted nothing. Returns what to say when Signals can't be told. */
async function giveBackJob() {
  if (!held) return "";
  const { payload, run, isSure } = held;
  held = null;
  const { answer } = await askForRepostJob("give_back", { payload, run, baseUrl: process.env.SIGNALS_BASE_URL });
  // A take without an answer may still arrive after this, so then only a "done" is one.
  return answer === null || (answer === "refused" && !isSure) ? " Signals didn't confirm that this run is over, so it can still treat the repost as one that may be out." : "";
}

/** Every way to fail ends here. Once Post may have been clicked, no failure may invite another try. */
async function emitFailure(message, errorCode = "unknown") {
  if (otherRunMayHavePosted) {
    emit({
      success: false,
      postSubmitted: true,
      error: "Another run of this script for the same repost may have posted it. This run clicked nothing. Look at the profile's activity on LinkedIn, and don't run the script again.",
      errorCode: "verify_uncertain",
    });
  }
  if (submittedAs === null) {
    const note = await giveBackJob();
    emit({ success: false, error: `${message}${note}`, errorCode });
  }
  emit({
    success: false,
    postSubmitted: true,
    handle: submittedAs,
    error: `LinkedIn ${submittedWith} was clicked, but the new post is not verified (${message}). Inspect the feed or profile before calling complete_publish; do not click ${submittedWith} again.`,
    errorCode: "verify_uncertain",
  });
}

function sleep(ms) {
  requireAb(["wait", String(ms)], "wait");
}

function runAb(args, timeoutMs) {
  const spawnArgs = AB_PREFIX.length
    ? [...AB_PREFIX, "--session", SESSION, ...args]
    : ["--session", SESSION, ...args];
  const result = spawnSync(AB_BIN, spawnArgs, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
  });
  const stdout = (result.stdout || "").trim();
  const stderr = (result.stderr || "").trim();
  return {
    ok: result.status === 0,
    stdout,
    stderr,
    combined: [stdout, stderr].filter(Boolean).join("\n"),
    status: result.status ?? 1,
  };
}

function requireAb(args, context, errorCode = "unknown") {
  const result = runAb(args);
  if (!result.ok) {
    throw {
      message: `${context}: ${result.combined || "agent-browser command failed"}`,
      errorCode,
    };
  }
  return result;
}

function abCount(selector) {
  const result = runAb(["get", "count", selector]);
  if (!result.ok) return 0;
  const count = Number(result.stdout);
  return Number.isFinite(count) ? count : 0;
}

function waitForSelector(selector, context, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (abCount(selector) > 0) return;
    sleep(300);
  }
  throw {
    message: `${context}: timed out waiting for ${selector}`,
    errorCode: "timeout",
  };
}

function ensureAgentBrowser() {
  const probeArgs = AB_PREFIX.length ? [...AB_PREFIX, "--version"] : ["--version"];
  const probe = spawnSync(AB_BIN, probeArgs, { encoding: "utf8" });
  if (probe.status !== 0) {
    emit({
      success: false,
      error:
        "agent-browser CLI not found on PATH. Install or enable the agent-browser external skill before publishing.",
      errorCode: "unknown",
    });
  }
}

function parseArgs(argv) {
  let port = null;
  let payloadPath = null;
  let dryRun = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--port") port = Number(argv[++i]);
    else if (argv[i] === "--payload") payloadPath = argv[++i];
    else if (argv[i] === "--dry-run") dryRun = true;
  }
  if (!port || !payloadPath) {
    emit({
      success: false,
      error:
        "Usage: node linkedin-publish.cjs --port <cdpPort> --payload <job.json> [--dry-run]",
      errorCode: "unknown",
    });
  }
  return {
    port,
    payload: JSON.parse(readFileSync(payloadPath, "utf8")),
    dryRun,
  };
}

function connectSession(port) {
  requireAb(["connect", String(port)], "connect CDP session");
}

function validatePayload(payload) {
  if (!String(payload?.text ?? "").trim()) {
    throw {
      message: "payload.text is required and must be non-empty",
      errorCode: "unknown",
    };
  }
  if (
    Object.prototype.hasOwnProperty.call(payload ?? {}, "expectedHandle") &&
    !String(payload.expectedHandle ?? "").trim()
  ) {
    throw {
      message: "payload.expectedHandle must be non-empty when supplied",
      errorCode: "wrong_account",
    };
  }
}

const LI_SELECTORS = {
  tiptapEditor:
    ".tiptap.ProseMirror, .editor-content .ProseMirror, [contenteditable=\"true\"].ProseMirror, .ql-editor",
  fileInput: "input[type=\"file\"]",
};

/**
 * Buttons LinkedIn may render without a stable class. agent-browser takes plain CSS only: with
 * `:has-text()` in a selector list, the whole list matches nothing. So a button is looked up in the
 * page, by class or else by its exact label, and marked with an attribute that CSS can select.
 */
const LI_BUTTONS = {
  start: {
    css: "button.share-box-feed-entry__trigger, .share-box-feed-entry__top-bar button",
    label: "Start a post",
  },
  next: { css: "button.share-box-footer__primary-btn", label: "Next", inDialog: true },
  media: {
    css: "button[aria-label*=\"media\" i], button[aria-label*=\"photo\" i], button[aria-label*=\"video\" i], button.share-promoted-detour-button",
    label: "Add media",
    inComposer: true,
  },
  post: { css: "button.share-actions__primary-action", label: "Post", inComposer: true },
};

/** The composer's editor. The page of a post also has one for comments, so a repost marks its own. */
let editorSelector = LI_SELECTORS.tiptapEditor;
const REPOST_EDITOR = '[data-signals-editor="repost"]';

/** In the page: the dialog the editor is in. A feed or a chat can have buttons with the same names. */
const composerJs = () => `(() => {
  const editor = document.querySelector(${JSON.stringify(editorSelector)});
  return editor && editor.closest('[role="dialog"], .share-box');
})()`;

function buttonSelector(name) {
  return `[data-signals-button="${name}"]`;
}

/** Marks the one matching button. Several buttons with the same label are no match. */
function markButton(name) {
  const js = `(() => {
    const spec = ${JSON.stringify(LI_BUTTONS[name])};
    document.querySelectorAll('${buttonSelector(name)}').forEach((el) => el.removeAttribute("data-signals-button"));
    let roots = [document];
    if (spec.inDialog) roots = Array.from(document.querySelectorAll('[role="dialog"]'));
    if (spec.inComposer) roots = [${composerJs()}].filter(Boolean);
    const label = (el) => (el.getAttribute("aria-label") || el.textContent || "").replace(/\\s+/g, " ").trim();
    let button = roots.map((root) => root.querySelector(spec.css)).find(Boolean);
    if (!button) {
      const found = new Set(roots.flatMap((root) =>
        Array.from(root.querySelectorAll('button, [role="button"]')).filter((el) => label(el) === spec.label)));
      button = found.size === 1 ? Array.from(found)[0] : null;
    }
    if (!button) return false;
    button.setAttribute("data-signals-button", "${name}");
    return true;
  })()`;
  return parseEvalJsonValue(runAb(["eval", js]).stdout) === true;
}

function waitForButton(name, context) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (markButton(name)) return buttonSelector(name);
    sleep(300);
  }
  throw {
    message: `${context}: timed out waiting for the "${LI_BUTTONS[name].label}" button`,
    errorCode: "timeout",
  };
}

function openLinkedInFeed() {
  requireAb(["open", LINKEDIN_FEED_URL], "open linkedin feed");
  sleep(2000);
}

/** `/in/Name`, `in/name/`, `@name`, a profile URL or a percent-encoded name, as one comparable name. */
function linkedInVanity(value) {
  const raw = String(value ?? "")
    .trim()
    .replace(/^@/, "")
    .replace(/^(?:https?:\/\/[^/]+)?\/?(?:in\/)?/i, "")
    .split(/[/?#]/)[0];
  try {
    return decodeURIComponent(raw).normalize("NFC").toLowerCase();
  } catch {
    return raw.normalize("NFC").toLowerCase();
  }
}

/**
 * The signed-in member, from LinkedIn's own redirect: `/in/me/` leads only a signed-in session to
 * its own profile. The feed's navigation may name nobody, and a profile link in the feed can be
 * anyone's, so neither is asked. Without an answer nothing is posted.
 */
function detectLinkedInMember() {
  requireAb(["open", LINKEDIN_SELF_PROFILE_URL], "open own linkedin profile");
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    let url = null;
    try {
      url = new URL(runAb(["get", "url"]).stdout);
    } catch {
      // Not on a page yet.
    }
    if (url && /(^|\.)linkedin\.com$/i.test(url.hostname)) {
      const path = url.pathname.toLowerCase();
      if (
        path === "/" ||
        (!path.startsWith("/in/") && LINKEDIN_SIGNED_OUT_PATHS.some((part) => path.includes(part)))
      ) {
        throw {
          message: "LinkedIn isn't signed in. Sign in to LinkedIn in this browser session, then try again. Nothing was posted.",
          errorCode: "session_expired",
        };
      }
      const vanity = /^\/in\/[^/]+/i.test(url.pathname) ? linkedInVanity(url.pathname) : "";
      // `/in/unavailable/` is LinkedIn's page for a missing profile.
      if (vanity && vanity !== "me" && vanity !== "unavailable") return vanity;
    }
    if (Date.now() >= deadline) {
      throw {
        message:
          "Could not read which LinkedIn member is signed in. Check that your own LinkedIn profile opens in this browser session, then try again. Nothing was posted.",
        errorCode: "unknown",
      };
    }
    sleep(300);
  }
}

function openComposer() {
  if (abCount(LI_SELECTORS.tiptapEditor) === 0) {
    const trigger = waitForButton("start", "wait for composer trigger");
    requireAb(["click", trigger], "open linkedin composer");
    sleep(1500);
  }
  waitForSelector(LI_SELECTORS.tiptapEditor, "wait for tiptap editor");
}

/**
 * Attaches the files and confirms them, before the text: a link in it brings a preview picture.
 * Marks everything the composer then shows and returns how much that is, from the same reading that
 * found enough: between two readings a picture could go. It is never less than the number of files.
 */
function uploadMedia(mediaPaths) {
  if (!mediaPaths.length) return 0;
  const before = readComposerMedia().shown;
  requireAb(["click", waitForButton("media", "wait for the composer's media button")], "click media button");
  sleep(1000);
  waitForSelector(LI_SELECTORS.fileInput, "wait for linkedin file input");
  // In one command: a second one could replace the files of the first.
  requireAb(["upload", LI_SELECTORS.fileInput, ...mediaPaths], "upload media", "upload_failed");
  sleep(2000);

  // If a Next button appears (photo crop/edit modal), click it
  if (markButton("next")) {
    requireAb(["click", buttonSelector("next")], "click media next button");
    sleep(1500);
  }

  // Re-ensure main compose dialog is ready
  waitForSelector(LI_SELECTORS.tiptapEditor, "wait for tiptap editor after media attachment");
  const files = mediaPaths.length;
  return waitForMedia(
    ({ shown }) => shown - before >= files,
    ({ shown }) => `The LinkedIn composer shows ${Math.max(0, shown - before)} of ${files} media files.`,
    true,
  ).shown;
}

/**
 * Pictures, videos and documents the composer shows, the member photo included, and how many of
 * them are still the ones marked earlier.
 */
function readComposerMedia(mark = false) {
  const js = `(() => {
    const composer = ${composerJs()};
    if (!composer) return null;
    const media = Array.from(composer.querySelectorAll("img, video, canvas, iframe"));
    const kept = media.filter((el) => el.hasAttribute("data-signals-media")).length;
    if (${mark}) media.forEach((el) => el.setAttribute("data-signals-media", ""));
    return { shown: media.length, kept };
  })()`;
  const media = parseEvalJsonValue(requireAb(["eval", js], "look for attached media").stdout);
  if (typeof media?.shown !== "number") throw { message: "Could not look into the LinkedIn composer. Nothing was posted." };
  return media;
}

/** Returns the reading that was enough. With `mark`, that reading also marked what it counted. */
function waitForMedia(isThere, describe, mark = false) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const media = readComposerMedia(mark);
    if (isThere(media)) return media;
    if (Date.now() >= deadline) throw { message: `${describe(media)} Nothing was posted.`, errorCode: "upload_failed" };
    sleep(300);
  }
}

/**
 * No picture may go while the text is typed. A link in the text can bring a preview picture: when a
 * marked picture is gone, one of the others may be that preview, so it doesn't count.
 */
function assertMediaKept(confirmed, text) {
  const preview = /[^\s.]\.[^\s.]/.test(text) ? 1 : 0;
  waitForMedia(
    ({ shown, kept }) => shown >= confirmed + (kept < confirmed ? preview : 0),
    () => "An attached file is no longer in the LinkedIn composer after the text was written.",
  );
}

/** Editors turn line breaks into paragraphs, so only the words and their order can be compared. */
function normalizeText(value) {
  return String(value ?? "").normalize("NFC").replace(/[\u200B\uFEFF]/g, "").replace(/\s+/g, " ").trim();
}

function injectTipTapText(text) {
  // Focus the TipTap / ProseMirror editor
  requireAb(["click", editorSelector], "focus tiptap editor");
  sleep(300);

  // Use native CDP keyboard input (Input.insertText)
  // This triggers browser-level trusted beforeinput events that TipTap/ProseMirror
  // intercepts to dispatch ProseMirror transactions, keeping React state in sync.
  requireAb(["keyboard", "inserttext", text], "insert text into tiptap editor");
  sleep(500);
}

function assertPreFlight(expectedText) {
  const postButton = waitForButton("post", "wait for linkedin post button");
  const checkJs = `(() => {
    const ed = document.querySelector(${JSON.stringify(editorSelector)});
    const postBtn = document.querySelector(${JSON.stringify(postButton)});
    const text = ed ? (ed.innerText || ed.textContent || '') : '';
    return JSON.stringify({
      text,
      isPostEnabled: Boolean(postBtn) && postBtn.getAttribute('aria-disabled') !== 'true' && !postBtn.disabled
    });
  })()`;
  const raw = requireAb(["eval", checkJs], "run pre-flight check").stdout;
  const parsed = parseEvalJsonValue(raw);
  if (!parsed || typeof parsed !== "object") {
    throw {
      message: `Failed to parse pre-flight status: ${raw}`,
      errorCode: "unknown",
    };
  }

  if (normalizeText(parsed.text) !== normalizeText(expectedText)) {
    throw {
      message: normalizeText(parsed.text)
        ? "The LinkedIn editor holds another text than the job, for example an old draft. Clear the editor in the browser session, then try again. Nothing was posted."
        : "TipTap editor state synchronization failed: editor text is empty after insertion. Nothing was posted.",
      errorCode: "tiptap_desync",
    };
  }

  if (!parsed.isPostEnabled) {
    throw {
      message: "LinkedIn Post button remains disabled after text insertion.",
      errorCode: "post_button_disabled",
    };
  }
  return postButton;
}

/**
 * Links in LinkedIn's messages, where it offers the post that was just made. A post in the feed is
 * no evidence: it is usually somebody else's. Throws when the page can't be read.
 */
function readPostLinks() {
  const js = `(() => Array.from(document.querySelectorAll('.artdeco-toast-item a, [role="alert"] a, [role="status"] a'))
    .filter((a) => !a.closest("main"))
    .map((a) => a.href))()`;
  const links = parseEvalJsonValue(requireAb(["eval", js], "read LinkedIn's messages").stdout);
  if (!Array.isArray(links)) throw { message: "Could not read LinkedIn's messages." };
  return links.filter((link) => /^https:\/\/([a-z0-9-]+\.)*linkedin\.com\/(feed\/update|posts)\//i.test(link));
}

/**
 * The ID of a post, only from where LinkedIn puts it: `/feed/update/urn:li:activity:123`, also
 * percent-encoded, or the end of `/posts/name_words-activity-7123456789012345678-abcd`. A `/posts/`
 * address has words of the post in it ("market-share-50"), so there only a long number counts.
 */
function postIdFromLink(link) {
  const path = new URL(link).pathname.replace(/%3A/gi, ":");
  const urn = path.match(/^\/feed\/update\/urn:li:(?:activity|share|ugcPost):(\d+)(?:\/|$)/i);
  if (urn) return urn[1];
  if (!/^\/posts\//i.test(path)) return null;
  return Array.from(path.matchAll(/[-_](?:activity|share|ugcPost)-(\d{15,})(?=[-/]|$)/gi)).pop()?.[1] ?? null;
}

/**
 * The new post: the only link that wasn't there before Post was clicked, if it carries an ID.
 * LinkedIn's message can take a while, so this looks until there is a new link; that one decides.
 */
function findPublishedPost(linksBefore, deadline) {
  for (;;) {
    const added = Array.from(new Set(readPostLinks().filter((link) => !linksBefore.includes(link))));
    if (added.length > 0) {
      const platformPostId = added.length === 1 ? postIdFromLink(added[0]) : null;
      return platformPostId ? { platformPostId, platformUrl: added[0] } : null;
    }
    if (Date.now() >= deadline) return null;
    sleep(500);
  }
}

/**
 * A dry run doesn't take the job, and can run without one. This file says that a dry run is about to click
 * "Repost", or has clicked it and saw no menu yet. It goes as soon as the menu is there.
 */
function dryRunMark(payload) {
  const item = createHash("sha256").update(String(payload.contentItemId ?? payload.jobId ?? payload.sourcePostUrl)).digest("hex");
  return join(tmpdir(), `signals-linkedin-repost-${item.slice(0, 32)}`);
}

/** Makes a real run the only one that may post, or stops. A dry run only writes down that it clicks. */
async function takeJob(payload, dryRun) {
  if (dryRun) {
    try {
      writeFileSync(dryRunMark(payload), "Repost", { flag: "wx" });
    } catch (error) {
      otherRunMayHavePosted ||= error?.code === "EEXIST";
      throw { message: `Could not write down that this run clicks: ${error?.message}. Nothing was posted.` };
    }
    return;
  }
  held = { payload, run: randomUUID() };
  const { answer, code, error } = await askForRepostJob("take", { ...held, baseUrl: process.env.SIGNALS_BASE_URL });
  held.isSure = answer === "done";
  if (held.isSure) return;
  if (answer === "refused") held = null;
  otherRunMayHavePosted ||= code === "REPOST_MAY_BE_OUT";
  throw { message: `Signals didn't give the job to this run${error ? ` (${error})` : ""}. Nothing was posted.` };
}

/** Runs one of the readings of `linkedin-repost-page.cjs` in the page. */
function readPage(name, input, context) {
  return parseEvalJsonValue(requireAb(["eval", `(() => { ${PAGE_JS} return ${name}(document, ${JSON.stringify(input)}); })()`], context).stdout);
}

/** Reads until the answer is good, or gives the last one when the time is over. */
function readPageUntil(name, input, context, isGood) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const answer = readPage(name, input, context);
    if (isGood(answer) || Date.now() >= deadline) return answer;
    sleep(300);
  }
}

function unavailable(message) {
  return { message: `${message} Nothing was posted.`, errorCode: "source_unavailable" };
}

/** Where the tab is: `url` on LinkedIn, or null, and whether that page asks for a sign-in. */
function whereOnLinkedIn() {
  let url = null;
  try {
    url = new URL(runAb(["get", "url"]).stdout);
  } catch {
    // No page.
  }
  if (!url || !/(^|\.)linkedin\.com$/i.test(url.hostname)) return { url: null, isSignedOut: false };
  return { url: url.href, isSignedOut: LINKEDIN_SIGNED_OUT_PATHS.some((part) => url.pathname.toLowerCase().startsWith(part)) };
}

/** The address of the approved post's page. Only for the time before anything is clicked. */
function sourcePageUrl() {
  const { url, isSignedOut } = whereOnLinkedIn();
  if (!url) throw unavailable("The post to repost didn't open on LinkedIn.");
  if (isSignedOut) {
    throw { message: "LinkedIn isn't signed in. Sign in to LinkedIn in this browser session, then try again. Nothing was posted.", errorCode: "session_expired" };
  }
  return url;
}

/**
 * Opens the approved post and its "Repost with your thoughts". The entry "Repost" next to it posts at
 * once and is never clicked. Nor is a "Repost" button that doesn't say itself that it opens a menu.
 */
async function openRepostComposer(approved, handle, payload, dryRun) {
  requireAb(["open", approved.url], "open the post to repost", "source_unavailable");
  sleep(2000);
  const read = () => readPage("readSource", { ...approved, pageUrl: sourcePageUrl() }, "read the post to repost");
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let source = read();
  while (source?.problem && Date.now() < deadline) {
    sleep(300);
    source = read();
  }
  if (source?.problem !== null) throw unavailable(source?.problem ?? "The post to repost can't be read.");

  await takeJob(payload, dryRun);
  // Signals can take its time to answer, so the page is read once more right before the click.
  try {
    source = read();
    if (source?.problem !== null) throw unavailable(source?.problem ?? "The post to repost can't be read.");
  } catch (error) {
    if (dryRun) unlinkSync(dryRunMark(payload));
    throw error;
  }
  logPhase('clicking Repost to open its menu; without a menu the repost may be out');
  submittedAs = handle;
  submittedWith = "Repost";
  requireAb(["click", `[data-signals-button="repost"]${OPENS_MENU}`], "open LinkedIn's repost menu");
  const menu = readPageUntil("readMenu", { withThoughtsLabel: WITH_THOUGHTS_LABEL }, "read LinkedIn's repost menu", (answer) => answer?.entries > 0);
  if (!(menu?.entries > 0)) throw { message: 'no menu with "Repost with your thoughts" opened' };
  // The menu is open, so that click has posted nothing.
  if (dryRun) unlinkSync(dryRunMark(payload));
  submittedAs = null;
  submittedWith = "Post";
  logPhase("the menu is open, nothing is posted");
  if (menu.entries !== 1) throw { message: `LinkedIn's menu shows "Repost with your thoughts" ${menu.entries} times. Nothing was posted.` };

  requireAb(["click", '[data-signals-button="with-thoughts"]'], 'choose "Repost with your thoughts"');
  const editors = readPageUntil("markRepostEditor", { css: LI_SELECTORS.tiptapEditor }, "find the repost's editor", (count) => count === 1);
  if (editors !== 1) throw { message: "LinkedIn's repost window didn't open with one text field. Nothing was posted.", errorCode: "timeout" };
  editorSelector = REPOST_EDITOR;
  return source.showsNumber === true;
}

/** The window for the repost must show the approved post below the text. */
function assertRepostCard(approved, showsNumber) {
  const card = readPageUntil("readCard", { ...approved, showsNumber, editor: editorSelector }, "read the post in the repost window", (answer) => answer?.problem === null);
  if (card?.problem !== null) throw unavailable(card?.problem ?? "The repost window can't be read.");
}

/**
 * Opens the new post once, at the address from LinkedIn's own message, and looks for the own words and
 * the author of the approved post. No second address, no search: without proof the result stays uncertain.
 */
function assertRepostIsThere(post, approved, text) {
  requireAb(["open", post.platformUrl], "open the new repost");
  sleep(2000);
  const { url, isSignedOut } = whereOnLinkedIn();
  if (!url) throw { message: `the page of the new repost didn't open on LinkedIn, at the address ${post.platformUrl}` };
  if (isSignedOut) throw { message: `LinkedIn asked for a sign-in when the new repost was opened, at the address ${post.platformUrl}` };
  const found = readPageUntil("readRepost", { ...approved, text }, "read the new repost", (answer) => answer?.problem === null);
  if (found?.problem !== null) throw { message: `${found?.problem ?? "The new repost can't be read."} LinkedIn gave the address ${post.platformUrl}` };
}

async function main() {
  const { port, payload, dryRun } = parseArgs(process.argv);
  ensureAgentBrowser();

  try {
    validatePayload(payload);
    const approved = approvedRepost(payload);
    logPhase(`start dryRun=${dryRun}`);
    if (!dryRun) {
      await verifyPublishJob({
        payload,
        platform: "linkedin",
        baseUrl: process.env.SIGNALS_BASE_URL,
      });
    }
    if (approved && existsSync(dryRunMark(payload))) {
      // The real run takes the job, so that Signals knows it, too.
      otherRunMayHavePosted = true;
      if (!dryRun) await takeJob(payload, dryRun);
      throw { message: "a dry run clicked Repost and didn't finish" };
    }
    connectSession(port);
    const startedInBlankTab = runAb(["get", "url"]).stdout === SIGNALS_BLANK_TAB_URL;

    const detectedHandle = detectLinkedInMember();
    const expectedHandle = payload.expectedHandle;
    if (expectedHandle && linkedInVanity(expectedHandle) !== detectedHandle) {
      emit({
        success: false,
        error: `Wrong LinkedIn identity active: expected ${expectedHandle}, detected /in/${detectedHandle}`,
        errorCode: "wrong_account",
        expectedHandle,
        detectedHandle,
      });
      return;
    }
    const handle = expectedHandle ?? `/in/${detectedHandle}`;

    let showsNumber = false;
    if (approved) {
      showsNumber = await openRepostComposer(approved, handle, payload, dryRun);
    } else {
      openLinkedInFeed();
      openComposer();
    }

    // 1. Upload and confirm media first, so the compose view is stable
    const mediaPaths = Array.isArray(payload.mediaPaths) ? payload.mediaPaths : [];
    const confirmedMedia = uploadMedia(mediaPaths);

    // 2. Inject text natively into TipTap / ProseMirror
    injectTipTapText(payload.text);

    // 3. Pre-flight assertion: the text is right, and no picture went since it was confirmed. The
    // pictures come last: nothing else is asked of the browser between that count and the click.
    const postButton = assertPreFlight(payload.text);
    const linksBefore = readPostLinks();
    if (approved) assertRepostCard(approved, showsNumber);
    if (mediaPaths.length > 0) assertMediaKept(confirmedMedia, payload.text);

    if (dryRun) {
      emit({
        success: true,
        dryRun: true,
        handle,
        message: `LinkedIn compose filled and verified${approved ? " above the approved post" : ""}; Post was not clicked (dry-run).`,
      });
      return;
    }

    logPhase("clicking Post; from here on the post may be out");
    submittedAs = handle;
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    requireAb(["click", postButton], "click linkedin post button");
    sleep(4000);

    const post = findPublishedPost(linksBefore, deadline);
    if (!post) {
      await emitFailure("LinkedIn showed no link to it");
      return;
    }
    if (approved) {
      if (post.platformPostId === approved.id) throw { message: "LinkedIn's message links to the reposted post, not to a new one" };
      if (!/^(www\.)?linkedin\.com$/i.test(new URL(post.platformUrl).hostname)) throw { message: `LinkedIn gave the address ${post.platformUrl}` };
      assertRepostIsThere(post, approved, payload.text);
    }
    // Give the tab back for the next check. In any other case the page stays, for somebody to look at.
    if (startedInBlankTab) runAb(["open", SIGNALS_BLANK_TAB_URL], 10_000);
    emit({ success: true, handle, ...post });
  } catch (err) {
    otherRunMayHavePosted ||= err?.isTaken === true;
    const message = err?.message ?? String(err);
    await emitFailure(message, err?.errorCode ?? (message.toLowerCase().includes("captcha") ? "captcha" : "unknown"));
  }
}

process.on("uncaughtException", (err) => {
  if (resultEmitted) return;
  emitFailure(err?.message ?? String(err), "unknown");
});

process.on("unhandledRejection", (reason) => {
  if (resultEmitted) return;
  emitFailure(String(reason ?? "unhandled rejection"), "unknown");
});

main();
