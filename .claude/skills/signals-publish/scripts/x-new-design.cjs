"use strict";

/**
 * X's new web design (first seen on 31 December 2026). Its pages have no data-testid for the account, the
 * composer or a post, so elements are found by label and role, and the composer only inside its window.
 * One reading finds and checks the elements and marks them with an attribute; the browser then clicks
 * the mark. Whenever not exactly one element fits, nothing is typed or clicked.
 *
 * The page functions run in the browser, so each one stands on its own.
 */
const { parseEvalJsonValue } = require("./parse-eval-json-array.cjs");

const BOX = '[data-signals-x="box"]';
const BUTTON = '[data-signals-x="button"]';
const FILES = '[data-signals-x="files"]';
const NOT_SENT = "Nothing was sent.";
const WAIT_MS = 15_000;
/** A long video takes its time. */
const UPLOAD_WAIT_MS = 120_000;
/** A file's tile can be there a moment before its upload begins, so one complete reading isn't enough. */
const COMPLETE_READINGS = 4;

/** The handles in the links to the own profile. Null stands for a link that isn't one to a profile. */
function readAccounts() {
  const handles = Array.from(document.querySelectorAll('a[aria-label="Profile"]')).map((link) => {
    const [, name] = /^(?:https:\/\/(?:www\.)?x\.com)?\/(\w{1,15})\/?$/.exec(link.getAttribute("href") || "") || [];
    return name && !["home", "explore", "i"].includes(name.toLowerCase()) ? name : null;
  });
  return Array.from(new Set(handles));
}

/**
 * `label`: the label of the text box. `button`: the exact name of the button that sends.
 * Each file is a tile with one preview, whose address begins with "blob:". X leaves the button on while it uploads a
 * picture, and only a <progress> in the window says so. "Retry" is always there, but normally out of reach.
 */
function readComposer({ label, button }) {
  const all = (root, css) => Array.from(root.querySelectorAll(css));
  const clean = (text) => String(text || "").replace(/’/g, "'").replace(/\s+/g, " ").trim();
  all(document, "[data-signals-x]").forEach((el) => el.removeAttribute("data-signals-x"));
  const boxes = all(document, '[role="dialog"] textarea').filter((box) => clean(box.getAttribute("aria-label")) === label);
  if (boxes.length !== 1) return { boxes: boxes.length };
  const dialog = boxes[0].closest('[role="dialog"]');
  const buttons = all(dialog, 'button, [role="button"]').filter((el) => clean(el.getAttribute("aria-label") || el.textContent) === button);
  const inputs = all(dialog, 'input[type="file"]');
  const tiles = all(dialog, "[data-media-tile]");
  const bars = all(dialog, "progress");
  const isOfFile = (bar) => Boolean(bar.closest("[data-media-tile]")) || /: (.*\bmedia|uploading)$/i.test(clean(bar.getAttribute("aria-label")));
  const previews = (root) => all(root, "img, video").filter((el) => (el.getAttribute("src") || "").startsWith("blob:")).length;
  if (buttons.length === 1) {
    boxes[0].setAttribute("data-signals-x", "box");
    buttons[0].setAttribute("data-signals-x", "button");
    if (inputs.length === 1) inputs[0].setAttribute("data-signals-x", "files");
  }
  return {
    boxes: 1, buttons: buttons.length, inputs: inputs.length, dialogs: all(document, '[role="dialog"]').length, text: boxes[0].value,
    media: Math.max(tiles.length, previews(dialog)), hasPreviews: tiles.every((tile) => previews(tile) === 1) && previews(dialog) === tiles.length,
    isUploading: bars.some(isOfFile), hasOtherBar: !bars.every(isOfFile),
    hasFailed: all(dialog, "button").some((el) => /^Retry /.test(clean(el.getAttribute("aria-label"))) && !el.closest('[inert], [aria-hidden="true"]')),
    isOn: buttons.length === 1 && !buttons[0].disabled && buttons[0].getAttribute("aria-disabled") !== "true",
  };
}

/** What a page without a signed-in account is: X's sign-in, a page that didn't load, or an unknown one. */
function readUnknownPage() {
  const signIn = '[data-testid="loginButton"], a[href^="/login"], a[href*="/i/flow/login"], a[href*="/i/flow/signup"]';
  return {
    isSignIn: Boolean(document.querySelector(signIn)) || /^\/(login|oauth|account\/access|i\/flow|i\/jf\/onboarding)(\/|$)/.test(document.location.pathname),
    isEmpty: document.location.protocol === "chrome-error:" ||
      Array.from(document.body?.children ?? []).every((part) => /^(script|noscript|style)$/i.test(part.tagName) || !part.textContent.trim()),
    lang: document.documentElement.getAttribute("lang") || "",
    hasBox: Boolean(document.querySelector('[role="dialog"] textarea, [role="dialog"] [contenteditable="true"]')),
  };
}

function selectBox(css) {
  const box = document.querySelector(css);
  if (!box) return false;
  box.focus();
  box.select();
  return document.activeElement === box;
}

function stop(message, errorCode = "unknown") {
  throw { message: `${message} ${NOT_SENT}`, errorCode };
}

function stopUnrecognised({ isEmpty, lang }) {
  if (isEmpty) stop("X's page didn't load.", "timeout");
  if (lang && !/^en\b/i.test(lang)) {
    stop(`Signals doesn't recognise X's page, which is in another language (${lang}). It works with X's new design only in English.`);
  }
  stop("Signals doesn't recognise X's page. X has probably changed it.");
}

