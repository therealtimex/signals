#!/usr/bin/env node
/**
 * The address of one LinkedIn post on the page that is open in a browser session, from the post's
 * own "Copy link to post". Prints one JSON line and changes nothing on LinkedIn.
 *
 * Usage:
 *   node linkedin-post-address.cjs --session <name> --port <cdpPort> --input <file.json | ->
 *
 * The input is {"author": "<name>", "text": "<first words>"}. It comes only from a file or, with "-",
 * from standard input.
 */
"use strict";

const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

const AB_BIN = process.env.AGENT_BROWSER_BIN || "agent-browser";
const AB_PREFIX = (process.env.AGENT_BROWSER_BIN_ARGS || "").split(" ").filter(Boolean);
const USAGE =
  'Usage: node linkedin-post-address.cjs --session <name> --port <cdpPort> --input <file>. The file holds {"author": "<name>", "text": "<first words of the post>"}; "-" reads it from standard input.';

/** What the page must offer. The Snowball Seed Scout looks for the same button and entry (resolve.py). */
const LINKEDIN = {
  menuButton: 'button[aria-label*="control menu"]',
  copyEntry: "Copy link to post",
  postRoot: '[role="listitem"], .feed-shared-update-v2, [data-urn*="activity"], [data-urn*="ugcPost"]',
  signedOutPaths: ["/login", "/signup", "/checkpoint", "/authwall", "/uas/"],
};

function finish(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.success ? 0 : 1);
}

function fail(errorCode, error, more = {}) {
  finish({ success: false, errorCode, error, ...more });
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 2) {
    const name = /^--(session|port|input)$/.exec(argv[i])?.[1];
    if (!name || !argv[i + 1]?.trim()) fail("usage", USAGE);
    args[name] = argv[i + 1].trim();
  }
  if (!args.session || !/^\d+$/.test(args.port ?? "") || !args.input) fail("usage", USAGE);
  return args;
}

