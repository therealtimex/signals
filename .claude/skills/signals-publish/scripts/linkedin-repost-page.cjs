/**
 * What `linkedin-publish.cjs` reads in LinkedIn's pages for a repost with own words. The functions run in
 * the page (`PAGE_JS`), so each uses only its arguments and the others here.
 *
 * Nobody has recorded these pages yet: the labels are the English ones, and no class name is relied on.
 * Whatever doesn't look as expected is a `problem`, and the script stops. Two posts can have the same
 * author and LinkedIn can give one post two numbers, so a post counts as the approved one by its author,
 * its first words and its number together.
 */
"use strict";

const REPOST_LABEL = "Repost";
const WITH_THOUGHTS_LABEL = "Repost with your thoughts";

/**
 * What the button "Repost" must say of itself, for the check and for the click. `aria-haspopup` names the
 * kind of popup, and "true" means a menu. Without it, `aria-expanded` says only that the button opens or
 * closes something; that is taken for the menu.
 */
const OPENS_MENU = ':is([aria-haspopup="menu"],[aria-haspopup="true"],[aria-expanded="true"]:not([aria-haspopup]),[aria-expanded="false"]:not([aria-haspopup]))';

/**
 * Text as it can be compared: LinkedIn shows emoji and keycaps as pictures and breaks lines in its own way,
 * and quotation marks and marks that nobody sees differ between two copies of a text.
 */
