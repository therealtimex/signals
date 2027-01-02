#!/usr/bin/env node
/**
 * Deterministic X publish via host agent-browser CLI (external skill dependency).
 *
 * Usage:
 *   node scripts/x-publish.cjs --port <cdpPort> --payload <job.json>
 *
 * Requires `agent-browser` on PATH (provisioned external skill).
 * stdout (last line): JSON result
 */
"use strict";

const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { verifyPublishJob } = require("./publish-job-guard.cjs");

const { parseEvalJsonArray, parseEvalJsonValue } = require("./parse-eval-json-array.cjs");
const {
  canonicalComposeText,
  matchComposeSnapshot,
  normalizeComposeText,
  readComposeSnapshotEvalJs,
  selectComposeContentsEvalJs,
  comparableText,
  withoutLastAddress,
} = require("./x-compose-text.cjs");
const { BUTTON, newDesign } = require("./x-new-design.cjs");
const { clickOnce } = require("./x-click-once.cjs");

const SESSION = process.env.SIGNALS_PUBLISH_AB_SESSION || "signals-publish";
const AB_BIN = process.env.AGENT_BROWSER_BIN || "agent-browser";
const AB_PREFIX = process.env.AGENT_BROWSER_BIN_ARGS
  ? process.env.AGENT_BROWSER_BIN_ARGS.split(" ").filter(Boolean)
  : [];
const X_HOME_URL = "https://x.com/home";
const X_COMPOSE_POST_URL = "https://x.com/compose/post";
const TYPE_SETTLE_MS = 2500;
const THREAD_ADD_WAIT_MS = 3500;
const COMPOSE_WAIT_TIMEOUT_MS = 15_000;

/** The window for a new post on X's new design. */
const NEW_POST = { label: "What's happening?", button: "Post" };
const onNewDesign = newDesign({ requireAb, sleep });
const sending = clickOnce({ runAb, sleep });

/** How much of a text the new post has to show. */
const SHOWN_CHARACTERS = 80;
const RELOAD_PROFILE_MS = 10_000;

let activeComposeScope = null;
/** From the beginning of the work in the window for a new post, or of a repost or a quote. */
let isWriting = false;
/** From the click that sends on, unless the button got none. */
let postMayBeOut = false;
let resultEmitted = false;

function logPhase(message) {
  process.stderr.write(`x-publish: ${message}\n`);
}

function emit(result) {
  resultEmitted = true;
  const line = JSON.stringify(result);
  process.stdout.write(`${line}\n`);
  process.exit(result.success ? 0 : 1);
}

function emitFatal(message, errorCode = "unknown") {
  emit({ success: false, error: message, errorCode });
}

function normalizeThreadTexts(payload) {
  const raw = payload?.threadTexts;
  if (!raw) return [];
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => String(entry)).filter((entry) => entry.trim());
}

function normalizeKind(payload) {
  const kind = payload?.kind;
  if (kind === "repost" || kind === "quote") return kind;
  return "original";
}

function resolvePayloadSourceUrl(payload) {
  const url = String(payload?.sourcePostUrl ?? "").trim();
  if (url) return url;
  const id = String(payload?.sourcePostId ?? "").trim();
  if (!id) return null;
  return `https://x.com/i/status/${id}`;
}

