import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import externalSourceForbidden from "./host-fixtures/send-message-external-source-forbidden.json";

/**
 * Pin `appendRtxThreadMessage`'s assumptions to RealTimeX's own source (#646).
 *
 * Signals posted status notes with `externalSource`, and RealTimeX refuses that field
 * from every CLI and Local App caller, so every note failed. The unit test replays
 * the refusal from a fixture; this probe checks the fixture and the two host rules
 * the fix depends on still hold:
 *  - without `externalSource` the host fills in its own CLI provenance and accepts;
 *  - `skipTerminalDispatch` stores a passive "status" row and returns before any
 *    agent or LLM dispatch, so a note never starts a turn.
 *
 * Loading the handler needs the desktop database, so this reads the source text.
 * It skips without a realtimex-ai-app checkout and fails when `RTX_APP_REPO` is set
 * but unusable. Run it with `npm run contract`.
 */
const THREADS_REL = "server/endpoints/cli/threads.js";
const SERVICE_REL = "server/utils/channels/ExternalConversationService.js";

function resolveAppRepo(): { path: string | null; explicit: boolean } {
  const explicit = process.env.RTX_APP_REPO?.trim();
  if (explicit) return { path: resolve(explicit), explicit: true };

  for (const candidate of [
    resolve(process.cwd(), "../realtimex-ai-app"),
    resolve(process.cwd(), "../../rtgit/realtimex-ai-app"),
    resolve(process.cwd(), "../../realtimex-ai-app"),
  ]) {
    if (existsSync(join(candidate, THREADS_REL))) {
      return { path: candidate, explicit: false };
    }
  }
  return { path: null, explicit: false };
}

const { path: appRepo, explicit } = resolveAppRepo();
const usable = Boolean(
  appRepo &&
    existsSync(join(appRepo, THREADS_REL)) &&
    existsSync(join(appRepo, SERVICE_REL)),
);