function plainText(value) {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/[0-9#*]\uFE0F?\u20E3/g, "")
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\u2032\u00B4\u0060]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g, '"')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\u20E3\uFE0E\uFE0F\uFEFF]/gu, "")
    .replace(/hashtag(?=#)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Without white space, up to "…more" or the first link, which LinkedIn shortens. */
function comparable(value) {
  const text = plainText(value);
  const end = text.search(/(?:…|\.{3})\s*(?:see\s+)?more\b|(?:…|\.{3})$|https?:\/\/|\blnkd\.in\//i);
  return { all: text.replace(/ /g, ""), start: (end < 0 ? text : text.slice(0, end)).replace(/ /g, ""), isCut: end >= 0 };
}

/**
 * Whether a text in the page is the known one. `known` can be only the first words, unless `isWhole`.
 * Anything shorter than 30 characters must be the same from end to end, or, when the page shows the
 * number of the approved post (`showsNumber`), up to exactly where the page has a link or cuts the text.
 */
function isSameText(shown, known, isWhole, showsNumber) {
  const page = comparable(shown);
  const own = comparable(known);
  if (!page.all || !own.all) return false;
  if (page.all === own.all) return true;
  if (showsNumber && page.isCut && page.start && page.start === own.start) return true;
  const length = Math.min(page.start.length, own.start.length);
  if (length < 30 || page.start.slice(0, length) !== own.start.slice(0, length)) return false;
  // The page may show less only where it cuts the text, and more only when just the first words are known.
  return page.start.length < own.start.length ? page.isCut : page.start.length === own.start.length || !isWhole;
}

/** "Alex Example", "Alex Example • 2nd", or the name twice in a row, as LinkedIn writes it for screen readers. */
function isAuthorName(shown, author) {
  const text = plainText(shown);
  const name = plainText(author);
  if (!name || !text.startsWith(name)) return false;
  const rest = text.slice(name.length).trim();
  return rest === "" || rest === name || /^[•·|(,]/.test(rest);
}

function labelOf(element) {
  return (element.getAttribute("aria-label") || element.textContent || "").replace(/\s+/g, " ").trim();
}

/** `activity:123` from an address or an ID of LinkedIn, or null. */
function postKey(value) {
  let text = String(value ?? "");
  try { text = decodeURIComponent(text); } catch { /* as it is */ }
  const urn = /urn:li:(activity|share|ugcPost):(\d+)/i.exec(text);
  const slug = urn || [...text.split(/[?#]/)[0].matchAll(/[-_](activity|share|ugcPost)-(\d{15,})(?=[-/]|$)/gi)].pop();
  return slug ? `${slug[1].toLowerCase()}:${slug[2]}` : null;
}

function comesBefore(element, other) {
  return Boolean(element.compareDocumentPosition(other) & 4) && !element.contains(other);
}

function menuEntries(document, label) {
  const found = Array.from(document.querySelectorAll('button, a, li, [role="button"], [role="menuitem"]'))
    .filter((element) => labelOf(element).startsWith(label));
  return found.filter((element) => !found.some((other) => other !== element && element.contains(other)));
}

/** Checks that the page shows the approved post, and marks its Repost button. */
function readSource(document, { key, author, opening, pageUrl, repostLabel, withThoughtsLabel, opensMenu }) {
  const problem = (text) => ({ problem: text });
  const main = document.querySelector("main") || document.body;
  const buttons = Array.from(main.querySelectorAll('button, [role="button"]'))
    .filter((element) => [element.getAttribute("aria-label"), element.textContent].some((text) => plainText(text) === repostLabel));
  if (buttons.length === 0) return problem("The page doesn't show the post with a Repost button: it may be deleted, private or not visible to this profile.");
  if (buttons.length > 1) return problem("The page shows more than one post with a Repost button.");
  const button = buttons[0];
  const profileLink = 'a[href*="/in/"], a[href*="/company/"], a[href*="/school/"], a[href*="/showcase/"]';
  const linksIn = (element) => Array.from(element.querySelectorAll(profileLink)).filter((link) => comesBefore(link, button) && plainText(link.textContent));
  let post = button.parentElement;
  while (post && post !== main && linksIn(post).length === 0) post = post.parentElement;
  const [authorLink] = post ? linksIn(post) : [];
  if (!authorLink || ![authorLink, ...authorLink.querySelectorAll("*")].some((element) => isAuthorName(element.textContent, author))) {
    return problem("The page shows a post of another author than the approved one.");
  }
  const shown = [postKey(pageUrl), postKey(button.closest("[data-urn]")?.getAttribute("data-urn"))].filter(Boolean);
  if (shown.length === 0) return problem("The page doesn't say which post it shows.");
  // One post can have an activity number and a share number, but not two of a kind.
  const [kind] = key.split(":");
  if (shown.some((other) => other !== key && other.startsWith(`${kind}:`))) return problem("The page shows another post than the approved one.");
  const showsNumber = shown.includes(key);
  const hasText = Array.from(post.querySelectorAll("*")).some((element) => comesBefore(element, button) && isSameText(element.textContent, opening, false, showsNumber));
  if (opening ? !hasText : !showsNumber) {
    return problem(opening ? "The post on the page doesn't begin with the approved first words." : "The page doesn't prove that it shows the approved post, which has no text.");
  }
  if (!button.matches(opensMenu)) return problem("LinkedIn's Repost button doesn't say that it opens a menu, so a click could repost without the text.");
  if (menuEntries(document, withThoughtsLabel).length > 0) return problem("LinkedIn's repost menu is already in the page.");
  document.querySelectorAll('[data-signals-button="repost"]').forEach((element) => element.removeAttribute("data-signals-button"));
  button.setAttribute("data-signals-button", "repost");
  return { problem: null, showsNumber };
}

/** Counts the entries for a repost with own words and marks a single one. */
function readMenu(document, { withThoughtsLabel }) {
  const entries = menuEntries(document, withThoughtsLabel);
  if (entries.length === 1) entries[0].setAttribute("data-signals-button", "with-thoughts");
  return { entries: entries.length };
}

/** Counts the text fields in open windows and marks a single one. The post's page has another for comments. */
function markRepostEditor(document, { css }) {
  const editors = Array.from(document.querySelectorAll(css)).filter((element) => element.closest('[role="dialog"], .share-box'));
  if (editors.length === 1) editors[0].setAttribute("data-signals-editor", "repost");
  return editors.length;
}

/** Checks that the window shows the approved post below the text. */
function readCard(document, { key, author, opening, editor, showsNumber }) {
  const field = document.querySelector(editor);
  const composer = field && field.closest('[role="dialog"], .share-box');
  if (!composer) return { problem: "LinkedIn's repost window is no longer open." };
  const below = Array.from(composer.querySelectorAll("*")).filter((element) => comesBefore(field, element));
  if (!below.some((element) => isAuthorName(element.textContent, author))) {
    return { problem: "The repost window doesn't show the approved author below the text." };
  }
  const numbers = below.flatMap((element) => [element.getAttribute("href"), element.getAttribute("data-urn")]).map(postKey).filter(Boolean);
  const [kind] = key.split(":");
  if (!numbers.includes(key) && numbers.some((other) => other.startsWith(`${kind}:`))) {
    return { problem: "The repost window shows another post than the approved one." };
  }
  const isThere = opening
    ? below.some((element) => isSameText(element.textContent, opening, false, showsNumber))
    : numbers.includes(key);
  return { problem: isThere ? null : "The repost window doesn't show the approved post below the text." };
}

/** Checks that the page shows the own words, and after them the author of the approved post. */
function readRepost(document, { author, text }) {
  const elements = Array.from((document.querySelector("main") || document.body).querySelectorAll("*"));
  const own = elements.find((element) => isSameText(element.textContent, text, true));
  if (!own) return { problem: "The page of the new repost doesn't show its text." };
  return {
    problem: elements.some((element) => comesBefore(own, element) && isAuthorName(element.textContent, author))
      ? null
      : "The page of the new repost doesn't show the approved author below the text.",
  };
}

const PAGE_JS = [
  plainText, comparable, isSameText, isAuthorName, labelOf, postKey, comesBefore, menuEntries,
  readSource, readMenu, markRepostEditor, readCard, readRepost,
].map(String).join("\n");

/** The approved post of a repost payload, or null for an ordinary post. */
function approvedRepost(payload) {
  const kind = payload.kind || "original";
  if (kind === "original") return null;
  if (kind !== "quote") throw { message: "On LinkedIn, only a repost with own words is supported. Nothing was posted." };
  const id = /^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:(?:activity|share|ugcPost):(\d+)\/$/.exec(payload.sourcePostUrl ?? "")?.[1];
  const { author, opening } = payload.sourcePost ?? {};
  if (!id || typeof author !== "string" || !plainText(author) || typeof opening !== "string") {
    throw { message: "A repost needs sourcePostUrl and sourcePost (author, opening) exactly as get_publish_job returns them. Nothing was posted." };
  }
  if (Array.isArray(payload.mediaPaths) && payload.mediaPaths.length > 0) {
    throw { message: "A repost can't have media of its own. Nothing was posted." };
  }
  return {
    id, url: payload.sourcePostUrl, key: postKey(payload.sourcePostUrl), author, opening,
    repostLabel: REPOST_LABEL, withThoughtsLabel: WITH_THOUGHTS_LABEL, opensMenu: OPENS_MENU,
  };
}

module.exports = { OPENS_MENU, PAGE_JS, WITH_THOUGHTS_LABEL, approvedRepost, comparable, isAuthorName, isSameText, postKey };
