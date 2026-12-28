#!/usr/bin/env node
/**
 * Fake agent-browser CLI for linkedin-publish tests: LinkedIn-like pages in a real DOM (happy-dom),
 * kept between commands in FAKE_AB_STATE_FILE. The script's snippets really run.
 *
 * Output as agent-browser 0.34.0 gives it (recorded on a local page, 2026-12-24):
 * - `eval` prints the result as JSON, so a page that returns JSON.stringify(x) prints it quoted;
 * - a failing snippet prints "Evaluation error" and exits 1;
 * - selectors are plain CSS: `get count` prints 0 for a list with `:has-text()`, `click` fails.
 *
 * FAKE_LI (JSON) describes the site: self (signed-in member, "" = signed out), selfUrl (where
 * /in/me/ ends instead), startUrl (the tab it connects to), oldMarkup (classes instead of labels only), postDisabled, noToast,
 * german (labels), draft (text already in the editor), typed (what arrives instead of the text),
 * mediaInFeed (the only media button is outside the composer), attached (how many of the uploaded
 * files arrive; a link in the text always brings a preview picture), dropOnTyping (they go again when
 * the text is typed), redrawOnTyping (the page puts new elements in their place), dropAt (one of them goes
 * right before the script marks them, "mark", or while it reads the messages before the click,
 * "messages"), noPhoto (the composer shows no member photo), toastAfter (how often the
 * messages are read before the one about the post is there),
 * linksFail (messages can't be read before the click), failAfterPost (command that fails once the
 * post is out), newPost (its link), feedPostAfter (somebody's new post appears in the feed).
 *
 * The page of a post, for reposts with own words. It is made up from what the script expects, not
 * recorded: author, text (of the post), postUrl (where its address ends), urn, gone (no post), related (another post
 * with a Repost button), buttonLabel (its aria-label), plainButton (the button has no aria-expanded), popup (its aria-haspopup), aroundButton (attributes of the element around it),
 * menuGoneAfter (after so many readings of the page the button says that it opens no menu), noMenu (the click opens none),
 * entries (how many "Repost with your thoughts"), commentDraft (words in the page's comment field),
 * above (HTML above the text field of the window), cardAuthor and cardText (what the repost window shows), noCard, cardLink (its address), repostText and repostAuthor
 * (what the new post's page shows), repostGone (that page shows nothing), repostHeader (the name above the text there),
 * repostUrl (where its address ends), noUrlAfterPost (the tab's address can't be read), comment and commenter (below the button), noReactions (nobody named above it), reactedBy (who is),
 * noAuthorLink (no name above the button), menuInPage (the menu is there from the start), fields (text fields in windows),
 * killAt (the click that ends the script at once, as a time limit does).
 */
"use strict";

const fs = require("node:fs");

const stateFile = process.env.FAKE_AB_STATE_FILE;
const site = { self: "session-owner", ...JSON.parse(process.env.FAKE_LI || "{}") };
const OTHERS_POST = "https://www.linkedin.com/feed/update/urn:li:activity:1111111111/";
const NEW_POST = "https://www.linkedin.com/feed/update/urn:li:activity:7123456789/";

let state = { url: site.startUrl || "about:blank", html: "", posted: false, reads: 0, clicks: [], commands: [] };
try {
  state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
} catch {
  // first command
}

