#!/usr/bin/env node
/**
 * Fake agent-browser CLI: X's old and new design as pages in a real DOM (happy-dom), kept between commands
 * in FAKE_AB_STATE_FILE. The scripts' snippets really run. The new design is made from what was read on its pages
 * on 2026-12-31 (issue 929), not recorded.
 *
 * As agent-browser 0.34.0 does (tried on a local page, 2026-12-31): `get attr` fails on a missing element,
 * a selector with several matches means the first one, and a click on a disabled button says "Done".
 *
 * FAKE_X (JSON): design ("new", "old", "both", "other", "signed-out", "empty", "offline"), lang, boxes and buttons (how many in the window),
 * inputs, account, accountLater (from the compose page on), secondAccount (another profile link), noAccountLater, off (the button
 * stays off), typed (what arrives instead of the text), changes (the text changes after the first look), pictures (how many
 * of the files the window shows), upload ("endless", "failed", "late": it begins after some looks, or "blank": no preview), draftPicture,
 * question (another window from the start, or "typed": from the typing on), hidden (the new post isn't shown), click (what comes of the click on the
 * button that sends: "covered", "unanswered", "timeout", "gone", "answered", "more" or "redrawn"), watch (what comes of the page's
 * listener for clicks: "fails", "unsaid" or "lost"),
 * address (how the profile shows an address in the text: "whole", as always on the old design unless "short" or "cut", with "…" at its end; otherwise as read on X:
 * short with a title, and at the very end not at all), noCard (then it is short there, too), noLang (texts of posts have no lang), newer (a
 * newer post of the account has another text), longer (a newer post of the account has this text), twoArticles (the profile shows the new post in two articles),
 * sameWords (a newer post of the account has the same words, but no link; "card": with one, "other": with another address in the middle), lateProfile (the profile is empty for two looks after each load, or "never" shows a post), secondLoad (the new post is shown from the
 * second load of the profile on), breaks (readings of the window fail after the click), profileFails (the first reading of the profile after the click fails),
 * closesLate (the window closes after some looks, and the first ones fail), loses (one file is gone again after a look), sameQuote
 * (the article that quotes the new post has the same words), noWindow, counter (a <progress> for the text),
 * accountInUpload (from the end of the upload on), ownQuote (a newer post of the account quotes the new one), slow (the old box
 * comes late, and other readings fail until then),
 * stays (the window stays open), quoted (another article quotes the source post), twice (the source post is there twice), replyButtons.
 * For reposts and quotes: above (so many posts stand above the source post), gone (it isn't on its page), reposted (its button takes a repost
 * back), quotes (what the window shows of a post: its author, its text and its ID, or "none"), sourceText (the source post's own text), suggests (a name
 * that the window suggests), inlineBox (the page of a post has a box for a reply), miscounts (the first count of the window's file field and button is 0), edited (the source post was edited), leadsTo (where a short address leads),
 * keepsUrl (the address stays that of the source post while the window is open), leadsAfter (the short address leads there only after so many waits), name (the
 * display name of the source post's author), bareTime (its time has no link), leaves (it goes away before it is read), menu (what comes of the click that opens the menu:
 * "covered", "timeout", or "none": the button gets none), aboveId (the ID of the posts above), late (the source post shows after so many
 * looks for its button), ownName (the window names the own account above its text box), videoOf (the window has a link to this post above the quoted one).
 * happy-dom reads `:has(div[role="link"] X)` as "has such a div, or X". So these pages can't show that an article which only quotes the source post
 * doesn't count, or how a source post is found that quotes another one. That needs a real browser.
 */
"use strict";

const fs = require("node:fs");

const site = { design: "new", lang: "en", account: "smokeuser", boxes: 1, buttons: 1, inputs: 1, replyButtons: 1, ...JSON.parse(process.env.FAKE_X || "{}") };
const hasNew = site.design !== "old" && site.design !== "other";
const hasOld = site.design === "old" || site.design === "both";
const LABEL = "What's happening?";
const SOURCE = "Source text, a long one of more than forty letters";
const QUESTION = '<div role="dialog"><h2>Discard post?</h2><button>Discard</button></div>';
const ADDRESS = /https?:\/\/(\S+)/g;
const PROGRESS = '<progress aria-label="a.png: Uploading"></progress>';
let state = { buttonLooks: 0, menus: [], uploads: [], url: "https://x.com/home", html: "", clicks: [], commands: [], posts: [], loads: 0, closingLooks: 0, profileLooks: 0, looks: 0, uploadLooks: 0, watch: null, reposts: 0 };
try {
  state = JSON.parse(fs.readFileSync(process.env.FAKE_AB_STATE_FILE, "utf8"));
} catch {
  state.html = page();
}