function validatePayload(payload) {
  const kind = normalizeKind(payload);
  if (kind === "original") {
    if (!String(payload?.text ?? "").trim()) {
      throw {
        message: "payload.text is required and must be non-empty",
        errorCode: "unknown",
      };
    }
  } else {
    if (!resolvePayloadSourceUrl(payload)) {
      throw {
        message: "payload.sourcePostUrl or payload.sourcePostId is required for repost/quote jobs",
        errorCode: "unknown",
      };
    }
    if (kind === "quote" && !String(payload?.text ?? "").trim()) {
      throw {
        message: "payload.text is required for quote-post jobs",
        errorCode: "unknown",
      };
    }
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
  if (payload?.threadText != null && payload.threadTexts == null) {
    throw {
      message:
        "payload.threadTexts array is required for thread posts (found legacy threadText field)",
      errorCode: "unknown",
    };
  }
}

const ADD_BUTTON_CANDIDATES_DIALOG = [
  '[role="dialog"] [data-testid="addButton"]',
  '[role="dialog"] button[aria-label="Add post"]',
  '[role="dialog"] button[aria-label="添加帖子"]',
  '[role="dialog"] [aria-label="Add post"]',
];

const ADD_BUTTON_CANDIDATES_PAGE = [
  ...ADD_BUTTON_CANDIDATES_DIALOG,
  '[data-testid="addButton"]',
  'button[aria-label="Add post"]',
  'button[aria-label="添加帖子"]',
  '[aria-label="Add post"]',
];

const MODAL_ADD_BUTTON_CANDIDATES = ADD_BUTTON_CANDIDATES_PAGE;

const PAGE_ADD_BUTTON_CANDIDATES = ADD_BUTTON_CANDIDATES_PAGE;

function addButtonCountAvailable(scope) {
  for (const selector of scope.addButtonCandidates) {
    if (abCount(selector) > 0) return true;
  }
  return false;
}

const X_SELECTORS = {
  primaryColumn: '[data-testid="primaryColumn"]',
  loginButton: '[data-testid="loginButton"]',
  composeButton: '[data-testid="SideNav_NewTweet_Button"]',
  accountSwitcher: '[data-testid="SideNav_AccountSwitcher_Button"]',
  composeDialog: '[role="dialog"]',
  composeTweetTextarea: (index) =>
    `[role="dialog"] [data-testid="tweetTextarea_${index}"]`,
  composeTweetTextareaAny: '[role="dialog"] [data-testid^="tweetTextarea_"]',
  composeAddButton: '[role="dialog"] [data-testid="addButton"]',
  composeTweetButton: '[role="dialog"] [data-testid="tweetButton"]',
  composeFileInput: '[role="dialog"] input[data-testid="fileInput"]',
  tweetTextarea: (index) => `[data-testid="tweetTextarea_${index}"]`,
  tweetButton: '[data-testid="tweetButton"]',
  addButton: '[data-testid="addButton"]',
  fileInput: 'input[data-testid="fileInput"]',
  attachments: '[role="dialog"] [data-testid="attachments"]',
  profileLink: '[data-testid="AppTabBar_Profile_Link"]',
  desktopProfileLink: 'a[aria-label="Profile"]',
};

const X_LOGGED_IN_MARKERS = [
  X_SELECTORS.primaryColumn,
  X_SELECTORS.composeButton,
  X_SELECTORS.accountSwitcher,
  X_SELECTORS.profileLink,
  X_SELECTORS.desktopProfileLink,
];

const TWITTER_EPOCH_MS = 1288834974657;

function sleep(ms) {
  requireAb(["wait", String(ms)], "wait");
}

function abCount(selector) {
  const result = runAb(["get", "count", selector]);
  if (!result.ok) return 0;
  const count = Number(result.stdout);
  return Number.isFinite(count) ? count : 0;
}

function waitForSelector(selector, context, timeoutMs = COMPOSE_WAIT_TIMEOUT_MS) {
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

function composeEditableSelectors(wrapperSelector) {
  return [
    `${wrapperSelector} [contenteditable="true"]`,
    `${wrapperSelector} div[role="textbox"]`,
    `${wrapperSelector} [data-contents="true"]`,
    `${wrapperSelector} .public-DraftEditor-content`,
    `${wrapperSelector} [data-testid*="RichText"]`,
    wrapperSelector,
  ];
}

function readComposeText(wrapperSelector, scope = activeComposeScope) {
  const indexMatch =
    wrapperSelector.match(/signals-publish-thread-(\d+)/) ||
    wrapperSelector.match(/tweetTextarea_(\d+)/);
  const index = indexMatch ? Number(indexMatch[1]) : 0;
  const zeroSelector = scope
    ? threadTextareaZeroSelector(scope)
    : '[data-testid="tweetTextarea_0"]';
  const js = `(() => {
    const numbered = document.querySelector(${JSON.stringify(wrapperSelector)});
    const zeros = document.querySelectorAll(${JSON.stringify(zeroSelector)});
    const root = numbered || zeros[${index}] || null;
    if (!root) return JSON.stringify("");
    const editable =
      root.querySelector('[contenteditable="true"]') ||
      root.querySelector('[role="textbox"]') ||
      root.querySelector('[data-contents="true"]') ||
      root;
    return JSON.stringify(
      String(editable.innerText || editable.textContent || "")
        .replace(/\\s+/g, " ")
        .trim()
    );
  })()`;
  const raw = abText(["eval", js]);
  const value = parseEvalJsonValue(raw);
  return normalizeTweetText(String(value ?? ""));
}

function readComposeSnapshot(wrapperSelector) {
  const raw = abText(["eval", readComposeSnapshotEvalJs(wrapperSelector)]);
  const parsed = parseEvalJsonValue(raw);
  return parsed && typeof parsed === "object" ? parsed : null;
}

function composeTextMatches(wrapperSelector, expected) {
  if (!canonicalComposeText(expected)) return true;
  return matchComposeSnapshot(readComposeSnapshot(wrapperSelector), expected).ok;
}

function assertAllComposeSlotsReadyToSubmit(payload) {
  if (activeComposeScope.mode === "new") {
    onNewDesign.assertReady(NEW_POST, payload.text, allMediaPaths(payload).length);
    return;
  }
  const threadTexts = normalizeThreadTexts(payload);
  const slots = [payload.text, ...threadTexts];
  for (let i = 0; i < slots.length; i++) {
    assertComposeReadyToSubmit(
      activeComposeScope.tweetTextarea(i),
      slots[i],
      i === 0 ? "pre-submit compose" : `pre-submit thread slot ${i}`
    );
  }
}

function assertComposeReadyToSubmit(wrapperSelector, expected, context) {
  const snapshot = readComposeSnapshot(wrapperSelector);
  const match = matchComposeSnapshot(snapshot, expected);
  if (match.ok) return snapshot;
  throw {
    message: `${context}: compose editor does not contain the full drafted text (${match.reason}; expected ${JSON.stringify(match.expected)}, actual ${JSON.stringify(match.actual)})`,
    errorCode: "compose_invalid",
  };
}

function focusComposeEditable(wrapperSelector, context) {
  const scrollJs = `(() => {
    const root = document.querySelector(${JSON.stringify(wrapperSelector)});
    if (!root) return false;
    const editable =
      root.querySelector('[contenteditable="true"]') ||
      root.querySelector('[role="textbox"]') ||
      root.querySelector('[data-contents="true"]') ||
      root;
    editable.scrollIntoView({ block: "center", inline: "center" });
    return true;
  })()`;
  try {
    abText(["eval", scrollJs]);
  } catch {}

  for (const sel of composeEditableSelectors(wrapperSelector)) {
    if (abCount(sel) > 0) {
      const res = runAb(["click", sel]);
      if (res.ok) return sel;
    }
  }
  const res = runAb(["click", wrapperSelector]);
  if (res.ok) return wrapperSelector;

  const evalRes = parseEvalJsonValue(
    abText(["eval", focusComposeEditableEvalJs(wrapperSelector)])
  );
  if (evalRes?.ok) return wrapperSelector;

  requireAb(["click", wrapperSelector], `${context} focus wrapper`);
  return wrapperSelector;
}

function focusComposeEditableEvalJs(wrapperSelector) {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(wrapperSelector)});
    if (!root) return JSON.stringify({ ok: false });
    const editable =
      root.querySelector('[contenteditable="true"]') ||
      root.querySelector('[role="textbox"]') ||
      root.querySelector('[data-contents="true"]') ||
      root;
    editable.scrollIntoView({ block: "center", inline: "center" });
    editable.focus();
    return JSON.stringify({
      ok:
        editable === document.activeElement ||
        root.contains(document.activeElement),
    });
  })()`;
}

function selectComposeContents(wrapperSelector) {
  parseEvalJsonValue(abText(["eval", selectComposeContentsEvalJs(wrapperSelector)]));
}

function insertComposeTextViaCdp(wrapperSelector, text, context) {
  focusComposeEditable(wrapperSelector, context);
  parseEvalJsonValue(abText(["eval", focusComposeEditableEvalJs(wrapperSelector)]));
  selectComposeContents(wrapperSelector);
  requireAb(["keyboard", "inserttext", text], `${context} CDP inserttext`);
}

function insertComposeTextViaClipboard(wrapperSelector, text, context) {
  focusComposeEditable(wrapperSelector, `${context} clipboard focus`);
  requireAb(["clipboard", "write", text], `${context} clipboard write`);
  requireAb(["clipboard", "paste"], `${context} clipboard paste`);
}

function typeIntoComposeTextarea(wrapperSelector, text, context) {
  // One CDP Input.insertText of the entire payload, including newlines.
  // Never split on newline / insertParagraph, and never use
  // document.execCommand("selectAll"|"delete"|"insertText") — those paths
  // either wipe Draft's DOM or serialize only the focused active block.
  insertComposeTextViaCdp(wrapperSelector, text, context);
  sleep(400);

  if (!composeTextMatches(wrapperSelector, text)) {
    insertComposeTextViaCdp(wrapperSelector, text, `${context} retry`);
    sleep(400);
  }

  if (!composeTextMatches(wrapperSelector, text)) {
    insertComposeTextViaClipboard(wrapperSelector, text, context);
    sleep(400);
  }

  assertComposeReadyToSubmit(wrapperSelector, text, context);
  sleep(TYPE_SETTLE_MS);
}

function focusAddButtonEval(scope) {
  return parseEvalJsonValue(
    abText(["eval", focusLastAddButtonEvalJs(scope.addButtonCandidates)])
  );
}

function waitForFocusableAddButton(scope, context, timeoutMs = COMPOSE_WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (addButtonCountAvailable(scope)) return { ok: true, via: "count" };
    const parsed = focusAddButtonEval(scope);
    if (parsed?.ok) return parsed;
    sleep(300);
  }
  throw {
    message: `${context}: timed out waiting for focusable thread add button`,
    errorCode: "timeout",
  };
}

function activateAddKeyboardEvalJs(candidates) {
  return `(() => {
    const queries = ${JSON.stringify(candidates)};
    let btn = null;
    for (const q of queries) {
      const found = document.querySelectorAll(q);
      if (found.length) btn = found[found.length - 1];
    }
    if (!btn) return JSON.stringify({ ok: false, reason: "no_add_button" });
    try {
      btn.focus();
    } catch {}
    try {
      btn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        })
      );
      btn.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        })
      );
    } catch {}
    return JSON.stringify({ ok: true, via: "keyboard_eval" });
  })()`;
}

function focusComposeAddButton(scope) {
  for (const selector of scope.addButtonCandidates) {
    if (abCount(selector) > 0) {
      runAb(["focus", selector]);
      return selector;
    }
  }
  const parsed = focusAddButtonEval(scope);
  if (parsed?.ok) {
    for (const selector of scope.addButtonCandidates) {
      if (abCount(selector) > 0) return selector;
    }
    return scope.addButton;
  }
  return null;
}

function activateAddViaA11y(scope, context) {
  const focused = focusComposeAddButton(scope);
  if (!focused && !addButtonCountAvailable(scope)) {
    throw {
      message: `${context}: could not find add post button for a11y activation`,
      errorCode: "timeout",
    };
  }
  sleep(300);
  // X rejects programmatic addButton clicks (resets composer). Screen-reader path: focus + Enter.
  const pressed = runAb(["press", "Enter"]);
  if (!pressed.ok) {
    const evalParsed = parseEvalJsonValue(
      abText(["eval", activateAddKeyboardEvalJs(scope.addButtonCandidates)])
    );
    if (!evalParsed?.ok) {
      throw {
        message: `${context}: Enter activation failed for add post button`,
        errorCode: "unknown",
      };
    }
  }
  sleep(400);
  if (focused) {
    runAb(["focus", focused]);
    sleep(200);
    runAb(["press", "Space"]);
    sleep(400);
  }
}

function ensureMainTweetCommitted(scope, text, context) {
  if (!text) return;
  const selector = scope.tweetTextarea(0);
  if (composeTextMatches(selector, text)) return;
  typeIntoComposeTextarea(selector, text, `${context} restore main tweet`);
  waitForFocusableAddButton(scope, `${context} wait for add after main restore`);
}

function focusLastAddButtonEvalJs(candidates) {
  return `(() => {
    const queries = ${JSON.stringify(candidates)};
    let btn = null;
    for (const q of queries) {
      const found = document.querySelectorAll(q);
      if (found.length) btn = found[found.length - 1];
    }
    if (!btn) return JSON.stringify({ ok: false, reason: "no_add_button" });
    try {
      btn.focus();
    } catch {}
    return JSON.stringify({
      ok: true,
      focused: document.activeElement === btn,
    });
  })()`;
}

function abUrl() {
  const result = runAb(["get", "url"]);
  return result.ok ? result.stdout.trim() : "";
}

function isComposePageUrl(url = abUrl()) {
  return /\/compose\//i.test(url);
}

/** For a list of selectors the browser takes the first match on the page, which can be behind the window. */
function preferFirst(list) {
  const [first] = list.split(", ");
  return abCount(first) > 0 ? first : list;
}

function buildComposeScope(mode) {
  if (mode === "new") return { mode, tweetButton: BUTTON };
  if (mode === "page") {
    const addButtonCandidates = PAGE_ADD_BUTTON_CANDIDATES;
    return {
      mode,
      tweetTextarea: (index) => `[data-testid="tweetTextarea_${index}"]`,
      tweetTextareaAny: '[data-testid^="tweetTextarea_"]',
      addButtonCandidates,
      addButton: addButtonCandidates[0],
      tweetButton: '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]',
      fileInput: 'input[data-testid="fileInput"]',
      attachments: '[data-testid="attachments"]',
    };
  }
  const addButtonCandidates = ADD_BUTTON_CANDIDATES_PAGE;
  return {
    mode: "modal",
    tweetTextarea: (index) =>
      `[role="dialog"] [data-testid="tweetTextarea_${index}"]`,
    tweetTextareaAny: '[role="dialog"] [data-testid^="tweetTextarea_"]',
    addButtonCandidates,
    addButton: addButtonCandidates[0],
    tweetButton:
      '[role="dialog"] [data-testid="tweetButton"], [role="dialog"] [data-testid="tweetButtonInline"], [data-testid="tweetButton"], [data-testid="tweetButtonInline"]',
    fileInput: '[role="dialog"] input[data-testid="fileInput"], input[data-testid="fileInput"]',
    attachments: '[role="dialog"] [data-testid="attachments"], [data-testid="attachments"]',
  };
}

function detectComposeUiMode() {
  if (abCount(X_SELECTORS.composeTweetTextarea(0)) > 0) {
    return "modal";
  }
  if (abCount(X_SELECTORS.tweetTextarea(0)) > 0) {
    return "page";
  }
  return onNewDesign.hasComposer(NEW_POST) ? "new" : null;
}

function resolveComposeScope() {
  if (isComposePageUrl()) {
    sleep(500);
    const mode = detectComposeUiMode();
    if (mode && mode !== "new") return buildComposeScope(mode);
    // An earlier dry run can have left its text and files in the new design's window.
    if (mode) requireAb(["open", X_COMPOSE_POST_URL], "open compose/post again");
  }

  openUrlResilient(X_COMPOSE_POST_URL, "open compose/post");
  sleep(1500);
  assertXLoggedIn();

  const deadline = Date.now() + COMPOSE_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const mode = detectComposeUiMode();
    if (mode) return buildComposeScope(mode);
    sleep(300);
  }

  if (isNewDesign()) onNewDesign.stopWithoutWindow();
  openUrlResilient(X_HOME_URL, "open X home for modal compose fallback");
  sleep(1000);
  waitForSelector(X_SELECTORS.composeButton, "wait for compose button");
  requireAb(["click", X_SELECTORS.composeButton], "open compose modal");
  sleep(1000);

  const modalDeadline = Date.now() + COMPOSE_WAIT_TIMEOUT_MS;
  while (Date.now() < modalDeadline) {
    const mode = detectComposeUiMode();
    if (mode) return buildComposeScope(mode);
    sleep(300);
  }

  throw {
    message:
      "Compose textarea not found on compose/post or home modal. X UI may have drifted.",
    errorCode: "timeout",
  };
}

function threadTextareaZeroSelector(scope) {
  return scope.mode === "page"
    ? '[data-testid="tweetTextarea_0"]'
    : '[role="dialog"] [data-testid="tweetTextarea_0"]';
}

function threadTextareaReady(scope, threadIndex) {
  if (abCount(scope.tweetTextarea(threadIndex)) > 0) return true;
  // Thread slots must use tweetTextarea_1, tweetTextarea_2, … — never duplicate tweetTextarea_0.
  if (threadIndex === 0) {
    return abCount(threadTextareaZeroSelector(scope)) > 0;
  }
  return false;
}

function markThreadTextareaViaEval(scope, threadIndex) {
  if (threadIndex === 0) {
    const numbered = scope.tweetTextarea(0);
    if (abCount(numbered) > 0) return numbered;
  }
  return null;
}

function resolveThreadTextareaSelector(scope, threadIndex) {
  const numbered = scope.tweetTextarea(threadIndex);
  if (abCount(numbered) > 0) return numbered;
  if (threadTextareaReady(scope, threadIndex)) {
    const marked = markThreadTextareaViaEval(scope, threadIndex);
    if (marked) return marked;
  }
  return numbered;
}

function waitForThreadTextarea(scope, threadIndex, context) {
  const deadline = Date.now() + COMPOSE_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const selector = resolveThreadTextareaSelector(scope, threadIndex);
    if (abCount(selector) > 0) return selector;
    sleep(300);
  }
  throw {
    message: `${context}: timed out waiting for thread textarea ${threadIndex}`,
    errorCode: "timeout",
  };
}

function collectComposeSlotsEvalJs(scope) {
  const rootExpr =
    scope.mode === "modal"
      ? "document.querySelector('[role=\"dialog\"]')"
      : "document.body";
  return `(() => {
    const root = ${rootExpr};
    if (!root) return JSON.stringify({ ok: false, reason: "no_compose_root" });
    const nodes = root.querySelectorAll('[data-testid^="tweetTextarea_"]');
    const slots = [];
    for (const node of nodes) {
      const testId = node.getAttribute("data-testid") || "";
      const m = testId.match(/^tweetTextarea_(\\d+)$/);
      if (!m) continue;
      const editable =
        node.querySelector('[contenteditable="true"]') ||
        node.querySelector('[role="textbox"]') ||
        node.querySelector('[data-contents="true"]') ||
        node;
      const text = String(editable.innerText || editable.textContent || "")
        .replace(/\\s+/g, " ")
        .trim();
      slots.push({ testId, index: Number(m[1]), text });
    }
    return JSON.stringify({ ok: true, slots });
  })()`;
}

function collectComposeSlots(scope) {
  const parsed = parseEvalJsonValue(abText(["eval", collectComposeSlotsEvalJs(scope)]));
  if (!parsed?.ok || !Array.isArray(parsed.slots)) {
    throw {
      message: "Could not read compose textarea slots from X UI.",
      errorCode: "unknown",
    };
  }
  return parsed.slots;
}

function validateComposeState(scope, payload) {
  if (scope.mode === "new") return { slotCount: 1 };
  const slots = collectComposeSlots(scope);
  const byIndex = new Map();
  const duplicateTestIds = new Set();
  const testIdCounts = new Map();

  for (const slot of slots) {
    testIdCounts.set(slot.testId, (testIdCounts.get(slot.testId) || 0) + 1);
    if (!byIndex.has(slot.index)) byIndex.set(slot.index, []);
    byIndex.get(slot.index).push(slot);
  }

  for (const [testId, count] of testIdCounts.entries()) {
    if (count > 1) duplicateTestIds.add(testId);
  }

  const mainNeedle = normalizeTweetText(payload.text).slice(0, 80);
  const threadTexts = normalizeThreadTexts(payload);
  const errors = [];

  if (duplicateTestIds.size > 0) {
    errors.push(
      `duplicate compose testids: ${[...duplicateTestIds].join(", ")}`
    );
  }

  const slot0 = byIndex.get(0)?.[0];
  const mainText = slot0 ? normalizeTweetText(slot0.text) : "";
  if (!slot0 || mainText !== normalizeTweetText(payload.text)) {
    errors.push("main tweet missing from tweetTextarea_0");
  }

  for (let i = 0; i < threadTexts.length; i++) {
    const threadIndex = i + 1;
    const threadNeedle = normalizeTweetText(threadTexts[i]).slice(0, 80);
    const numberedSlots = byIndex.get(threadIndex) || [];
    if (numberedSlots.length === 0) {
      errors.push(`tweetTextarea_${threadIndex} not found`);
      continue;
    }
    if (numberedSlots.length > 1) {
      errors.push(`tweetTextarea_${threadIndex} is duplicated`);
    }
    const threadText = normalizeTweetText(numberedSlots[0].text);
    if (threadText !== normalizeTweetText(threadTexts[i])) {
      errors.push(`thread slot ${threadIndex} text mismatch`);
    }
    if (mainNeedle && threadText.includes(mainNeedle) && threadNeedle !== mainNeedle) {
      errors.push(`thread slot ${threadIndex} duplicates main tweet text`);
    }
  }

  if (slot0 && threadTexts.length > 0) {
    const firstThreadNeedle = normalizeTweetText(threadTexts[0]).slice(0, 80);
    if (firstThreadNeedle && mainText.includes(firstThreadNeedle)) {
      errors.push("main tweetTextarea_0 contains continuation text");
    }
  }

  if (errors.length > 0) {
    throw {
      message: `Compose validation failed: ${errors.join("; ")}`,
      errorCode: "compose_invalid",
    };
  }

  return { slots, slotCount: slots.length };
}

function openUrlResilient(url, context) {
  const currentUrl = abUrl();
  if (currentUrl === url) return;
  const result = runAb(["open", url]);
  if (!result.ok) {
    if (/ERR_ABORTED/i.test(result.combined) && isXLoggedInPage()) {
      return;
    }
    const navResult = runAb(["eval", `window.location.href = ${JSON.stringify(url)};`]);
    if (navResult.ok) return;
    throw {
      message: `${context}: ${result.combined || "agent-browser command failed"}`,
      errorCode: "unknown",
    };
  }
}

function openXHomeResilient() {
  const currentUrl = abUrl();
  if (/x\.com|twitter\.com/i.test(currentUrl) && isXLoggedInPage()) {
    return;
  }
  openUrlResilient(X_HOME_URL, "open X home");
}

function activateComposeThreadAdd(scope, context, threadIndex, mainTweetText) {
  waitForFocusableAddButton(scope, context);
  const deadline = Date.now() + COMPOSE_WAIT_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (threadTextareaReady(scope, threadIndex)) return;

    activateAddViaA11y(scope, context);
    sleep(THREAD_ADD_WAIT_MS);
    if (threadTextareaReady(scope, threadIndex)) return;

    ensureMainTweetCommitted(scope, mainTweetText, context);
    sleep(500);
  }

  throw {
    message: `${context}: thread compose slot did not appear after a11y add activation`,
    errorCode: "compose_invalid",
  };
}

function runAb(args) {
  const spawnArgs = AB_PREFIX.length
    ? [...AB_PREFIX, "--session", SESSION, ...args]
    : ["--session", SESSION, ...args];
  const result = spawnSync(AB_BIN, spawnArgs, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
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
      error: "Usage: node x-publish.cjs --port <cdpPort> --payload <job.json> [--dry-run]",
      errorCode: "unknown",
    });
  }
  return {
    port,
    payload: JSON.parse(readFileSync(payloadPath, "utf8")),
    dryRun,
  };
}

function abBool(args) {
  const result = runAb(args);
  if (!result.ok) return false;
  return result.stdout.toLowerCase() === "true";
}

function abText(args) {
  const result = requireAb(args, args.join(" "));
  return result.stdout;
}

function normalizeTweetText(text) {
  return normalizeComposeText(text);
}

function extractStatusIdFromHref(href) {
  if (!href) return null;
  const match = href.match(/\/status\/(\d+)/);
  return match?.[1] ?? null;
}

function isStatusOwnedByHandle(href, handle) {
  const clean = handle.replace(/^@/, "").toLowerCase();
  try {
    const path = href.startsWith("http") ? new URL(href).pathname : href;
    const match = path.match(/^\/([^/]+)\/status\/(\d+)/);
    return match?.[1]?.toLowerCase() === clean;
  } catch {
    return false;
  }
}

function maxStatusIdNumeric(statusIds) {
  let max = 0n;
  for (const id of statusIds) {
    try {
      const value = BigInt(id);
      if (value > max) max = value;
    } catch {
      // ignore
    }
  }
  return max;
}

function statusIdToTimestampMs(statusId) {
  try {
    return Number(BigInt(statusId) >> 22n) + TWITTER_EPOCH_MS;
  } catch {
    return null;
  }
}

function selectNewOwnedStatus(candidates, handle, expectedText, baseline) {
  const whole = comparableText(expectedText);
  if (!whole) return null;
  const isNew = ({ statusId, href }) => {
    const createdAt = statusIdToTimestampMs(statusId);
    return createdAt !== null && createdAt >= baseline.capturedAtMs && !baseline.statusIds.has(statusId)
      && BigInt(statusId) > baseline.maxStatusId && isStatusOwnedByHandle(href, handle);
  };
  // The text of the whole article has that of a quoted post, too.
  const textsOf = ({ text, bodies = [] }) => (bodies.length ? bodies : [text]);
  const shows = (post, isRight) => textsOf(post).some(isRight);
  const isEqual = (post) => shows(post, (shown) => comparableText(shown) === whole);
  // "Launch day" isn't the beginning of "Launch days", nor an address that of a longer one.
  const isWhole = (post) => shows(post, (shown) => comparableText(shown).split(whole).slice(1).some((rest) => !/^[^\s\p{L}\p{N}]*[\p{L}\p{N}]/u.test(rest)));
  const startsWith = (shown, text) => text.length > SHOWN_CHARACTERS && shown.includes(text.slice(0, SHOWN_CHARACTERS));
  const isStart = (post) => shows(post, (shown) => startsWith(normalizeTweetText(shown), normalizeTweetText(expectedText)) || startsWith(comparableText(shown), whole));

  const fresh = candidates.filter(isNew);
  const isOnePost = (posts) => new Set(posts.map(({ statusId }) => statusId)).size === 1;
  // The last address can stand only in the card or the quoted post. A post without any text has to be the only new one.
  const shortened = withoutLastAddress(expectedText);
  const [, quoted] = /(?:x|twitter)\.com\/\w+\/status\/(\d+)\S*$/i.exec(whole) ?? [];
  const isShort = ({ bodies = [], hasCard, quotes = [] }) => shortened !== null && (hasCard || quotes.includes(quoted))
    && (shortened === "" ? !bodies.length && isOnePost(fresh) : bodies.some((shown) => comparableText(shown) === shortened));

  // X's old design can end an address with "…". Then the part before it has to be the beginning of the one that was sent alone.
  const isBeginning = (shown) => shown.endsWith("…") && shown.startsWith(whole.split("/")[0]) && whole.startsWith(shown.slice(0, -1));
  const isCut = (post) => shortened === "" && isOnePost(fresh) && textsOf(post).every((shown) => isBeginning(comparableText(shown)));

  const similar = fresh.filter((post) => isStart(post) || isShort(post) || isCut(post));
  // A longer text of another post can hold this one, or an address that was sent alone.
  const longer = shortened === "" || fresh.some(isShort) ? undefined : fresh.find(isWhole);
  const found = fresh.find(isEqual) ?? longer ?? (isOnePost(similar) ? similar[0] : null);
  return found && {
    success: true,
    handle,
    platformPostId: found.statusId,
    platformUrl: found.href.startsWith("http") ? found.href : `https://x.com${found.href}`,
  };
}