function done(output = "", code = 0) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
  if (output !== "") (code === 0 ? process.stdout : process.stderr).write(`${output}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args[0] === "--version") done("agent-browser 0.34.0");
if (args[0] === "--session") args.splice(0, 2);
const [cmd, sub, ...more] = args;
state.commands.push(args.join(" ").slice(0, 80));

function feed() {
  const trigger = site.oldMarkup
    ? '<button class="share-box-feed-entry__trigger" data-fake="start">Begin</button>'
    : `<button class="x1f" data-fake="start"><span>${site.german ? "Beitrag beginnen" : "Start a post"}</span></button>`;
  const media = site.mediaInFeed ? '<button aria-label="Add a photo" data-fake="feed-media">+</button>' : "";
  return `<main>${trigger}${media}
    <div class="feed-shared-update-v2"><a href="/in/${site.feedProfile || "somebody-in-the-feed"}">Somebody</a>
    <a href="${OTHERS_POST}">3h</a><a href="${OTHERS_POST}">View post</a><button>Post</button></div></main>
    <div role="alert">Welcome back. <a href="${OTHERS_POST}">View post</a></div>`;
}

function composer() {
  const disabled = site.postDisabled ? 'aria-disabled="true"' : "";
  const post = site.oldMarkup
    ? `<button class="share-actions__primary-action" data-fake="post" ${disabled}>Publish</button>`
    : `<button class="x2f" data-fake="post" ${disabled}> Post </button>`;
  return `<div role="dialog">${site.above || ""}<button data-fake="settings">Post settings</button>
    <div class="tiptap ProseMirror" contenteditable="true" data-fake="editor">${site.draft ? `<p>${site.draft}</p>` : ""}</div>
    ${site.noPhoto ? "" : '<img alt="Member photo">'}${site.mediaInFeed ? "" : '<button aria-label="Add a photo" data-fake="media">+</button>'}<input type="file" multiple>${post}</div>`;
}

const post = { author: "Alex Example", text: "Most teams measure the wrong thing. Here is what we changed.", ...site };

function sourcePage() {
  const button = `<button data-fake="repost" ${site.plainButton ? "" : 'aria-expanded="false"'} ${site.popup === undefined ? "" : `aria-haspopup="${site.popup}"`} ${site.buttonLabel ? `aria-label="${site.buttonLabel}"` : ""}><span>Repost</span></button>`;
  if (site.gone) return "<main><p>This post cannot be displayed.</p></main>";
  return `<main><div data-urn="${site.urn || ""}"><button aria-expanded="false" data-fake="post-menu">Open control menu</button>${site.noAuthorLink ? "" : `<div><a href="/in/alex/"><span aria-hidden="true">${post.author}</span><span>${post.author}</span> • 2nd</a></div>`}
    <div><span dir="ltr">${post.text}</span></div>
    ${site.noReactions ? "" : `<div><a href="/in/somebody-else/">${site.reactedBy || "Kim Other"}</a> and 12 others <span>3 reposts</span></div>`}
    <div ${site.aroundButton || ""}><button>Like</button>${button}<button>Send</button></div>
    <div class="ql-editor" contenteditable="true" data-fake="comment">${site.commentDraft || ""}</div>
    <div><a href="/in/commenter/">${site.commenter || "Sam Commenter"}</a> <span>${site.comment || "I agree"}</span></div></div>
    ${site.menuInPage ? repostMenu() : ""}
    ${site.related ? "<div><a href='/in/x/'>Someone</a><button>Repost</button></div>" : ""}</main>`;
}

function repostMenu() {
  const entry = '<li role="menuitem" data-fake="with-thoughts"><span>Repost with your thoughts</span><span>Create a new post with this one attached</span></li>';
  return `<ul id="menu"><li role="menuitem" data-fake="instant"><span>Repost</span><span>Instantly bring this post to others' feeds</span></li>${entry.repeat(site.entries ?? 1)}</ul>`;
}

function repostComposer() {
  const card = `<div class="card"><a href="${site.cardLink || state.source}"><span>${site.cardAuthor || post.author}</span></a><p>${site.cardText ?? post.text}</p></div>`;
  const second = site.fields === 2 ? '<div role="dialog"><div class="tiptap ProseMirror" contenteditable="true"></div></div>' : "";
  return second + composer().replace('<input type="file" multiple>', site.noCard ? "" : card);
}

function repostPage() {
  if (site.repostGone) return "<main></main>";
  return `<main><a href="/in/${site.self}/">${site.repostHeader || "Session Owner"}</a><div><p>${site.repostText ?? state.typed}</p></div>
    <div><a href="/in/alex/">${site.repostAuthor || post.author}</a><p>${post.text}</p></div></main>`;
}

function showToast(document) {
  if (site.noToast) return;
  const kind = site.oldMarkup ? 'class="artdeco-toast-item"' : 'role="alert"';
  document.body.insertAdjacentHTML("beforeend", `<div ${kind}>Post successful. <a href="${site.newPost || NEW_POST}"> View post </a></div>`);
}

function page() {
  const { Window } = require("happy-dom");
  const window = new Window({ url: state.url });
  window.document.body.innerHTML = state.html;
  for (const name of ["querySelector", "querySelectorAll"]) {
    const original = window.document[name].bind(window.document);
    window.document[name] = (selector) => {
      if (selector.includes(":has-text")) throw new SyntaxError(`'${selector}' is not a valid selector.`);
      return original(selector);
    };
  }
  return window.document;
}

function find(document, selector) {
  return selector.includes(":has-text") ? [] : Array.from(document.querySelectorAll(selector));
}

if (state.posted && cmd !== "click" && site.failAfterPost === cmd) done("✗ Target closed", 1);