function done(output = "", code = 0) {
  fs.writeFileSync(process.env.FAKE_AB_STATE_FILE, JSON.stringify(state));
  if (output !== "") (code === 0 ? process.stdout : process.stderr).write(`${output}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args[0] === "--version") done("agent-browser 0.34.0");
if (args[0] === "--session") args.splice(0, 2);
const [cmd, sub, ...more] = args;
if (cmd !== "wait") state.commands.push(args.join(" ").slice(0, 60));

function mark(name) {
  return hasOld ? `data-testid="${name}"` : "";
}

/** happy-dom's innerText knows no <br> and drops a text's first line break, so each one gets a space. */
function article(handle, id, text, extra = "", repost = "retweet") {
  const link = `<a href="/${handle}/status/${id}${site.edited && handle === "example" ? "/history" : ""}">${hasOld ? '<time datetime="2026-12-19">Dec 19</time>' : "1:00 AM · Dec 19, 2026"}</a>`;
  const name = site.name && handle === "example" ? `<span>${site.name}</span>` : "";
  const buttons = `<button ${mark("reply")} aria-label="2 Replies. Reply" data-fake="reply-${id}">2</button>`.repeat(site.replyButtons);
  return `<article ${mark("tweet")}>${name}<a href="/${handle}"><div dir="auto">${handle}</div></a>${text.trim() && `<div ${mark("tweetText")} dir="auto" ${site.noLang ? "" : 'lang="en"'}>${text.replaceAll("\n", "\n ").replace(/\p{Extended_Pictographic}/gu, '<img alt="$&">')}</div>`}
    ${extra}${hasOld ? `<button data-testid="${repost}" data-fake="menu"><span>1</span></button>` : ""}<a href="/${handle}/status/${id}/photo/1">Photo</a>${site.bareTime && handle === "example" ? link.replace(/<time.*<\/time>/, "Link") + "<time>Dec 19</time>" : link}<div role="group" aria-label="2 replies, 15 views">${buttons}<button aria-label="0 Likes. Like">0</button></div></article>`;
}

/** A text as a profile shows it. */
function shownText(text) {
  const link = (whole, content) => `<a href="https://t.co/1" target="_blank" title="${whole}">${content}</a>`;
  if (site.address === "cut") return text.replace(ADDRESS, (whole, rest) => `<a href="https://t.co/1"><span>https://</span>${rest}<span>…</span></a>`);
  if ((hasOld && site.address !== "short") || site.address === "whole") return text.replace(ADDRESS, (whole) => link(whole, whole));
  const visible = site.noCard ? text : text.replace(/\s*https?:\/\/\S+$/, "");
  return visible.replace(ADDRESS, (whole, rest) => link(whole, rest.replace(/\/$/, "").replace(/^([^/]+)(\/.{14}).+$/, "$1$2…")));
}

function cardOf(text) {
  const [, quoted] = /x\.com(\/\w+\/status\/\d+)$/.exec(text) || [];
  if (quoted) return `<div role="link">Foo${hasOld ? "" : `<a href="${quoted}">Dec 19</a>`}</div>`;
  return text.match(ADDRESS) && !site.noCard ? '<a href="https://t.co/1">example.com</a>' : "";
}

function composer(where, name, label) {
  const off = site.off === "aria" ? 'aria-disabled="true"' : "disabled";
  const box = hasOld
    ? `<div data-testid="tweetTextarea_0"><div contenteditable="true" role="textbox" data-fake="${where}-box"></div></div>`
    : `<textarea aria-label="${label}" data-fake="${where}-box"></textarea>`;
  const isWindow = where === "window";
  return `${box.repeat(isWindow ? site.boxes : 1)}<input type="file" multiple ${mark("fileInput")} data-fake="${where}-files">${isWindow && site.inputs === 2 ? '<input type="file">' : ""}
    ${isWindow && site.draftPicture ? '<li data-media-tile="d"><img src="blob:https://x.com/draft"></li>' : ""}<div ${mark("attachments")} data-fake="${where}-media"></div>
    ${`<button ${mark("tweetButton")} data-fake="${where}-send" ${off}><span>${name}</span></button>`.repeat(isWindow ? site.buttons : 1)}`;
}

function inWindow(name, label, quoted = "") {
  if (site.noWindow) return "";
  const question = site.question === true ? QUESTION : "";
  return `${question}<div role="dialog"><button aria-label="Close">x</button>${site.ownName ? `<span>@${site.account}</span>` : ""}${site.counter ? '<progress aria-label="12 of 280 characters"></progress>' : ""}${composer("window", name, label)}${quoted}</div>`;
}

function page() {
  if (site.design === "empty") return "<noscript>Please enable JavaScript</noscript><script>1</script><div id=\"root\"></div>";
  if (site.design === "offline") return "<h1>This site can't be reached</h1>";
  if (site.design === "signed-out") return '<a href="/login">Log in</a>';
  if (site.design === "other") return "<main><h1>Welcome</h1><button>Write</button></main>";
  const isCompose = state.url.includes("/compose/");
  const account = (isCompose && site.accountLater) || site.account;
  const label = site.lang === "en" ? "Profile" : "Profil";
  const nav = isCompose && site.noAccountLater ? "" : `<a ${mark("AppTabBar_Profile_Link")} aria-label="${label}" href="/${account}">P</a>`;
  const other = site.secondAccount ? `<a aria-label="Profile" href="/${site.secondAccount}">P</a>` : "";
  const start = `<nav ${mark("primaryColumn")} ${isCompose ? 'aria-hidden="true" inert' : ""}>${nav}${other}<button aria-label="Account menu">A</button></nav>`;
  const [, id] = /\/status(?:es)?\/(\d+)/i.exec(state.url) || [];
  if (isCompose) return `${start}<main>${hasOld && site.design !== "both" ? "" : composer("page", "Post", LABEL)}</main>${inWindow("Post", site.lang === "en" ? LABEL : "Quoi de neuf ?")}`;
  const quoteOf = (handle, quotedId, text) =>
    `<div role="link"><article> <div dir="auto" lang="en">${text}</div> </article><a href="/${handle}/status/${quotedId}">${hasOld ? "<time>Dec 19</time>" : "Dec 19"}</a></div>`;
  if (id) {
    return `${start}<main>${site.inlineBox ? composer("page", "Reply", LABEL) : ""}${article("parent", site.aboveId ?? "11", "Before it").repeat(site.above ?? 1)}${site.gone || state.buttonLooks < site.late ? "" : article("example", id, site.sourceText ?? SOURCE, "", site.reposted ? "unretweet" : "retweet").repeat(site.twice ? 2 : 1)}
      ${article("someone", "12", "An answer")}${site.quoted ? article("fan", "13", "Look at this", quoteOf("example", id, "Source text")) : ""}</main>`;
  }
  const sent = site.hidden || (site.secondLoad && state.loads < 2) ? [] : state.posts;
  const sameWords = !site.sameWords ? "" : state.posts.map((post) => article(site.account, String(BigInt(post.id) + 2000n), site.sameWords === "other" ? shownText(post.text.replace(ADDRESS, "https://example.com/launch-day/other")) : post.text.replace(ADDRESS, ""), site.sameWords === true ? "" : cardOf(post.text))).join("");
  const quoting = sent.map((post) => article("fan", "9".repeat(19), site.sameQuote ? post.shown : "So true", quoteOf(site.account, post.id, post.shown))).join("");
  const ownQuotes = site.ownQuote ? state.posts.map((post) => article(site.account, String(BigInt(post.id) + 1000n), "So true", quoteOf(site.account, post.id, post.shown))).join("") : "";
  return `${start}<main>${article(site.account, "10", "Pinned post")}${ownQuotes}${site.newer && state.posts.length ? article(site.account, "9".repeat(19), "Another text") : ""}${sameWords}${site.longer && state.posts.length ? article(site.account, "9".repeat(19), shownText(site.longer)) : ""}${quoting}${sent.map((post) => article(site.account, post.id, post.shown, cardOf(post.text)).repeat(site.twoArticles ? 2 : 1)).join("")}${article("someone", "21", "Hello")}${article(site.account, "20", "An older post")}</main>`;
}

// These need no page, and loading the DOM takes longer than all the rest.
if (cmd === "wait" && Number(sub) >= 2000 && state.posts.length && !state.loads) state.hadTime = true;
if (cmd === "wait" && state.url.includes("t.co/") && ++state.leadWaits === site.leadsAfter) {
  state.url = site.leadsTo;
  state.html = page();
}
if (["connect", "wait"].includes(cmd)) done();
if (cmd === "tab") done(sub === "list" ? JSON.stringify({ data: { tabs: [{ tabId: "t1", title: "X", url: state.url }] } }) : "");
if (cmd === "get" && sub === "url") done(state.url);
if (cmd === "open") {
  if (sub.includes("/compose/")) state.isWindowOpened = true;
  state.url = site.leadsTo && !site.leadsAfter && sub.includes("t.co/") ? site.leadsTo : sub;
  state.leadWaits = 0;
  if (state.posts.length) state.loads += 1;
  state.profileLooks = 0;
  if (state.watch) state.isWatchLeft = true;
  state.watch = null;
  if (site.closesLate && state.posts.length && state.closingLooks < 4) state.isLeftEarly = true;
  state.html = page();
  done();
}

const { Window } = require("happy-dom");
const window = new Window({ url: site.design === "offline" ? "chrome-error://chromewebdata/" : state.url });
const { document } = window;
document.documentElement.setAttribute("lang", site.lang);
document.body.innerHTML = state.html;
document.querySelectorAll("textarea").forEach((box) => (box.value = box.getAttribute("data-value") || ""));
const inPage = (js, page = document) => new Function("document", "window", `return (${js}\n);`)(page, window);
// A listener lives as long as its page, also without the button. Here each command has a new page.
if (state.watch) {
  inPage(state.watch.js, { querySelector: () => true });
  window.signalsClicks.count = state.watch.count;
}
const keepWatch = (js) => (state.watch = window.signalsClicks ? { js, count: window.signalsClicks.count } : null);
const focused = () => document.querySelector("[data-focus]");

/** What innerHTML doesn't hold: the text of a textarea, the focus and whether the text is selected. */
function keep() {
  document.querySelectorAll("textarea").forEach((box) => box.setAttribute("data-value", box.value));
  state.html = document.body.innerHTML;
}

function focus(element, isSelected) {
  focused()?.removeAttribute("data-focus");
  element.setAttribute("data-focus", isSelected ? "all" : "end");
}

function find(selector) {
  const element = document.querySelector(selector);
  if (!element) done(`✗ Element not found: ${selector}. Verify the selector, role, or name is correct.`, 1);
  return element;
}

function type(box, text) {
  const before = box.getAttribute("data-focus") === "all" ? "" : (box.value ?? "");
  if (box.localName === "textarea") box.value = before + text;
  else box.innerHTML = text.split("\n").filter(Boolean).map((line) => `<div data-block="true"><span data-text="true">${line}</span></div>`).join("");
  const button = box.closest('[role="dialog"], main').querySelector('[data-fake$="-send"]');
  if (site.off || !button) return;
  document.querySelectorAll('[data-fake="window-send"]').forEach((each) => each.removeAttribute("disabled"));
}

switch (cmd) {
  case "is":
    done(String(Boolean(document.querySelector(more[0]))));
    break;
  case "get":
    if (site.miscounts && sub === "count" && /^\[role="dialog"\] \S+$/.test(more[0].replace("input[", "[")) && /fileInput|tweetButton/.test(more[0]) && !state.miscounted?.includes(more[0])) {
      state.miscounted = [...(state.miscounted ?? []), more[0]];
      done("0");
    }
    if (sub === "count" && site.slow && more[0].includes("tweetTextarea_0") && ++state.looks < 6) done("0");
    if (sub === "count" && site.late && more[0].includes('"retweet"')) {
      state.buttonLooks += 1;
      document.body.innerHTML = state.html = page();
    }
    if (sub === "count") done(String(document.querySelectorAll(more[0]).length));
    done(find(more[0]).getAttribute(more[1]) ?? "");
    break;
  case "upload": {
    const shown = site.pictures ?? more.length;
    if (find(sub).getAttribute("data-fake") === "window-files") {
      const retry = `<div ${site.upload === "failed" ? "" : 'aria-hidden="true" inert'}><button aria-label="Retry a.png">Retry</button></div>`;
      const preview = (i) => (site.upload === "blank" ? "" : more[i]?.endsWith(".mp4") ? `<video src="blob:https://x.com/${i}" controls></video>` : `<img src="blob:https://x.com/${i}">`);
      document.querySelector('[data-fake="window-media"]').innerHTML = Array.from({ length: shown }, (_, i) =>
        `<li data-media-tile="${i}" aria-label="${more[i]}">${preview(i)}${retry}</li>`).join("") + (hasOld || ["failed", "late"].includes(site.upload) ? "" : PROGRESS);
      document.querySelectorAll('[data-fake="window-send"]').forEach((each) => each.removeAttribute("disabled"));
    }
    state.uploadLooks = 0;
    state.uploadedTo = find(sub).getAttribute("data-fake");
    state.uploads.push(more);
    keep();
    done();
    break;
  }
  case "click": {
    const element = find(sub);
    const isMenu = element.getAttribute("data-fake") === "menu";
    const action = element.getAttribute("data-fake");
    if (action?.endsWith("-send") && site.click === "covered") done("Element is covered by <div>", 1);
    if (action?.endsWith("-send") && site.click === "unanswered") done("timed out waiting for response", 1);
    if (isMenu && site.menu === "covered") done("Element is covered by <div>", 1);
    // As X does, the page listens on its root, and the browser clicks on what is inside the button.
    const press = (button) => button.firstElementChild.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, composed: true }));
    if (isMenu && site.menu !== "none") press(element);
    if (isMenu) keepWatch(state.watch?.js);
    state.clicks.push(action);
    if (action?.endsWith("-box")) focus(element, false);
    if (action?.startsWith("reply-")) document.body.insertAdjacentHTML("beforeend", inWindow("Reply", "Post your reply"));
    if (action === "menu") state.menus.push(/\/status\/(\d+)/.exec(Array.from(element.closest("article").querySelectorAll('a[href*="/status/"]')).find((link) => link.querySelector("time") && !link.closest('[role="link"]')).getAttribute("href"))[1]);
    if (action === "menu") document.body.insertAdjacentHTML("beforeend", '<div role="menu"><button data-testid="retweetConfirm" data-fake="repost-send"><span>Repost</span></button><a data-testid="quoteTweet" data-fake="quote">Quote</a></div>');
    if (action === "quote") {
      const [author, text, quotedId] = site.quotes === "none" ? [] : site.quotes ?? ["example", site.sourceText ?? SOURCE];
      const own = text ? `<div data-testid="tweetText">${text}</div>` : "";
      if (!site.keepsUrl) state.url = "https://x.com/compose/post";
      document.querySelector('[role="menu"]').remove();
      document.body.insertAdjacentHTML("beforeend", inWindow("Post", LABEL, author ? `${site.videoOf ? `<a href="/fan/status/${site.videoOf}">From Fan</a>` : ""}<div role="link">${site.name ? `<span>${site.name}</span>` : author}<span>@${author}</span>${own}${quotedId ? `<a href="/${author}/status/${quotedId}">Dec 19</a>` : ""}</div>` : site.suggests ? `<div role="listbox"><div role="option"><span>${site.suggests}</span></div></div>` : "").replace(/<\/div>$/, "<button>Everyone can reply</button></div>"));
    }
    const isOn = action?.endsWith("-send") && !element.disabled && element.getAttribute("aria-disabled") !== "true";
    document.body.addEventListener("click", ({ target }) => {
      if (action === "repost-send") {
        state.reposts += 1;
        return;
      }
      const box = target.closest('[role="dialog"], main').querySelector('[data-fake$="-box"]');
      const text = box.value ?? Array.from(box.children, (line) => line.textContent).join("\n");
      const id = String((BigInt(Date.now() + 600_000 - 1288834974657) << 22n) + BigInt(state.posts.length));
      state.posts.push({ id, text, quoted: state.clicks.includes("quote") && !state.isWindowOpened ? state.menus.at(-1) : undefined, isUploading: Boolean(document.querySelector('[data-fake="window-media"] progress')) || (site.upload === "late" && state.uploadLooks < 9), shown: shownText(text) });
      if (!site.stays && !site.closesLate) document.querySelector('[role="dialog"]').remove();
    });
    if (isOn) {
      const copy = element.cloneNode(true);
      press(element);
      if (site.click === "redrawn") element.replaceWith(copy);
      if (site.click === "more") press(element);
      if (site.click === "redrawn") press(copy);
      keepWatch(state.watch?.js);
    }
    keep();
    if (isMenu && site.menu === "timeout") done("timed out waiting for response", 1);
    if (action?.endsWith("-send") && site.click === "answered") done("Element is covered by <div>", 1);
    if (action?.endsWith("-send") && site.click === "timeout") done("timed out waiting for response", 1);
    if (action?.endsWith("-send") && site.click === "gone") done(`✗ Element not found: ${sub}. Verify the selector, role, or name is correct.`, 1);
    done();
    break;
  }
  case "keyboard":
    state.typedInto = focused()?.getAttribute("data-fake");
    if (focused()) type(focused(), site.typed ?? more.join(" "));
    if (site.question === "typed") document.body.insertAdjacentHTML("beforeend", QUESTION);
    keep();
    done();
    break;
  case "eval": {
    if ((site.slow || (site.breaks && state.posts.length)) && sub.includes("function readComposer")) done("✗ Execution context was destroyed", 1);
    if (site.closesLate && state.posts.length && sub.includes("function readComposer")) {
      state.closingLooks += 1;
      if (state.closingLooks < 3) done("✗ Execution context was destroyed", 1);
      if (state.closingLooks === 4) document.querySelector('[role="dialog"]').remove();
      keep();
    }
    if (site.profileFails && state.posts.length && sub.includes("ownedCandidates") && ++state.profileLooks === 1) done("✗ Execution context was destroyed", 1);
    if (site.lateProfile && state.posts.length && sub.includes("ownedCandidates") && (++state.profileLooks < 3 || site.lateProfile === "never")) done('"[]"');
    if (site.watch === "fails" && sub.includes("function watchClicks")) done("✗ Execution context was destroyed", 1);
    if (site.watch === "lost" && sub.includes("function endWatch")) done("✗ Execution context was destroyed", 1);
    if (site.leaves && sub.includes("function readApproved")) document.querySelectorAll("article").forEach((each) => each.remove());
    let value;
    try {
      value = inPage(sub);
      keepWatch(sub.includes("function watchClicks") ? sub : state.watch?.js);
      if (site.watch === "unsaid" && sub.includes("function watchClicks")) done("✗ Execution context was destroyed", 1);
    } catch (error) {
      done(`✗ Evaluation error: ${error.name}: ${error.message}`, 1);
    }
    if (sub.includes("function selectBox")) focus(document.activeElement, document.activeElement.selectionEnd > 0 || !document.activeElement.value);
    if (sub.includes("signals-compose-select")) focus(document.activeElement, true);
    const box = document.querySelector('textarea[data-fake="window-box"]');
    // The upload is over after a few looks. A late one begins after some.
    if (sub.includes("function readComposer") && document.querySelector('[data-media-tile="0"]')) {
      state.uploadLooks += 1;
      if (site.loses && state.uploadLooks === 2) document.querySelector('[data-media-tile="1"]').remove();
      if (site.upload === "late" && state.uploadLooks === 3) document.querySelector('[data-fake="window-media"]').insertAdjacentHTML("beforeend", PROGRESS);
      if (site.upload !== "endless" && state.uploadLooks === 9) {
        document.querySelector('[data-fake="window-media"] progress')?.remove();
        if (site.accountInUpload) document.querySelector('a[aria-label="Profile"]').setAttribute("href", `/${site.accountInUpload}`);
      }
    }
    if (sub.includes("function readComposer") && box?.value && site.changes && ++state.looks === 1) box.value += "!";
    keep();
    done(JSON.stringify(value ?? null));
    break;
  }
  default:
    done(`unsupported fake command: ${args.join(" ")}`, 1);
}