describe("RealTimeX send-message contract for Signals status notes", () => {
  it.runIf(explicit && !usable)("rejects an unusable RTX_APP_REPO", () => {
    expect.fail(`RTX_APP_REPO=${appRepo} has no ${THREADS_REL} or ${SERVICE_REL}`);
  });

  it.runIf(usable)("refuses externalSource from CLI callers with the fixture's text", () => {
    const threads = readFileSync(join(appRepo!, THREADS_REL), "utf8");
    expect(threads).toContain(JSON.stringify(externalSourceForbidden.error));
    expect(threads).toContain(JSON.stringify(externalSourceForbidden.code));
  });

  it.runIf(usable)("accepts a body without externalSource and supplies CLI provenance", () => {
    const threads = readFileSync(join(appRepo!, THREADS_REL), "utf8");
    expect(threads).toMatch(
      /if \(body\.externalSource === undefined\) \{\s*return \{ externalSource: parseCliExternalSource\(\) \};/,
    );
  });

  it.runIf(usable)("stores skipTerminalDispatch messages as a passive status row", () => {
    const threads = readFileSync(join(appRepo!, THREADS_REL), "utf8");
    expect(threads).toContain("const skipTerminalDispatch = body.skipTerminalDispatch === true;");

    const service = readFileSync(join(appRepo!, SERVICE_REL), "utf8");
    checkPassiveBranch(service);
  });

  it.runIf(usable)("would catch a dispatch call added after the branch's first messageRef", () => {
    const service = readFileSync(join(appRepo!, SERVICE_REL), "utf8");
    const ref = service.indexOf("messageRef", service.indexOf(BRANCH_MARKER));
    const lineEnd = service.indexOf("\n", ref) + 1;
    const mutated = `${service.slice(0, lineEnd)}...(await dispatchTerminalTurn()),\n${service.slice(lineEnd)}`;
    expect(() => checkPassiveBranch(mutated)).toThrow(/not known to be passive/);
  });
});

const BRANCH_MARKER = "if (skipTerminalDispatch) {";

/**
 * Every call the passive branch may make, each read in RealTimeX's source and found
 * to store, read or broadcast a chat row without starting an agent or terminal turn.
 * A call missing from this list fails the probe: read what it does, then add it here
 * only if it cannot dispatch.
 */
const PASSIVE_BRANCH_CALLS = new Set([
  "Array.isArray",
  "Boolean",
  "Date",
  ".toISOString",
  "JSON.stringify",
  "channelTurnId.trim",
  "channelTurnId.startsWith",
  "console.warn",
  "isAgentNotDeliveredReason",
  "storedAgentDelivery",
  "WorkspaceChats.findByUuid",
  "WorkspaceChats.findInThreadByUuid",
  "WorkspaceChats.new",
  "onError",
  // Live websocket updates for the stored row.
  "broadcast",
  "broadcastUserTurn",
]);

const REGEX_AFTER_WORDS = new Set([
  "return", "typeof", "instanceof", "case", "do", "else", "in", "of", "new",
  "delete", "void", "throw", "yield", "await",
]);

/**
 * Blank out comment, string, template-text and regex-literal characters (newlines are
 * kept), so braces and call names are read from code only. Throws when the braces or
 * template literals do not balance, which means this lexer misread the file.
 */
function maskNonCode(src: string): string {
  const out = src.split("");
  const n = src.length;
  const blank = (k: number) => {
    if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  };
  const templateDepths: number[] = [];
  let depth = 0;
  let last = ""; // last code token: one punctuator, or "w:<word>", or "lit"
  let i = 0;

  const readTemplateText = () => {
    while (i < n) {
      const c = src[i];
      if (c === "\\") {
        blank(i);
        blank(i + 1);
        i += 2;
      } else if (c === "`") {
        i += 1;
        last = "lit";
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2;
        depth += 1;
        templateDepths.push(depth);
        last = "{";
        return;
      } else {
        blank(i);
        i += 1;
      }
    }
    throw new Error("unterminated template literal");
  };

  const regexAllowed = () =>
    last === "" ||
    (last.length === 1 && "(,=:[!&|?{};+-*%<>~^".includes(last)) ||
    (last.startsWith("w:") && REGEX_AFTER_WORDS.has(last.slice(2)));

  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      while (i < n && src[i] !== "\n") blank(i++);
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated block comment");
      while (i < end + 2) blank(i++);
    } else if (c === "'" || c === '"') {
      i += 1;
      while (src[i] !== c) {
        if (i >= n || src[i] === "\n") throw new Error("unterminated string");
        if (src[i] === "\\") blank(i++);
        blank(i++);
      }
      i += 1;
      last = "lit";
    } else if (c === "`") {
      i += 1;
      readTemplateText();
    } else if (c === "/" && regexAllowed()) {
      i += 1;
      let inClass = false;
      while (inClass || src[i] !== "/") {
        if (i >= n || src[i] === "\n") throw new Error("unterminated regex literal");
        if (src[i] === "\\") blank(i++);
        else if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        blank(i++);
      }
      i += 1;
      while (i < n && /[a-z]/i.test(src[i])) i += 1;
      last = "lit";
    } else if (/[\w$]/.test(c)) {
      const start = i;
      while (i < n && /[\w$]/.test(src[i])) i += 1;
      last = `w:${src.slice(start, i)}`;
    } else if (/\s/.test(c)) {
      i += 1;
    } else if (c === "}" && templateDepths.at(-1) === depth) {
      templateDepths.pop();
      depth -= 1;
      i += 1;
      readTemplateText();
    } else {
      if (c === "{") depth += 1;
      if (c === "}") depth -= 1;
      if (depth < 0) throw new Error(`unbalanced "}" at offset ${i}`);
      last = c;
      i += 1;
    }
  }
  if (depth !== 0 || templateDepths.length) throw new Error("unbalanced braces at end of file");
  return out.join("");
}