switch (cmd) {
  case "connect":
  case "wait":
    done();
    break;
  case "open": {
    const signedOut = "https://www.linkedin.com/login?session_redirect=x";
    if (!site.self) state.url = signedOut;
    else if (sub === "https://www.linkedin.com/in/me/") {
      state.url = site.selfUrl || `https://www.linkedin.com/in/${site.self}/?isSelfProfile=true`;
    } else state.url = sub;
    state.opened = [...(state.opened || []), sub];
    if (site.self && sub.includes("/feed/update/")) {
      if (!state.posted) state.source = sub;
      state.html = state.posted && sub !== state.source ? repostPage() : sourcePage();
      if (!state.posted && site.postUrl) state.url = site.postUrl;
      if (state.posted && site.repostUrl) state.url = site.repostUrl;
    } else state.html = state.url.includes("/feed/") ? feed() : "";
    done();
    break;
  }
  case "get": {
    if (sub === "url" && state.posted && site.noUrlAfterPost) done("✗ Target closed", 1);
    if (sub === "url") done(state.url);
    if (sub === "count") done(String(find(page(), more[0]).length));
    done(`unexpected get ${sub}`, 1);
    break;
  }
  case "upload": {
    state.uploaded = more.length;
    state.html = state.html.replace("</main>", '</main><div role="dialog" id="crop"><button data-fake="next">Next</button></div>');
    done();
    break;
  }
  case "click": {
    const document = page();
    const [element] = find(document, sub);
    if (!element) done(`✗ Element not found: ${sub}. Verify the selector, role, or name is correct.`, 1);
    const action = element.getAttribute("data-fake");
    state.clicks.push(action);
    if (action === "start") document.body.insertAdjacentHTML("beforeend", composer());
    if (action === "repost" && !site.noMenu) document.body.insertAdjacentHTML("beforeend", repostMenu());
    if (action === "with-thoughts") {
      document.querySelector("#menu").remove();
      document.body.insertAdjacentHTML("beforeend", repostComposer());
    }
    if (action === "next") {
      document.querySelector("#crop").remove();
      const previews = '<img alt="Preview">'.repeat(site.attached ?? state.uploaded);
      document.querySelector('[data-fake="editor"]').insertAdjacentHTML("afterend", previews);
    }
    if (action === "post") {
      state.posted = true;
      state.posts = (state.posts || 0) + 1;
      document.querySelectorAll('[role="dialog"]').forEach((dialog) => dialog.remove());
      if (!site.toastAfter) showToast(document);
      if (site.feedPostAfter) {
        document.querySelector("main").insertAdjacentHTML("beforeend", `<div role="alert"><a href="${site.feedPostAfter}">View post</a></div>`);
      }
    }
    state.html = document.body.innerHTML;
    if (site.killAt === action) {
      // The test reads the state as soon as the script has ended, so nothing is written after that.
      fs.writeFileSync(stateFile, JSON.stringify(state));
      process.kill(process.ppid, "SIGKILL");
      process.exit();
    }
    if (action === "post" && site.failAfterPost === "click") done("✗ Target closed", 1);
    done();
    break;
  }
  case "keyboard": {
    const document = page();
    state.typed = site.typed ?? more.join(" ");
    for (const line of (site.typed ?? more.join(" ")).split("\n").filter(Boolean)) {
      const paragraph = document.createElement("p");
      paragraph.textContent = line;
      document.querySelector('[data-fake="editor"]').append(paragraph);
    }
    if (site.redrawOnTyping) document.querySelectorAll('[alt="Preview"]').forEach((image) => image.removeAttribute("data-signals-media"));
    if (site.dropOnTyping) document.querySelectorAll('[alt="Preview"]').forEach((image) => image.remove());
    if (more.join(" ").includes("https://")) {
      document.querySelector('[data-fake="editor"]').insertAdjacentHTML("afterend", '<a><img alt="Link preview"></a>');
    }
    state.html = document.body.innerHTML;
    done();
    break;
  }
  case "eval": {
    if (site.linksFail && sub.includes("artdeco-toast-item")) done("✗ Evaluation error", 1);
    const document = page();
    if (state.posted && sub.includes("artdeco-toast-item")) {
      state.reads += 1;
      if (site.toastAfter && state.reads === site.toastAfter + 1) showToast(document);
    }
    const run = () => {
      try {
        return new Function("document", `return (${sub}\n);`)(document);
      } catch (error) {
        return done(`✗ Evaluation error: ${error.name}: ${error.message}`, 1);
      }
    };
    const marked = () => document.querySelectorAll("[data-signals-media]").length;
    const markedBefore = marked();
    let value = run();
    const preview = document.querySelector('[alt="Preview"]');
    if (preview && !state.dropped && site.dropAt === "mark" && marked() > markedBefore) {
      // This was the reading that marks: take one picture away and let the reading happen after that.
      document.body.innerHTML = state.html;
      document.querySelector('[alt="Preview"]').remove();
      state.dropped = true;
      value = run();
    }
    if (preview && !state.dropped && site.dropAt === "messages" && sub.includes("artdeco-toast-item")) {
      preview.remove();
      state.dropped = true;
    }
    if (sub.includes("return readSource(")) {
      state.sourceReads = (state.sourceReads || 0) + 1;
      if (state.sourceReads === site.menuGoneAfter) document.querySelector('[data-fake="repost"]').setAttribute("aria-haspopup", "false");
    }
    state.html = document.body.innerHTML;
    done(JSON.stringify(value ?? null));
    break;
  }
  default:
    done(`unsupported fake command: ${args.join(" ")}`, 1);
}