function isXLoginUrl(url) {
  const lower = String(url).toLowerCase();
  return (
    lower.includes("/login") ||
    lower.includes("/i/flow/login") ||
    lower.includes("/oauth") ||
    lower.includes("/account/access")
  );
}

function isShellTab(tab) {
  const url = String(tab?.url ?? "");
  const title = String(tab?.title ?? "");
  if (/^devtools:/i.test(url)) return true;
  if (/cli-browser\/index\.html/i.test(url)) return true;
  if (/^file:/i.test(url)) return true;
  if (title === "RealTimeX Browser") return true;
  return false;
}

function isContentTab(tab) {
  const url = String(tab?.url ?? "");
  return /^https?:\/\//i.test(url) && !isShellTab(tab);
}

function selectContentTab() {
  const list = requireAb(["tab", "list", "--json"], "list browser tabs");
  let parsed;
  try {
    parsed = JSON.parse(list.stdout);
  } catch {
    throw {
      message: "Failed to parse agent-browser tab list JSON.",
      errorCode: "unknown",
    };
  }

  const tabs = parsed?.data?.tabs ?? [];
  const contentTabs = tabs.filter(isContentTab);
  if (!contentTabs.length) {
    throw {
      message:
        "No HTTP(S) content tab found in RealTimeX Browser. Open https://x.com in the signals-publish session before publishing.",
      errorCode: "unknown",
    };
  }

  const preferred =
    contentTabs.find((tab) => /x\.com|twitter\.com/i.test(String(tab.url))) ??
    contentTabs[0];

  requireAb(["tab", preferred.tabId], `switch to content tab ${preferred.tabId}`);
}