function readInput(source) {
  let input;
  try {
    input = JSON.parse(readFileSync(source === "-" ? 0 : source, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    fail("usage", `The input can't be read${error.code ? ` (${error.code})` : ": it isn't valid JSON"}. ${USAGE}`);
  }
  const { author, text } = input ?? {};
  if (typeof author !== "string" || typeof text !== "string") fail("usage", `The input has no "author" and "text". ${USAGE}`);
  // LinkedIn's longest posts have 3,000 characters. Windows takes no command over 32,767, the page's part included.
  if (author.length + text.length > 10_000) fail("usage", "The author and the text together are longer than 10,000 characters. The first words of the post are enough.");
  return { author, text };
}

function agentBrowser(session, args) {
  const result = spawnSync(AB_BIN, [...AB_PREFIX, "--session", session, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  });
  if (result.error?.code === "ENOENT") fail("browser", "The agent-browser CLI is not on PATH.");
  if (result.status !== 0) {
    const why = result.error?.code === "ETIMEDOUT" ? "no answer within 60 seconds" : (result.error?.code ?? `exit code ${result.status}`);
    const said = [result.stdout, result.stderr].join("\n").trim() || why;
    fail("browser", `agent-browser ${args[0]} failed: ${said}`);
  }
  return result.stdout.trim();
}

/**
 * Runs in the page, as one piece: whatever happens to this script, the page itself takes the hook
 * away and closes the menu. Uses nothing from outside.
 */
async function copyPostAddress({ author, text, linkedin }) {
  const QUIET_MS = 1500;
  const MENU_MS = 5000;
  const COPY_MS = 10_000;
  /**
   * On the document while a run is at work. It stays when the run pressed "Copy link to post" and got
   * no clear answer: the address may still be on its way.
   */
  const UNANSWERED = Symbol.for("signals.unanswered-copy");

  const no = (errorCode, error) => ({ success: false, errorCode, error });
  const words = (value) => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  /** To compare texts: spaces, line breaks, invisible characters, capitals and the form of quotation marks don't count. */
  const plain = (value) => words(value).replace(/[ \p{Cf}]/gu, "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').toLowerCase();
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (check, ms) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() >= deadline) return false;
      await pause(100);
    }
    return true;
  };

  /** The text of a part of a post without its buttons, such as Follow. */
  const textBesideButtons = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    return node.nodeName === "BUTTON" ? "" : Array.from(node.childNodes, textBesideButtons).join("");
  };

  /**
   * The line with the post's age ("3h •") or "Promoted", which ends its header, or null. Between the
   * author's name and that line no second name may stand: then the line belongs to a post inside this one.
   */
  function findAge({ root, author: name }) {
    const links = all('a[href*="/in/"], a[href*="/company/"], a[href*="/school/"], a[href*="/showcase/"]', root);
    const isAfter = (el, other) => (other.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const own = links.find((link) => words(link.textContent).includes(name));
    if (!own) return null;
    const isAge = (el) => /^((just)?now|\d+(s|m|h|d|w|mo|yr)|promoted(by.*)?)(•.*)?$/.test(plain(el.textContent));
    const age = all("*", root).find((el) => isAge(el) && isAfter(el, own) && !own.contains(el) && !Array.from(el.children).some(isAge));
    if (!age) return null;
    const target = (link) => link.getAttribute("href").split(/[?#]/)[0].replace(/\/$/, "");
    const second = links.find((link) => isAfter(link, own) && isAfter(age, link) &&
      (target(link) !== target(own) || words(link.textContent).includes(name)));
    return second ? null : age;
  }

  /** The start of the post's own text if it begins with the wanted words, or null. */
  function matchedText(root, age) {
    const wanted = plain(text);
    for (const el of all("*", root)) {
      if (age.compareDocumentPosition(el) !== Node.DOCUMENT_POSITION_FOLLOWING || !plain(el.textContent).startsWith(wanted)) continue;
      // Everything below the header has to begin with the words. So a later paragraph doesn't count, and
      // neither does a comment or a post inside this one: they begin with a name.
      let block = el;
      while (!block.parentElement.contains(age)) block = block.parentElement;
      const whole = plain(textBesideButtons(block));
      let isFirst = whole.startsWith(wanted);
      for (let part = block.previousElementSibling; part && !part.contains(age); part = part.previousElementSibling) {
        if (plain(textBesideButtons(part))) isFirst = false;
      }
      // A few letters could begin many posts: then they have to be the whole text.
      if (isFirst && (wanted.length >= 15 || whole === wanted)) return words(block.innerText).slice(0, 120);
    }
    return null;
  }

  /** The one post that is meant, or why there is none. */
  function findPost() {
    const posts = all(linkedin.menuButton).filter(visible).map((button) => ({
      button,
      author: words(/\bfor post by (.+)$/i.exec(words(button.getAttribute("aria-label")))?.[1]),
      root: button.closest(linkedin.postRoot),
    })).filter((post) => post.author);
    if (posts.length === 0) {
      if (all('a[href*="/login"], a[href*="/signup"]').some(visible)) return no("signed_out", "This LinkedIn page is shown without a sign-in. Ask the person to sign in to LinkedIn in this browser session.");
      return no("page_unknown", "No post with a menu that names its author is on this page. The posts may not have loaded yet, or LinkedIn has changed its page.");
    }
    const byAuthor = posts.filter((post) => post.author === words(author));
    if (byAuthor.length === 0) {
      const names = Array.from(new Set(posts.map((post) => post.author)));
      const shown = names.slice(0, 10).map((name) => (name.length > 150 ? `${name.slice(0, 150)}… (cut)` : name));
      const more = names.length > 10 ? `; and ${names.length - 10} more, not shown` : "";
      return no("not_found", `No post by this author is loaded on this page. Give the name exactly as LinkedIn has it. The authors here: ${shown.join("; ")}${more}.`);
    }
    const found = [];
    let others = 0; // posts that hold the words, but not as the beginning of their text
    for (const post of byAuthor) {
      if (!post.root || all(linkedin.menuButton, post.root).length !== 1) {
        return no("page_unknown", `A post by this author can't be told from the posts around it. LinkedIn may have changed its page.`);
      }
      if (!plain(post.root.textContent).includes(plain(text))) continue;
      const age = findAge(post);
      // It may be the post that is meant, or a second one that fits.
      if (!age) return no("page_unknown", "A post by this author holds these words, but its header can't be read, so it isn't clear whether they are its own. If this is the post you mean, stop and tell the person that its address can't be read.");
      const start = matchedText(post.root, age);
      if (start !== null) found.push({ ...post, start });
      else others += 1;
    }
    if (found.length === 0) return no("not_found", `No post by this author on this page begins with these words. Give the first words of the post's own text, at least 15 letters or the whole text; the text of a comment or of a post inside another post doesn't count.`);
    if (found.length + others > 1) {
      return no("ambiguous", `${found.length + others} posts by this author on this page hold these words. Give more of the text. If that doesn't help, stop and tell the person which two posts look alike.`);
    }
    return { post: found[0] };
  }

  /** The smallest visible elements that say exactly "Copy link to post". */
  function copyEntries() {
    const entries = all('[role="menuitem"], button, a, div, span, p')
      .filter((el) => words(el.textContent) === linkedin.copyEntry && visible(el));
    return entries.filter((el) => !entries.some((other) => other !== el && el.contains(other)));
  }

  /** Why this entry may belong to another post's menu, or null. The page's own link of button and menu decides, if there is one. */
  function whyNotOurs(entry, button) {
    const others = all(linkedin.menuButton).filter((el) => el !== button && visible(el));
    const menuOf = (el) => document.getElementById(el.getAttribute("aria-controls") || "");
    if (others.some((el) => el.getAttribute("aria-expanded") === "true" || menuOf(el)?.contains(entry))) return "The menu of another post is open.";
    const menu = menuOf(button);
    if (menu) return menu.contains(entry) ? null : "The entry isn't in this post's menu.";
    // A menu opens with its upper or lower edge at its button. The entry itself can stand far down in it.
    const box = menuBox(entry);
    if (!box) return "Its place can't be read.";
    const distance = (el) => {
      const to = el.getBoundingClientRect();
      return Math.min(Math.abs(box.top - to.bottom), Math.abs(box.bottom - to.top), Math.abs(box.top - to.top));
    };
    // Another post's menu can end at our button by chance. So ours has to be nearer by more than half a
    // button, unless it says itself that its menu is open.
    const limit = distance(button) + (button.getAttribute("aria-expanded") === "true" ? 0 : 20);
    return others.some((el) => distance(el) < limit) ? "It stands as near to the menu button of another post." : null;
  }

  /** The place of the menu that this entry stands in, or null if it can't be told. */
  function menuBox(entry) {
    let menu = entry;
    let box = entry.getBoundingClientRect();
    for (let el = entry.parentElement; el && el !== document.body && all(linkedin.menuButton, el).length === 0; el = el.parentElement) {
      const outer = el.getBoundingClientRect();
      const holds = outer.top <= box.top + 1 && outer.bottom >= box.bottom - 1 && outer.left <= box.left + 1 && outer.right >= box.right - 1;
      const isLayer = outer.bottom - outer.top >= window.innerHeight; // it lies over the whole window
      if (!holds || isLayer) break;
      [menu, box] = [el, outer];
    }
    return words(menu.textContent) === linkedin.copyEntry ? null : box;
  }

  if (!plain(text) || !words(author)) return no("usage", "The author or the text is empty.");
  const host = location.hostname.toLowerCase();
  if (location.protocol !== "https:" || !(host === "linkedin.com" || host.endsWith(".linkedin.com"))) {
    return no("not_linkedin", `The session's current tab shows ${location.origin}, not LinkedIn.`);
  }
  if (location.pathname === "/" || linkedin.signedOutPaths.some((path) => location.pathname.startsWith(path))) {
    return no("signed_out", "LinkedIn isn't signed in here. Ask the person to sign in to LinkedIn in this browser session.");
  }
  const language = document.documentElement.lang;
  if (language && !/^en\b/i.test(language)) {
    return no("language", `LinkedIn is shown in another language (${language}). The menu can only be found in English.`);
  }
  const clipboard = navigator.clipboard;
  if (!clipboard?.writeText) return no("page_unknown", "This page can't copy.");
  if (document[UNANSWERED]) {
    return no("reload_needed", "Another run is at work on this page, or an earlier press of \"Copy link to post\" has had no clear answer, and its address could still come and be taken for this post's. If no other run is at work, reload the page and find the post again; a feed can show other posts after that.");
  }

  const before = Object.getOwnPropertyDescriptor(clipboard, "writeText");
  const original = clipboard.writeText;
  const copied = [];
  let listening = true;
  const hook = async (value) => {
    if (!listening) return original.call(clipboard, value);
    copied.push(String(value));
  };
  let pressing = false;
  let otherClick = false;
  const press = (el) => {
    pressing = true;
    el.click();
    pressing = false;
  };
  const onClick = () => {
    if (!pressing) otherClick = true;
  };
  const known = new Set(copyEntries());
  const newEntries = () => copyEntries().filter((el) => !known.has(el));
  const isExpanded = (el) => el.getAttribute("aria-expanded") === "true";
  const disturbed = () => otherClick || copied.length > 0;
  const DISTURBED = "Somebody else clicked or copied something on this page just now. Try again when nobody uses the page.";
  const RELOAD = "Before you try again, reload the page and find the post again; a feed can show other posts after that.";
  let button = null;
  let entry = null;
  let isAnswerOpen = false;
  let result;
  Object.defineProperty(clipboard, "writeText", { value: hook, configurable: true, writable: true });
  Object.defineProperty(document, UNANSWERED, { value: true, configurable: true });
  window.addEventListener("click", onClick, true);
  try {
    result = await (async () => {
      // What is clicked or copied now is somebody else's.
      await pause(QUIET_MS);
      if (disturbed()) return no("other_use", DISTURBED);
      const { post, ...problem } = findPost();
      if (!post) return problem;
      if (newEntries().length > 0 || all(linkedin.menuButton).some((el) => visible(el) && isExpanded(el))) {
        return no("menu", "The menu of a post is open already. Close it, then try again.");
      }
      button = post.button;
      press(button);
      const isOpen = () => newEntries().length > 0 && button.getAttribute("aria-expanded") !== "false";
      const isOtherOpen = () => all(linkedin.menuButton).some((el) => el !== button && visible(el) && isExpanded(el));
      await until(() => isOpen() || isOtherOpen() || disturbed(), MENU_MS);
      if (disturbed()) return no("other_use", DISTURBED);
      if (isOtherOpen()) return no("menu", "The menu of another post opened. Close it, then try again.");
      const entries = isOpen() ? newEntries() : [];
      if (entries.length !== 1) {
        const hidden = document.visibilityState === "hidden" ? " The page is in the background; show its tab, then try again." : "";
        return no("menu", `The menu of this post shows ${entries.length || "no"} "${linkedin.copyEntry}".${hidden}`);
      }
      if (!button.isConnected || findPost().post?.root !== post.root) return no("page_unknown", "The page changed while the menu opened. Try again.");
      const doubt = whyNotOurs(entries[0], button);
      if (doubt) return no("menu", `It isn't clear that the open menu belongs to this post. ${doubt}`);
      entry = entries[0];
      isAnswerOpen = true;
      press(entry);
      const hasCopied = await until(() => copied.length > 0, COPY_MS);
      if (!hasCopied) return no("no_copy", `LinkedIn copied nothing within ${COPY_MS / 1000} seconds. ${RELOAD}`);
      await pause(QUIET_MS);
      if (otherClick || new Set(copied).size > 1) {
        return no("other_use", `Somebody else clicked or copied something on this page, so it isn't clear which address is this post's. ${RELOAD}`);
      }
      isAnswerOpen = false;
      return { success: true, copied: copied[0], author: post.author, text: post.start, page: location.origin + location.pathname };
    })();
  } finally {
    listening = false;
    window.removeEventListener("click", onClick, true);
    if (!isAnswerOpen) delete document[UNANSWERED];
    if (clipboard.writeText === hook) {
      if (before) Object.defineProperty(clipboard, "writeText", before);
      else delete clipboard.writeText;
    }
    if (button) {
      const wasOpen = Boolean(entry) || isExpanded(button);
      // Escape goes only to the menu that is known to be this post's; it could close something else.
      const isOpen = () => isExpanded(button) || Boolean(entry && entry.isConnected && visible(entry));
      if (entry && isOpen()) {
        entry.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await until(() => !isOpen(), 1000);
      }
      if (isOpen()) {
        button.click();
        await until(() => !isOpen(), 1000);
      }
      // A menu that wasn't seen may be open without a sign, or may still open.
      if (result && (isOpen() || !wasOpen)) result.menuLeftOpen = true;
    }
  }
  return result;
}

/**
 * The post's address without parameters, or null. LinkedIn copies a long address or a short one on
 * lnkd.in; the short one stays as it is, because only a request to lnkd.in could tell the long one.
 */
function postAddress(copied) {
  let url;
  try {
    url = new URL(copied);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const path = url.pathname.replace(/%3A/gi, ":").replace(/\/+$/, "");
  if (url.hostname === "lnkd.in") return /^\/p\/[A-Za-z0-9_-]+$/.test(path) ? { url: `https://lnkd.in${path}`, shortLink: true } : null;
  if (!/^(www\.)?linkedin\.com$/.test(url.hostname)) return null;
  const isPost =
    /^\/feed\/update\/urn:li:(?:(?:activity|share|ugcPost):\d+|groupPost:\d+-\d+)$/.test(path) ||
    /^\/posts\/[^/]*[-_](?:activity|share|ugcPost|groupPost-\d+)-\d{15,}(?:-[^/]*)?$/.test(path);
  return isPost ? { url: `https://${url.hostname}${path}` } : null;
}

function main() {
  const { session, port, input } = parseArgs(process.argv);
  const { author, text } = readInput(input);
  agentBrowser(session, ["connect", port]);
  const answer = agentBrowser(session, ["eval", `(${copyPostAddress})(${JSON.stringify({ author, text, linkedin: LINKEDIN })})`]);
  let result;
  try {
    result = JSON.parse(answer);
  } catch {
    result = null;
  }
  if (typeof result?.success !== "boolean") fail("browser", `The page gave no result: ${answer.slice(0, 100)}`);
  if (!result.success) finish(result);
  const { copied, menuLeftOpen, ...post } = result;
  const address = postAddress(copied);
  const more = menuLeftOpen ? { menuLeftOpen } : {};
  if (!address) fail("not_a_post_address", `LinkedIn copied something that isn't the address of a post: ${copied.slice(0, 100)}`, more);
  finish({ ...post, ...address, ...more });
}

main();
