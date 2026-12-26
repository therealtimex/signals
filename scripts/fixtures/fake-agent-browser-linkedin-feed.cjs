#!/usr/bin/env node
/**
 * Fake agent-browser CLI for the linkedin-post-address tests: a made-up LinkedIn feed in a real DOM
 * (happy-dom). The script's snippet really runs; the page has its own clock, so waiting takes no time.
 *
 * FAKE_FEED (JSON) describes the page:
 * - posts: author, text (HTML; a list gives one paragraph each), age, copies (what its menu copies),
 *   and optionally comment, inside (a post inside it: author, text), markup ("old"), label (of the
 *   menu button), flat (its paragraphs lie beside the header), icons (buttons without words), noName,
 *   noEntry, twoEntries, hiddenEntry, hiddenButton, lazy (ms until its menu opens), after (ms until the
 *   copy; null = never), hangs (the menu ignores Escape), stuck (the menu can't be closed), again (a
 *   second copy: value, after), swap (the page puts another post in its place when the menu opens),
 *   top (a line above its header), stays (its menu closes only on Escape), mute (its button says that
 *   no menu is open), far (its menu stands at the button of the post with this number);
 *   above (how many lines its menu has above the entry), between (HTML between header and text);
 * - height (pixels from post to post), upwards (menus open above their button), over (they cover it), layer (the menu lies in
 *   a layer over the whole "window", or in one without a size, "empty"), boxless (the entry has no menu
 *   around it);
 * - silent: no button says whether its menu is open; linked: buttons name their menus (aria-controls),
 *   { 0: 1 } makes the button of post 0 name the menu of post 1;
 * - other: somebody else presses the menu button of a post: [number, ms]; ms 0 is before the command;
 *   otherAt: "menu" or "copy", at the moment the script presses that; loading: the menu of the post with
 *   this number was asked for long before, and opens right after the script pressed its own button;
 * - url, lang, extra (HTML besides the feed), hidden (a background tab), noClipboard;
 * - stray: copies nobody asked for here, [value, ms after the page was opened]; strayAtMenu: one at the
 *   moment the menu's button is pressed;
 * - hooked: another tool's own writeText is on the page already;
 * - evalFails: the command fails.
 *
 * FAKE_AB_STATE_FILE gets what is left on the page after the command, and carries the document's
 * marks to the next command, as a page that wasn't reloaded.
 */
"use strict";

const fs = require("node:fs");

const site = JSON.parse(process.env.FAKE_FEED || "{}");
const stateFile = process.env.FAKE_AB_STATE_FILE;
let state = { commands: [], marks: [], pressed: [], clipboard: [] };
try {
  state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
} catch {
  // first command
}

