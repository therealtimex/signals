"use strict";

/**
 * The button that sends is pressed once. Right before that, the page gets a listener that counts the clicks on the
 * button; afterwards it is always taken away.
 *
 * The page functions run in the browser, so each one stands on its own.
 */
const { parseEvalJsonValue } = require("./parse-eval-json-array.cjs");

/** agent-browser 0.34.0 works on one click for up to 152 s, measured on a local page. After half as much again, the page takes the listener away itself. */
const WATCH_MS = 230_000;

/** Begins anew at each call. The selector is asked at the click, because X can draw the button again. */
function watchClicks({ css, limit }) {
  window.signalsClicks?.stop();
  if (!document.querySelector(css)) return false;
  const onClick = (event) => {
    if (!event.composedPath().some((part) => part.matches?.(css))) return;
    window.signalsClicks.count += 1;
    if (window.signalsClicks.count === 1) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  window.addEventListener("click", onClick, true);
  const timer = window.setTimeout(() => window.signalsClicks?.stop(), limit);
  window.signalsClicks = {
    count: 0,
    stop() {
      window.clearTimeout(timer);
      window.removeEventListener("click", onClick, true);
      delete window.signalsClicks;
    },
  };
  return true;
}

/** How many clicks the button got, or null without a listener. Takes the listener away, so that a person can use the button. */
function endWatch() {
  const count = window.signalsClicks?.count ?? null;
  window.signalsClicks?.stop();
  return count;
}

/** @param browser `runAb`, which returns `ok`, `stdout` and `combined`, and `sleep` of the script that uses it */
function clickOnce({ runAb, sleep }) {
  const ask = (pageFunction, input) => {
    try {
      const answer = runAb(["eval", `JSON.stringify((${pageFunction})(${JSON.stringify(input ?? null)}))`]);
      return answer.ok ? parseEvalJsonValue(answer.stdout) : null;
    } catch {
      return null;
    }
  };
  const release = () => ask(endWatch);
  /** The page needs a moment to send. */
  const giveTime = () => {
    try {
      sleep(2000);
    } catch {
      // The listener has to go all the same.
    }
  };

  return {
    /** `isClicked` is false only when the button got no click, so nothing was sent. `count` is null or missing when the page didn't say it. */
    click(css) {
      if (ask(watchClicks, { css, limit: WATCH_MS }) !== true) {
        release();
        return { isClicked: false, message: "Signals couldn't prepare the click on X's page." };
      }
      const answer = runAb(["click", css]);
      const isRefused = !answer.ok && /strict mode violation|intercepts pointer events|is covered by|element is disabled/i.test(answer.combined)
        && !/timeout|timed out/i.test(answer.combined);
      if (!isRefused) giveTime();
      const count = release();
      if (isRefused && count !== 0) giveTime();
      return { count, isClicked: answer.ok || count > 0 ? true : isRefused && count === 0 ? false : null, message: answer.combined || "agent-browser command failed" };
    },
  };
}

module.exports = { WATCH_MS, clickOnce, endWatch, watchClicks };
