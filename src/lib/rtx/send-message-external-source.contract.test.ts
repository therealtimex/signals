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
});

function checkPassiveBranch(service: string): void {
  const start = service.indexOf("if (skipTerminalDispatch) {");
  expect(start).toBeGreaterThan(-1);
  // The branch ends in its own return (the one naming the stored row), before
  // any dispatch code below it.
  const end = service.indexOf("messageRef", start);
  expect(end).toBeGreaterThan(start);
  const branch = service.slice(start, end);
  expect(branch).toContain('type: blockDelivery ? "responseData" : "status"');
  expect(branch).toContain("terminalDispatchAccepted: false");
  expect(branch).not.toMatch(/dispatchTerminal|streamChat|runAgent/);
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

  it("refuses a dispatch call after the branch's first messageRef", () => {
    const body = [
      PASSIVE_ROW,
      "    return {",
      "      terminalDispatchAccepted: false,",
      "      ...(chat?.id ? { messageRef: { chatId: chat.id } } : {}),",
      "      ...(await dispatchTerminalTurn()),",
      "    };",
    ].join("\n");
    expect(() => checkPassiveBranch(serviceWithBranch(body))).toThrow();
  });

  it("refuses a dispatch call under a name the old pattern did not list", () => {
    const body = [PASSIVE_ROW, "    await deliverToTerminalSession(chat);", PASSIVE_RETURN].join("\n");
    expect(() => checkPassiveBranch(serviceWithBranch(body))).toThrow();
  });
});