const sameText = (typed, wanted) => typed === String(wanted).replace(/\r\n?/g, "\n");

/** @param browser `requireAb` and `sleep` of the script that uses it */
function newDesign({ requireAb, sleep }) {
  const read = (pageFunction, input) =>
    parseEvalJsonValue(requireAb(["eval", `JSON.stringify((${pageFunction})(${JSON.stringify(input ?? null)}))`], "read X's page").stdout);

  function until(readOnce, isDone, limit = WAIT_MS) {
    const deadline = Date.now() + limit;
    for (;;) {
      const reading = readOnce();
      if (isDone(reading) || Date.now() >= deadline) return reading;
      sleep(300);
    }
  }

  /** X puts its question whether to discard the post over the window, for example. */
  function assertOneWindow({ dialogs }) {
    if (dialogs > 1) stop("X's page has another window open besides the one for the post.");
  }

  /** For waiting only: while a page loads, a reading can fail, and `instead` stands for it. */
  function look(pageFunction, input, instead) {
    try {
      return read(pageFunction, input) ?? instead;
    } catch {
      return instead;
    }
  }

  return {
    /** "@name" when every link to the own profile names the same account, otherwise null. */
    account() {
      const names = read(readAccounts);
      return names?.length === 1 && names[0] ? `@${names[0]}` : null;
    },

    /** Asked again and again while a page loads, also one of the old design, so a failed reading is a no. */
    hasComposer(want) {
      return look(readComposer, want, { boxes: 0 }).boxes > 0;
    },

    stopWithoutWindow() {
      const page = read(readUnknownPage) ?? {};
      const isEnglish = !page.lang || /^en\b/i.test(page.lang);
      if (!page.isEmpty && !page.hasBox && isEnglish && this.account()) stop("The window for the post didn't appear in time, or X has changed its page.", "timeout");
      stopUnrecognised(page);
    },

    stopWithoutAccount() {
      const page = read(readUnknownPage) ?? {};
      if (page.isSignIn) stop("X is not logged in on RealTimeX Browser.", "session_expired");
      stopUnrecognised(page);
    },

    /** Nothing is typed before the window has exactly one of everything. */
    waitForComposer(want, files = 0) {
      const isFull = (page) => page.boxes === 1 && page.buttons === 1 && (!files || page.inputs === 1);
      const page = until(() => read(readComposer, want), (now) => isFull(now) || now.boxes > 1 || now.buttons > 1 || (files > 0 && now.inputs > 1));
      if (page.boxes === 0) this.stopWithoutWindow();
      if (page.boxes > 1) stop(`X's page has ${page.boxes} text boxes for this in a window, not one.`);
      assertOneWindow(page);
      if (page.buttons !== 1) stop(`X's window has ${page.buttons} buttons "${want.button}", not one.`);
      if (!isFull(page)) stop(`X's window has ${page.inputs} fields for files, not one.`);
      if (page.media > 0) stop("X's window already holds a picture or video from before.");
    },

    write(want, text) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        requireAb(["click", BOX], "focus X's text box");
        if (read(selectBox, BOX) !== true) continue;
        requireAb(["keyboard", "inserttext", text], "CDP inserttext");
        sleep(800);
        if (sameText(read(readComposer, want).text, text)) return;
      }
      stop("X's text box doesn't hold exactly the text.");
    },

    attach(want, paths) {
      if (!paths.length) return;
      requireAb(["upload", FILES, ...paths], "upload media", "upload_failed");
      const page = until(() => read(readComposer, want), (now) => now.media >= paths.length);
      if (page.media !== paths.length) stop(`X's window shows ${page.media ?? 0} of ${paths.length} pictures or videos.`, "upload_failed");
    },

    /** The last look before the click: the text, the pictures and the button, all in one reading. */
    assertReady(want, text, files = 0) {
      let complete = 0;
      const isSettled = (now) => {
        complete = now.isOn && !now.isUploading && now.hasPreviews ? complete + 1 : 0;
        return now.boxes !== 1 || now.dialogs > 1 || now.hasFailed || complete >= (files ? COMPLETE_READINGS : 1);
      };
      const page = until(() => read(readComposer, want), isSettled, files ? UPLOAD_WAIT_MS : WAIT_MS);
      if (page.boxes !== 1 || page.buttons !== 1) stop("X's window no longer has exactly one text box and one button.");
      assertOneWindow(page);
      if (!sameText(page.text, text)) stop("X's text box no longer holds exactly the text.");
      if (page.media !== files) stop(`X's window shows ${page.media} pictures or videos, not ${files}.`, "upload_failed");
      if (page.hasFailed) stop("X couldn't upload a file.", "upload_failed");
      if (page.isUploading || !page.hasPreviews) stop("X hasn't finished uploading a file.", "upload_failed");
      if (files && page.hasOtherBar) stop("X's window shows a progress bar that Signals doesn't know, so it can't tell whether the upload is over.", "upload_failed");
      if (!page.isOn) stop(`X keeps the button "${want.button}" off. The text may be too long for this account.`);
      if (files && complete < COMPLETE_READINGS) stop("X's window didn't stay ready long enough.", "upload_failed");
    },

    /** Gives the window time to close before the script opens another page. */
    waitUntilClosed: (want) => void until(() => look(readComposer, want, { boxes: 1 }), (now) => now.boxes === 0),
  };
}

module.exports = { BUTTON, newDesign };