function connectSession(port) {
  const connect = runAb(["connect", String(port)]);
  if (!connect.ok && /failed|refused|error/i.test(connect.combined)) {
    throw {
      message: `Failed to connect agent-browser to CDP port ${port}: ${connect.combined}`,
      errorCode: "unknown",
    };
  }
  selectContentTab();
}

function isXLoggedInPage() {
  const urlResult = runAb(["get", "url"]);
  const url = urlResult.ok ? urlResult.stdout : "";
  if (isXLoginUrl(url)) return false;
  if (abBool(["is", "visible", X_SELECTORS.loginButton])) return false;
  for (const selector of X_LOGGED_IN_MARKERS) {
    const countResult = runAb(["get", "count", selector]);
    if (countResult.ok && Number(countResult.stdout) > 0) return true;
  }
  return false;
}

function assertXLoggedIn() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (isXLoggedInPage()) return;
    sleep(500);
  }
  onNewDesign.stopWithoutAccount();
}

function detectXDisplayHandle() {
  // agent-browser fails on a missing element, and the new design doesn't have this one.
  const link = runAb(["get", "attr", X_SELECTORS.profileLink, "href"]);
  const href = link.ok ? link.stdout : "";
  if (href.startsWith("/") && !href.includes("/status/")) {
    const segment = href.replace(/^\//, "").split("/")[0];
    if (segment && !["home", "explore", "i"].includes(segment.toLowerCase())) {
      return segment.startsWith("@") ? segment : `@${segment}`;
    }
  }
  return onNewDesign.account();
}

/** Asked on a page of a signed-in account: it has a link to the profile, but none of the old marks. */
function isNewDesign() {
  return X_LOGGED_IN_MARKERS.every((mark) => mark === X_SELECTORS.desktopProfileLink || abCount(mark) === 0);
}

function isSameHandle(left, right) {
  const [a, b] = [left, right].map((handle) => String(handle).replace(/^@/, "").toLowerCase());
  return a === b;
}

/** Another account can have been activated since the first look. The old composer can hide the link. */
function assertStillSameAccount(handle) {
  const now = detectXDisplayHandle();
  if (now ? isSameHandle(now, handle) : activeComposeScope.mode !== "new") return;
  if (!now) throw { message: "Signals can no longer tell which X account is signed in. Nothing was sent.", errorCode: "unknown" };
  throw {
    message: `Wrong X account active: expected ${handle}, detected ${now}. Nothing was sent.`,
    errorCode: "wrong_account",
  };
}

/** The click that sends. Throws when the button got none; everything else is seen on the profile. */
function send(selector, context) {
  isWriting = true;
  postMayBeOut = true;
  const { isClicked, message } = sending.click(selector);
  postMayBeOut = isClicked !== false;
  if (isClicked === false) throw { message: `${context}: ${message}`, errorCode: "unknown" };
  return { isClicked, message };
}

/** The last checks, and then the only click that sends the post. */
function submitCompose(payload, handle, context, assertLast = () => {}) {
  // These can wait long for an upload, so the account comes last.
  assertAllComposeSlotsReadyToSubmit(payload);
  waitForSelector(activeComposeScope.tweetButton, `wait for ${context}`);
  assertStillSameAccount(handle);
  assertLast();
  send(preferFirst(activeComposeScope.tweetButton), `click ${context}`);
  if (activeComposeScope.mode === "new") onNewDesign.waitUntilClosed(NEW_POST);
}

function readProfileStatusCandidates(handle) {
  const profileHandle = handle.replace(/^@/, "");
  openUrlResilient(`https://x.com/${profileHandle}`, "open profile timeline");
  sleep(1000);

  const js = `(() => {
    function normalize(text) {
      return String(text || "").replace(/\\s+/g, " ").trim();
    }
    function extractStatusId(href) {
      if (!href) return null;
      const match = href.match(/\\/status\\/(\\d+)/);
      return match ? match[1] : null;
    }
    function owned(href, handle) {
      const clean = handle.replace(/^@/, "").toLowerCase();
      try {
        const path = href.startsWith("http") ? new URL(href).pathname : href;
        const match = path.match(/^\\/([^/]+)\\/status\\/(\\d+)/);
        return match && match[1].toLowerCase() === clean;
      } catch {
        return false;
      }
    }
    const handle = ${JSON.stringify(handle)};
    const articles = document.querySelectorAll("article");
    const ownedCandidates = [];
    for (let i = 0; i < Math.min(articles.length, 12); i++) {
      const article = articles[i];
      const text = normalize(article.innerText);
      const links = article.querySelectorAll("a[href*='/status/']");
      for (const link of links) {
        // A quoted post has its own link. Others begin with the post's address, such as the one to its photo.
        if (link.closest('div[role="link"]')) continue;
        const href = (link.getAttribute("href") || "").replace(/(\\/status\\/\\d+).*$/, "$1");
        const statusId = extractStatusId(href);
        if (!href || !statusId) continue;
        if (owned(href, handle)) {
          // The name stands in a link. A text of nothing but addresses, mentions and hashtags has no lang.
          const texts = Array.from(article.querySelectorAll('[data-testid="tweetText"], div[dir="auto"]')).filter((node) => !node.closest('div[role="link"], a'));
          const bodies = (texts.some((node) => node.hasAttribute("lang")) ? texts.filter((node) => node.hasAttribute("lang")) : texts)
            .flatMap((node) => {
              // X can show emoji as pictures, which innerText leaves out.
              const copy = node.cloneNode(true);
              // X shows an address short; the link's title has all of it.
              copy.querySelectorAll("a[target='_blank'][title^='http']").forEach((link) => link.replaceWith(link.getAttribute("title")));
              copy.querySelectorAll("img, br").forEach((part) => part.replaceWith(part.getAttribute("alt") || "\\n"));
              return [normalize(node.innerText), normalize(copy.textContent)];
            });
          const hasCard = Array.from(article.querySelectorAll("a[href^='http']")).some((other) =>
            !other.closest('div[role="link"], div[dir="auto"]') && !/^https?:\\/\\/([a-z]+\\.)?(x|twitter)\\.com(\\/|$)/i.test(other.getAttribute("href")));
          // A link to a post of X at the end of a text becomes a quoted post.
          const quotes = Array.from(article.querySelectorAll('div[role="link"] a[href*="/status/"]')).map((other) => extractStatusId(other.getAttribute("href")));
          ownedCandidates.push({ statusId, href, text, bodies, hasCard, quotes });
          break;
        }
      }
    }
    return JSON.stringify(ownedCandidates);
  })()`;

  const raw = abText(["eval", js]);
  return parseEvalJsonArray(raw);
}

function captureProfileStatusBaseline(handle) {
  const candidates = readProfileStatusCandidates(handle);
  const statusIds = new Set(candidates.map((c) => c.statusId));
  return {
    statusIds,
    maxStatusId: maxStatusIdNumeric(statusIds),
    capturedAtMs: Date.now(),
  };
}

function allMediaPaths(payload) {
  return Array.isArray(payload.mediaPaths) ? payload.mediaPaths.flat(Infinity) : [];
}

function fillNewDesign(payload) {
  if (normalizeThreadTexts(payload).length > 0) stopNotSupported("write threads");
  const files = allMediaPaths(payload);
  onNewDesign.waitForComposer(NEW_POST, files.length);
  onNewDesign.write(NEW_POST, payload.text);
  onNewDesign.attach(NEW_POST, files);
}

function stopNotSupported(what) {
  throw { message: `Signals can't ${what} on X's new design yet. Nothing was sent.`, errorCode: "unknown" };
}

function uploadMedia(paths, scope) {
  if (!paths?.length) return;
  requireAb(["upload", preferFirst(scope.fileInput), ...paths], "upload media", "upload_failed");
  waitForSelector(scope.attachments, "wait for attachments");
  sleep(1000);
}

function fillCompose(payload, opened) {
  const threadTexts = normalizeThreadTexts(payload);
  logPhase(`fillCompose threadSlots=${threadTexts.length}`);
  activeComposeScope = opened ?? resolveComposeScope();
  const scope = activeComposeScope;
  if (scope.mode === "new") {
    fillNewDesign(payload);
    return;
  }

  const textarea0 = scope.tweetTextarea(0);
  waitForSelector(textarea0, "wait for main tweet textarea");
  typeIntoComposeTextarea(textarea0, payload.text, "main tweet");

  const mediaPaths = Array.isArray(payload.mediaPaths?.[0])
    ? payload.mediaPaths[0]
    : payload.mediaPaths;
  if (mediaPaths?.length) uploadMedia(mediaPaths, scope);

  if (threadTexts.length > 0) {
    waitForFocusableAddButton(scope, "wait for thread add button after main tweet");
  }
  for (let i = 0; i < threadTexts.length; i++) {
    const threadIndex = i + 1;
    activateComposeThreadAdd(
      scope,
      `add thread tweet ${threadIndex + 1}`,
      threadIndex,
      payload.text
    );
    const selector = waitForThreadTextarea(
      scope,
      threadIndex,
      `wait for thread textarea ${threadIndex}`
    );
    typeIntoComposeTextarea(
      selector,
      threadTexts[i],
      `fill thread tweet ${threadIndex + 1}`
    );
    const threadMedia = Array.isArray(payload.mediaPaths?.[i + 1])
      ? payload.mediaPaths[i + 1]
      : undefined;
    if (threadMedia?.length) uploadMedia(threadMedia, scope);
  }

  validateComposeState(scope, { ...payload, threadTexts });
}

function waitForVerifiedPost(expectedText, handle, baseline, timeoutMs) {
  const budgetMs = Number(
    timeoutMs ?? process.env.SIGNALS_PUBLISH_VERIFY_TIMEOUT_MS ?? 20_000
  );
  const pollMs = Math.min(2000, Math.max(50, budgetMs));
  const started = Date.now();
  let loadedAt = Infinity;
  while (Date.now() - started < budgetMs) {
    // The page doesn't show a newer post by itself. One that shows no posts yet is still loading.
    if (Date.now() - loadedAt >= RELOAD_PROFILE_MS) {
      runAb(["open", `https://x.com/${handle.replace(/^@/, "")}`]);
      loadedAt = Date.now();
    }
    try {
      const candidates = readProfileStatusCandidates(handle);
      const match = selectNewOwnedStatus(candidates, handle, expectedText, baseline);
      if (match) return match;
      if (!candidates.length) loadedAt = Infinity;
      else if (loadedAt === Infinity) loadedAt = Date.now();
    } catch (error) {
      logPhase(`read profile: ${error?.message ?? error}`);
    }
    sleep(pollMs);
  }
  return {
    success: false,
    postSubmitted: true,
    error: "Tweet was clicked, but no newly published post was confirmed on your X profile within the verification window. Inspect the profile timeline before calling complete_publish; do not click Tweet again.",
    errorCode: "verify_uncertain",
  };
}

const NOT_SHOWN = { message: "X's page doesn't show the approved post with a button to repost it.", errorCode: "timeout" };

/** The approved post's ID and its repost button. Its page can show other posts above and below it, also one that quotes it. */
function waitForRepostButton(sourceUrl) {
  const readId = (address) => /\/status(?:es)?\/(\d+)/i.exec(address)?.[1];
  const deadline = Date.now() + COMPOSE_WAIT_TIMEOUT_MS;
  let [sourceId, button, count] = [undefined, "", 0];
  while (!count && Date.now() < deadline) {
    // A short address leads to the one with the ID, and that can take a while.
    sourceId = readId(sourceUrl) ?? readId(abUrl());
    // The address of an edited post can lead to its history.
    const link = `:is(a[href$="/status/${sourceId}"], a[href$="/status/${sourceId}/history"])`;
    button = `article[data-testid="tweet"]:has(${link} time):not(:has(div[role="link"] ${link})) [data-testid="retweet"]`;
    count = sourceId ? abCount(button) : 0;
    if (!count) sleep(300);
  }
  if (count === 1) return { button, sourceId };
  throw count ? { message: "X's page shows more than one repost button for the approved post.", errorCode: "unknown" } : NOT_SHOWN;
}

/** Calls a function in the page. */
function askPage(pageFunction, input) {
  return parseEvalJsonValue(requireAb(["eval", `(${pageFunction})(${JSON.stringify(input)})`], "read X's page").stdout);
}

/** In the page: the text of the post that this button belongs to, and its author's names: the one in its address, and the first one shown with "@". */
function readApproved({ button, sourceId }) {
  const article = document.querySelector(button)?.closest("article");
  // A text can have a link with the same ID.
  const link = article?.querySelector(`a[href*="/status/${sourceId}"]:has(time)`);
  if (!link) return null;
  const text = Array.from(article.querySelectorAll('[data-testid="tweetText"]')).find((node) => !node.closest('div[role="link"]'));
  const name = Array.from(article.querySelectorAll("*")).find((node) => !node.children.length && /^@\w+$/.test(node.textContent.trim()));
  const names = [/([^/]+)\/status\//.exec(link.getAttribute("href"))?.[1], name?.textContent.trim().slice(1)].filter(Boolean);
  return { names, text: text ? text.textContent : "" };
}

/** In the page: what the window shows of a post. The text box, suggestions of names and the own name above the box don't count. */
function readQuoteWindow() {
  const shown = document.querySelector('[role="dialog"]').cloneNode(true);
  const isBox = '[data-testid^="tweetTextarea_"]';
  const parts = Array.from(shown.querySelectorAll("*"));
  const below = parts.slice(parts.findIndex((node) => node.matches(isBox)) + 1);
  shown.querySelectorAll(`${isBox}, [role="listbox"]`).forEach((part) => part.remove());
  const name = below.find((node) => shown.contains(node) && !node.children.length && /^@\w+$/.test(node.textContent.trim()));
  // A link in the text isn't the post's own address.
  const links = Array.from(shown.querySelectorAll('a[href*="/status/"]')).filter((link) => !link.closest('[data-testid="tweetText"]'));
  const text = shown.querySelector('[data-testid="tweetText"]');
  return {
    author: name ? name.textContent.trim().slice(1) : "",
    ids: links.map((link) => /\/status\/(\d+)|$/.exec(link.getAttribute("href"))[1]),
    text: text ? text.textContent : "",
  };
}

/** The window has to name the author of the approved post and, if the post has words, to show its address or at least how they begin. */
function assertQuotesApproved(approved, sourceId) {
  const shown = askPage(readQuoteWindow);
  // X can show an address in another way there, without "https://" too, or leave it out. Any other word with a dot is compared.
  const address = /https?:\/\/(?:www\.)?([\w.-]*)[!-~]*…?/g;
  const texts = [approved.text, shown.text].map((text) => text.toLowerCase());
  const sites = texts.flatMap((text) => Array.from(text.matchAll(address), ([, site]) => site.replace(/\.+$/, "")));
  const isSite = (word) => sites.some((site) => word.startsWith(site) && /^(?:[/?#:]|$)/.test(word.slice(site.length)));
  const [ownText, shownText] = texts.map((text) => text.replace(address, "|").replace(/[\w-]+(?:\.[\w-]+)+(?:(?:[/?#]|:\d)[!-~]*…?)?/g, (word) => (isSite(word.replace(/^www\./, "")) ? "|" : word)));
  // Letters count with their accents and vowel marks, and of the signs only some between digits, such as "." and "-".
  const [own, there] = [ownText, shownText].map((text) => text.normalize("NFC").replace(/[\uFE0E\uFE0F\u20E3]|(?!(?<=\p{N})[.,:/\u066B\u066C\u2010-\u2015\u2212-]\p{N})[^\p{L}\p{M}\p{N}]/gu, ""));
  const isCut = there !== "" && /…\s*$/.test(shownText) && own.startsWith(there);
  const beginning = /^.{40}/u.exec(own)?.[0];
  const isLong = Boolean(beginning) && there.startsWith(beginning);
  const isSame = there === own || isCut || isLong;
  if (approved.names.some((name) => name.toLowerCase() === shown.author.toLowerCase()) && (shown.ids.length ? shown.ids.includes(sourceId) : isSame)) return;
  throw { message: "X's window doesn't show the approved post as the one that is quoted.", errorCode: "compose_invalid" };
}

function runRepostOrQuote({ payload, kind, handle, dryRun }) {
  if (isNewDesign()) stopNotSupported(kind === "quote" ? "quote a post" : "repost");
  const sourceUrl = resolvePayloadSourceUrl(payload);
  isWriting = true;
  // The profile comes first, because the window with the text has to stay open.
  const baseline = kind === "quote" && !dryRun ? captureProfileStatusBaseline(handle) : null;
  // What can follow the ID, such as /photo/1, shows more than the post.
  requireAb(["open", sourceUrl.replace(/(\/status(?:es)?\/\d+).*$/i, "$1")], "open source post");
  sleep(2000);
  const { button, sourceId } = waitForRepostButton(sourceUrl);
  const approved = askPage(readApproved, { button, sourceId });
  if (!approved) throw NOT_SHOWN;
  const opened = sending.click(button);
  // When the page doesn't say the count, the browser's answer has to be enough.
  if (!opened.isClicked || opened.count === 0) throw { message: `open repost menu: ${opened.isClicked ? "the approved post's button got no click." : opened.message}`, errorCode: "unknown" };

  if (kind === "repost") {
    waitForSelector('[data-testid="retweetConfirm"]', "wait for repost confirm");
    if (dryRun) {
      emit({
        success: true,
        dryRun: true,
        handle,
        kind,
        message: "Repost menu opened; confirm not clicked (dry-run).",
      });
      return;
    }
    const { isClicked, message } = send('[data-testid="retweetConfirm"]', "confirm repost");
    if (!isClicked) throw { message: `confirm repost: ${message}` };
    emit({
      success: true,
      handle,
      kind,
      platformPostId: sourceId,
      platformUrl: sourceUrl,
    });
    return;
  }

  waitForSelector('[data-testid="quoteTweet"]', "wait for quote option");
  requireAb(["click", '[data-testid="quoteTweet"]'], "open quote compose");
  sleep(1000);
  // Only this window quotes the post. One that the script opens by its address is for a new post.
  waitForSelector(X_SELECTORS.composeTweetTextarea(0), "wait for the window of the quote");
  const { composeTweetButton: tweetButton, composeFileInput: fileInput, attachments } = X_SELECTORS;
  fillCompose({ ...payload, threadTexts: [] }, { ...buildComposeScope("modal"), tweetButton, fileInput, attachments });

  if (dryRun) {
    assertQuotesApproved(approved, sourceId);
    emit({
      success: true,
      dryRun: true,
      handle,
      kind,
      message: "Quote compose filled; Tweet was not clicked (dry-run).",
    });
    return;
  }

  submitCompose(payload, handle, "quote tweet button", () => assertQuotesApproved(approved, sourceId));

  const result = waitForVerifiedPost(payload.text, handle, baseline);
  emit(result.success ? { ...result, handle, kind: "quote" } : result);
}

async function main() {
  const { port, payload, dryRun } = parseArgs(process.argv);
  ensureAgentBrowser();

  try {
    validatePayload(payload);
    logPhase(`start dryRun=${dryRun}`);
    if (!dryRun) {
      await verifyPublishJob({
        payload,
        platform: "x",
        baseUrl: process.env.SIGNALS_BASE_URL,
      });
    }
    connectSession(port);

    openXHomeResilient();
    sleep(1000);
    assertXLoggedIn();

    const detectedHandle = detectXDisplayHandle();
    if (!detectedHandle) onNewDesign.stopWithoutAccount();
    const expectedHandle = payload.expectedHandle;
    if (expectedHandle && !isSameHandle(expectedHandle, detectedHandle)) {
      emit({
        success: false,
        error: `Wrong X account active: expected ${expectedHandle}, detected ${detectedHandle}`,
        errorCode: "wrong_account",
        expectedHandle,
        detectedHandle,
      });
      return;
    }
    const handle = expectedHandle ?? detectedHandle;

    const kind = normalizeKind(payload);
    if (kind !== "original") {
      runRepostOrQuote({ payload, kind, handle, dryRun });
      return;
    }

    const baseline = dryRun ? null : captureProfileStatusBaseline(handle);
    isWriting = true;
    fillCompose(payload);

    const normalizedPayload = {
      ...payload,
      threadTexts: normalizeThreadTexts(payload),
    };

    if (dryRun) {
      const composeCheck = validateComposeState(
        activeComposeScope,
        normalizedPayload
      );
      assertAllComposeSlotsReadyToSubmit(normalizedPayload);
      emit({
        success: true,
        dryRun: true,
        handle,
        composeSlots: composeCheck.slotCount,
        threadSlots: normalizedPayload.threadTexts.length,
        message:
          "Compose and thread fields populated and validated; Tweet was not clicked (dry-run).",
      });
      return;
    }

    submitCompose(normalizedPayload, handle, "tweet button");

    const result = waitForVerifiedPost(payload.text, handle, baseline);
    emit(result.success ? { ...result, handle } : result);
  } catch (err) {
    const message = err?.message ?? String(err);
    if (postMayBeOut) {
      emit({
        success: false,
        postSubmitted: true,
        error: `${message}. Inspect the profile timeline before calling complete_publish; do not click Tweet again.`,
        errorCode: "verify_uncertain",
      });
      return;
    }
    const errorCode =
      err?.errorCode ??
      (message.toLowerCase().includes("captcha") ? "captcha" : "unknown");
    const isSaid = !isWriting || message.endsWith("Nothing was sent.");
    emit({ success: false, error: isSaid ? message : `${message.replace(/[.\s]*$/, ".")} Nothing was sent.`, errorCode });
  }
}

process.on("uncaughtException", (err) => {
  if (resultEmitted) return;
  emitFatal(err?.message ?? String(err), "unknown");
});

process.on("unhandledRejection", (reason) => {
  if (resultEmitted) return;
  emitFatal(String(reason ?? "unhandled rejection"), "unknown");
});

main();