function done(output, code = 0) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
  (code === 0 ? process.stdout : process.stderr).write(`${output}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args[0] === "--session") state.session = args.splice(0, 2)[1];
const [command, value] = args;
state.commands.push(command === "eval" ? "eval" : args.join(" "));

const paragraphs = (text) => [text].flat().map((part) => `<p><span>${part}</span></p>`).join("");
const header = (post) => `<div><a href="/in/${encodeURIComponent(post.author)}?x=1"><img></a>
  ${post.noName ? "" : `<a href="/in/${encodeURIComponent(post.author)}/"><span>${post.author}</span></a>`}<span>• 2nd</span><span>Founder at Example, building things</span>
  <div><span aria-hidden="true">${post.age ?? "3h •"} </span><span>3 hours ago • Visible to anyone</span></div></div>`;

function postHtml(post, index) {
  const label = post.label ?? `Open control menu for post by ${post.author}`;
  const root = post.markup === "old" ? 'class="feed-shared-update-v2"' : 'role="listitem"';
  const inside = post.inside ? `<div class="inside">${header(post.inside)}<div>${paragraphs(post.inside.text)}</div></div>` : "";
  const comment = post.comment ? `<div><a>Somebody</a><div>${paragraphs(post.comment)}</div><button>Like</button></div>` : "";
  return `<div ${root} data-post="${index}"><h2>Feed post</h2>${post.top ? `<div>${post.top}</div>` : ""}${header(post)}
    <button aria-label="${label}" ${site.silent ? "" : 'aria-expanded="false"'} ${site.linked ? `aria-controls="menu-${site.linked[index] ?? index}"` : ""} ${post.hiddenButton ? 'style="display: none"' : ""} data-press="menu">…</button><div><button data-press="follow">Follow</button></div>${post.between ?? ""}
    ${post.flat ? paragraphs(post.text) : `<div>${paragraphs(post.text)}</div>`}${inside}
    <div>${["React Like", "Comment", "Repost", "Send"].map((name) => `<button aria-label="${name}" data-press="other">${post.icons ? "" : name.replace("React ", "")}</button>`).join("")}</div>${comment}</div>`;
}

// The page's own clock goes from one timer to the next. So nothing waits, and a slow computer changes nothing.
let now = 0;
const timers = [];
const later = (run, ms = 0) => void timers.push({ at: now + ms, run });
async function runTimers(until) {
  let isOver = false;
  until.finally(() => (isOver = true)).catch(() => {});
  for (;;) {
    await new Promise(setImmediate); // what the last timer began goes on until it waits
    if (isOver) return;
    if (timers.length === 0) done("the page waits for something that never comes", 1);
    const next = timers.reduce((first, timer) => (timer.at < first.at ? timer : first));
    timers.splice(timers.indexOf(next), 1);
    now = next.at;
    next.run();
  }
}

function openPage() {
  const { Window } = require("happy-dom");
  const window = new Window({ url: site.url ?? "https://www.linkedin.com/feed/" });
  const { document, navigator } = window;
  document.documentElement.lang = site.lang ?? "en";
  document.body.innerHTML = `${site.extra ?? ""}<main>${(site.posts ?? []).map(postHtml).join("")}</main>`;
  const shown = (el) => !el.closest('[style*="display"]');
  window.Element.prototype.getClientRects = function () {
    return this.isConnected && shown(this) ? [{}] : [];
  };
  // Posts lie `height` pixels apart, each with its button at the top. A menu opens 4 pixels below its
  // button, or above it, and every line of it is 40 pixels high.
  const height = site.height ?? 600;
  const place = (top, bottom) => ({ left: 500, right: 540, top, bottom });
  window.Element.prototype.getBoundingClientRect = function () {
    if (this.hasAttribute("data-layer")) return this.getAttribute("data-layer") === "window" ? { left: 0, right: 1024, top: 0, bottom: window.innerHeight } : place(0, 0);
    const menuEl = this.closest("[data-at]");
    if (menuEl) {
      const button = Number(menuEl.getAttribute("data-at")) * height;
      const lines = Array.from(menuEl.children);
      const top = site.upwards ? button - 4 - lines.length * 40 : button + (site.over ? 0 : 34);
      const line = lines.findIndex((el) => el.contains(this));
      return line < 0 ? place(top, top + lines.length * 40) : place(top + line * 40, top + line * 40 + 40);
    }
    const top = Number(this.closest("[data-post]")?.getAttribute("data-post") ?? 0) * height;
    return place(top, top + 30);
  };
  Object.defineProperty(document, "visibilityState", { value: site.hidden ? "hidden" : "visible" });
  for (const mark of state.marks) Object.defineProperty(document, Symbol.for(mark), { value: true, configurable: true });

  // The browser's own function, on the prototype as in Chrome. It writes to the person's clipboard.
  Object.getPrototypeOf(navigator.clipboard).writeText = async (text) => void state.clipboard.push(text);
  Object.getPrototypeOf(navigator.clipboard).readText = () => done("the clipboard was read", 1);
  if (site.noClipboard) Object.defineProperty(navigator, "clipboard", { value: undefined });
  if (site.hooked) navigator.clipboard.writeText = async (text) => void state.clipboard.push(`hooked: ${text}`);
  for (const [text, ms] of site.stray ?? []) later(() => navigator.clipboard.writeText(text), ms);

  // One menu can be open at a time: the page closes the old one a moment after the new one opened.
  let menu = null;
  function close(old) {
    old.element.remove();
    if (!site.silent) old.button.setAttribute("aria-expanded", "false");
    if (menu === old) menu = null;
  }
  function openMenu(button, index) {
    const post = site.posts[index];
    const old = menu;
    if (post.swap) button.closest("[data-post]").outerHTML = postHtml(post.swap, 99);
    if (!site.silent && !post.mute) button.setAttribute("aria-expanded", "true");
    const entry = '<div role="menuitem" data-press="copy"><div><span>Copy link to post</span></div></div>';
    const element = document.createElement("div");
    element.id = `menu-${index}`;
    element.setAttribute("data-at", post.far ?? index);
    const lines = '<div role="menuitem" data-press="save">Save</div>'.repeat(post.above ?? 1);
    element.innerHTML = `${lines}${post.noEntry ? "" : entry}${post.twoEntries ? entry : ""}
      ${post.hiddenEntry ? '<div style="display: none">Copy link to post</div>' : ""}
      <div role="menuitem" data-press="embed">Embed this post</div><div role="menuitem" data-press="hide">Not interested</div>`;
    let outer = element;
    if (site.layer) {
      outer = document.createElement("div");
      outer.setAttribute("data-layer", site.layer);
      outer.append(element);
    }
    if (site.boxless) outer = element.querySelector('[data-press="copy"]');
    document.body.append(outer);
    menu = { element: outer, button, post };
    if (old) later(() => close(old), 16);
  }
  let isOther = false;
  const pressOther = (index) => {
    isOther = true;
    document.querySelector(`[data-post="${index}"] [data-press="menu"]`).click();
    isOther = false;
  };
  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-press]");
    const press = target?.getAttribute("data-press");
    state.pressed.push(isOther ? "other" : press ?? "nothing");
    if (site.otherAt === press && !isOther) later(() => pressOther(0), 20);
    if (press === "menu" && !isOther && site.loading !== undefined) {
      const slow = document.querySelector(`[data-post="${site.loading}"] [data-press="menu"]`);
      if (target !== slow) later(() => openMenu(slow, site.loading), 20);
    }
    if (press === "menu") {
      if (site.strayAtMenu) navigator.clipboard.writeText(site.strayAtMenu);
      if (menu?.button === target) return void (menu.post.stuck || close(menu));
      const index = Number(target.closest("[data-post]").getAttribute("data-post"));
      later(() => openMenu(target, index), site.posts[index].lazy ?? 200);
    }
    if (press === "copy") {
      const { post } = menu;
      if (post.after !== null) later(() => navigator.clipboard.writeText(post.copies), post.after ?? 100);
      if (post.again) later(() => navigator.clipboard.writeText(post.again.value), post.again.after);
      if (!post.hangs && !post.stuck && !post.stays) close(menu);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!menu) state.pressed.push("escape without a menu");
    else if (!menu.post.hangs && !menu.post.stuck) close(menu);
  });
  if (site.other) {
    if (site.other[1] === 0) pressOther(site.other[0]);
    else later(() => pressOther(site.other[0]), site.other[1]);
  }
  return window;
}

async function evaluate(snippet) {
  if (site.evalFails) done("✗ Target closed", 1);
  const window = openPage();
  const { document, navigator, location, Node, KeyboardEvent } = window;
  const clipboard = navigator.clipboard;
  const own = () => clipboard && Object.getOwnPropertyDescriptor(clipboard, "writeText");
  // Whether the page still listens for something it didn't listen for before.
  const listeners = new Set();
  for (const target of [window, document]) {
    const [add, remove] = [target.addEventListener.bind(target), target.removeEventListener.bind(target)];
    target.addEventListener = (type, run, ...more) => void (listeners.add(run), add(type, run, ...more));
    target.removeEventListener = (type, run, ...more) => void (listeners.delete(run), remove(type, run, ...more));
  }
  const [htmlBefore, ownBefore] = [document.documentElement.outerHTML, own()];
  const PageDate = { now: () => now };
  const globals = {
    window, document, navigator, location, Node, KeyboardEvent, Date: PageDate, setTimeout: later,
    getComputedStyle: window.getComputedStyle.bind(window),
    fetch: () => done("the network was used", 1),
  };
  let answer;
  try {
    const running = Promise.resolve(new Function(...Object.keys(globals), `return (${snippet}\n);`)(...Object.values(globals)));
    await runTimers(running);
    answer = await running;
  } catch (error) {
    done(`✗ Evaluation error: ${error.stack}`, 1);
  }
  state.sameHtml = document.documentElement.outerHTML === htmlBefore;
  state.sameUrl = location.href === (site.url ?? "https://www.linkedin.com/feed/");
  state.listeners = listeners.size;
  state.sameHook = own()?.value === ownBefore?.value && Boolean(own()) === Boolean(ownBefore);
  state.marks = Object.getOwnPropertySymbols(document).map((symbol) => symbol.description).filter((name) => name?.startsWith("signals."));
  done(JSON.stringify(answer ?? null));
}

if (command === "connect") done("✓ Done");
else if (command === "eval") evaluate(value);
else done(`unsupported fake command: ${args.join(" ")}`, 1);