/** The index of the bracket that closes the one at `open`, in masked code. */
function matchingClose(masked: string, open: number): number {
  const pairs: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
  const stack: string[] = [];
  for (let k = open; k < masked.length; k += 1) {
    const c = masked[k];
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === "}" || c === ")" || c === "]") {
      if (stack.pop() !== c) throw new Error(`mismatched "${c}" at offset ${k}`);
      if (stack.length === 0) return k;
    }
  }
  throw new Error(`no match for the bracket at offset ${open}`);
}

/** Every function the masked code calls, constructs or tags, as written. */
function calleesIn(masked: string): string[] {
  const code = masked.replace(/\?\.\(/g, "(").replace(/\?\.(?=\s*[A-Za-z_$])/g, ".");
  const keywords = new Set([
    "if", "for", "while", "switch", "catch", "return", "typeof", "void", "delete", "in",
    "of", "new", "await", "yield", "throw", "case", "do", "else", "function",
  ]);
  const callees: string[] = [];
  const named = /(?<![\w$])(\.\s*)?([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*[(`]/g;
  for (const m of code.matchAll(named)) {
    const name = `${m[1] ? "." : ""}${m[2].replace(/\s+/g, "")}`;
    if (!keywords.has(name)) callees.push(name);
  }
  for (const m of code.matchAll(/(?<![\w$])new\s+([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)/g)) {
    callees.push(m[1].replace(/\s+/g, ""));
  }
  // A call on a computed or returned value: obj["x"](), f()(), (0, f)().
  if (/[)\]]\s*[(`]/.test(code)) callees.push("<computed call>");
  return [...new Set(callees)];
}

/** Split a masked object literal into its own members, skipping nested expressions. */
function objectMembers(maskedObject: string): string[] {
  const members: string[] = [];
  let start = 1;
  for (let k = 1; k < maskedObject.length - 1; k += 1) {
    if ("{([".includes(maskedObject[k])) k = matchingClose(maskedObject, k);
    else if (maskedObject[k] === ",") {
      members.push(maskedObject.slice(start, k).trim());
      start = k + 1;
    }
  }
  members.push(maskedObject.slice(start, -1).trim());
  return members.filter(Boolean);
}

function checkPassiveBranch(service: string): void {
  const masked = maskNonCode(service);
  const starts = [...masked.matchAll(/if\s*\(\s*skipTerminalDispatch\s*\)\s*\{/g)];
  expect(starts.map((m) => m[0]), `exactly one "${BRANCH_MARKER}" in code`).toHaveLength(1);
  const open = starts[0].index! + starts[0][0].length - 1;
  const close = matchingClose(masked, open);
  const body = masked.slice(open + 1, close);

  // The block ends in its own return: no statement falls through to the dispatch below.
  let lastReturn = -1;
  let level = 0;
  for (let k = 0; k < body.length; k += 1) {
    const c = body[k];
    if ("{([".includes(c)) level += 1;
    else if ("})]".includes(c)) level -= 1;
    else if (level === 0) {
      const word = /(?<![\w$])return(?![\w$])/y;
      word.lastIndex = k;
      if (word.test(body)) lastReturn = k;
    }
  }
  expect(lastReturn, "the branch has a top-level return").toBeGreaterThan(-1);
  // The final return starts its own statement: no `if (x) return` or `else return`
  // leaves a path that falls through to the dispatch below the block.
  const beforeReturn = body.slice(0, lastReturn).trimEnd();
  expect(beforeReturn === "" || /[;}]$/.test(beforeReturn), "the branch's final return is unconditional").toBe(true);
  let end = lastReturn;
  for (level = 0; end < body.length; end += 1) {
    const c = body[end];
    if ("{([".includes(c)) level += 1;
    else if ("})]".includes(c)) level -= 1;
    else if (c === ";" && level === 0) break;
  }
  expect(body.slice(end + 1).trim(), "nothing follows the branch's final return").toBe("");

  const original = service.slice(open + 1, close);
  // Locate the conditional in code, then inspect its actual string literal values.
  const statusTypeInCode = [...body.matchAll(/\btype: blockDelivery \?/g)].some((m) =>
    original.startsWith('type: blockDelivery ? "responseData" : "status"', m.index),
  );
  expect(statusTypeInCode, "the passive status row type is code").toBe(true);

  const returned = body.slice(lastReturn + "return".length, end).trim();
  expect(returned[0], "the final return is an object literal").toBe("{");
  const returnedClose = matchingClose(returned, 0);
  expect(returned.slice(returnedClose + 1).trim(), "nothing follows the returned object").toBe("");
  const acceptanceFields = objectMembers(returned).filter((member) => /^terminalDispatchAccepted\s*:/.test(member));
  expect(acceptanceFields, "the returned object's own acceptance flag is literal false").toEqual([
    expect.stringMatching(/^terminalDispatchAccepted\s*:\s*false\b\s*$/),
  ]);
  // No other member can set the flag again: a later spread or computed key would override it.
  const returnedSource = original.slice(lastReturn, end);
  expect(returnedSource.match(/terminalDispatchAccepted/g), "the acceptance flag is named once in the return").toHaveLength(1);

  const unknown = calleesIn(body).filter((name) => !PASSIVE_BRANCH_CALLS.has(name));
  expect(unknown, "calls in the skipTerminalDispatch branch not known to be passive").toEqual([]);
}

/** A minimal service whose skipTerminalDispatch branch is `branchBody`, followed by dispatch code. */
function serviceWithBranch(branchBody: string, after = "  return dispatchTerminalTurn();\n"): string {
  return [
    "async function sendMessage({ skipTerminalDispatch, blockDelivery }) {",
    "  if (skipTerminalDispatch) {",
    branchBody,
    "  }",
    after,
    "}",
    "",
  ].join("\n");
}

const PASSIVE_ROW = [
  "    const { chat } = await WorkspaceChats.new({",
  '      response: { text: "", type: blockDelivery ? "responseData" : "status" },',
  "    });",
].join("\n");

const PASSIVE_RETURN = [
  "    return {",
  "      terminalDispatchAccepted: false,",
  "      ...(chat?.id ? { messageRef: { chatId: chat.id } } : {}),",
  "    };",
].join("\n");

// Fixtures for the probe itself (#665). They need no realtimex-ai-app checkout.
describe("skipTerminalDispatch branch check", () => {
  it("accepts a branch that stores a status row and returns", () => {
    expect(() => checkPassiveBranch(serviceWithBranch(`${PASSIVE_ROW}\n${PASSIVE_RETURN}`))).not.toThrow();
  });

  const rowWithoutStatusType = PASSIVE_ROW.replace(
    'type: blockDelivery ? "responseData" : "status"', 'type: "assistant"',
  );
  it.each([
    { kind: "acceptance flag only in a comment", body: [
      PASSIVE_ROW, "    return { /* terminalDispatchAccepted: false */ terminalDispatchAccepted: true };",
    ] },
    { kind: "acceptance flag only in a string", body: [
      PASSIVE_ROW, '    return { note: "terminalDispatchAccepted: false" };',
    ] },
    { kind: "status row type only in a comment", body: [
      rowWithoutStatusType, '    // type: blockDelivery ? "responseData" : "status"', PASSIVE_RETURN,
    ] },
    { kind: "status row type only in a string", body: [
      rowWithoutStatusType, "    console.warn('type: blockDelivery ? \"responseData\" : \"status\"');", PASSIVE_RETURN,
    ] },
    { kind: "acceptance flag only in a nested object", body: [
      PASSIVE_ROW, "    return { terminalDispatchAccepted: true, meta: { terminalDispatchAccepted: false } };",
    ] },
    { kind: "falseish instead of the false literal", body: [
      PASSIVE_ROW, "    return { terminalDispatchAccepted: falseish };",
    ] },
    { kind: "acceptance flag overridden by a later spread", body: [
      PASSIVE_ROW, "    return { terminalDispatchAccepted: false, ...(chat ? { terminalDispatchAccepted: true } : {}) };",
    ] },
    { kind: "acceptance flag overridden by a computed key", body: [
      PASSIVE_ROW, '    return { terminalDispatchAccepted: false, ["terminalDispatchAccepted"]: true };',
    ] },
  ])("refuses $kind", ({ body }) => {
    expect(() => checkPassiveBranch(serviceWithBranch(body.join("\n")))).toThrow();
  });

  it("refuses a dispatch call after the branch's first messageRef", () => {
    const body = [
      PASSIVE_ROW,
      "    return {",
      "      terminalDispatchAccepted: false,",
      "      ...(chat?.id ? { messageRef: { chatId: chat.id } } : {}),",
      "      ...(await dispatchTerminalTurn()),",
      "    };",
    ].join("\n");
    expect(() => checkPassiveBranch(serviceWithBranch(body))).toThrow(/not known to be passive/);
  });

  it("refuses a dispatch call under a name the old pattern did not list", () => {
    const body = [PASSIVE_ROW, "    await deliverToTerminalSession(chat);", PASSIVE_RETURN].join("\n");
    expect(() => checkPassiveBranch(serviceWithBranch(body))).toThrow(/not known to be passive/);
  });

  it("refuses a dispatch call nested in an inner block or a template expression", () => {
    const nested = [PASSIVE_ROW, "    if (chat) { const t = `${await queueTurn(chat)}`; }", PASSIVE_RETURN];
    expect(() => checkPassiveBranch(serviceWithBranch(nested.join("\n")))).toThrow(/not known to be passive/);
  });

  it("refuses a method or computed call that is not on the passive list", () => {
    const method = [PASSIVE_ROW, "    await TerminalRail.enqueue(chat);", PASSIVE_RETURN];
    expect(() => checkPassiveBranch(serviceWithBranch(method.join("\n")))).toThrow(/not known to be passive/);
    const computed = [PASSIVE_ROW, '    await rails["dispatch"](chat);', PASSIVE_RETURN];
    expect(() => checkPassiveBranch(serviceWithBranch(computed.join("\n")))).toThrow(/not known to be passive/);
  });

  it("refuses a branch that falls through instead of returning", () => {
    const body = [PASSIVE_ROW, "    const result = { terminalDispatchAccepted: false };"].join("\n");
    expect(() => checkPassiveBranch(serviceWithBranch(body))).toThrow(/final return|top-level return/);
    const ifReturn = [PASSIVE_ROW, "    if (chat) return { terminalDispatchAccepted: false };"].join("\n");
    expect(() => checkPassiveBranch(serviceWithBranch(ifReturn))).toThrow(
      /final return|top-level return|unconditional/,
    );
    const elseReturn = [
      PASSIVE_ROW,
      "    if (chat) { console.warn('x'); } else return { terminalDispatchAccepted: false };",
    ].join("\n");
    expect(() => checkPassiveBranch(serviceWithBranch(elseReturn))).toThrow(
      /final return|top-level return|unconditional/,
    );
  });

  it("ignores dispatch code after the branch and names in comments or strings", () => {
    const body = [
      PASSIVE_ROW,
      "    // dispatchTerminalTurn() never runs here; see the code below the branch.",
      '    console.warn("not calling streamChat({ x }) for a status note");',
      PASSIVE_RETURN,
    ].join("\n");
    const after = "  const r = await dispatchTerminalTurn();\n  return { ...r, regex: /[{(]/g };\n";
    expect(() => checkPassiveBranch(serviceWithBranch(body, after))).not.toThrow();
  });

  it("refuses source whose skipTerminalDispatch branch is missing or ambiguous", () => {
    expect(() => checkPassiveBranch("// if (skipTerminalDispatch) {\n")).toThrow();
    const twice = serviceWithBranch(`${PASSIVE_ROW}\n${PASSIVE_RETURN}`);
    expect(() => checkPassiveBranch(twice + twice)).toThrow();
  });
});
