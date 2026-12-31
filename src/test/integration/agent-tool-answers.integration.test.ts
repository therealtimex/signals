/**
 * The agent tools API over HTTP: who is refused, and which fields the most used tools answer with.
 *
 * It has a server of its own, from the same build as the shared one: a caller that isn't on
 * localhost gets 401 only while SIGNALS_AGENT_TOOL_TOKEN is set, and the shared server runs without
 * it. STORAGE_DIR points into the throwaway data dir, because finishing a run writes a brief into
 * RealTimeX's storage, which without it is the one in the user's home.
 */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertOwnServer,
  pickFreePort,
  readHealth,
  waitForBootMaintenance,
} from "../../../scripts/integration-global-setup.mjs";
import { killGroupOnExit, spawnInGroup, stopGroup } from "../../../scripts/lib/server-process-group.mjs";
import {
  completeWorkflowRunAnswer,
  createContactAnswer,
  getContactAnswer,
  queryContactsAnswer,
  queryWorkflowsAnswer,
  reusedContactAnswer,
  shapeProblems,
  startWorkflowAnswer,
  updateContactAnswer,
} from "@/test/agent-tool-answers";
import { clearHostEnv } from "@/test/test-isolation";
import { rawRequest } from "./http-client";
import { spawnSync } from "../../../scripts/lib/child-with-limit.mjs";

const NEXT_BIN = join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
const TOKEN = randomUUID();
const OTHER_HOST = { host: "signals.example.com" };

let server: ChildProcess | null = null;
let forgetExitHook: (() => void) | undefined;
let serverLog = "";
let baseUrl = "";
let dataDir = "";

function serverEnv(port: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  clearHostEnv(env);
  // An address set in the shell would get this run's completion event.
  delete env.SIGNALS_WEBHOOK_URL;
  return {
    ...env,
    NODE_ENV: "production",
    PORT: port,
    SIGNALS_AGENT_TOOL_TOKEN: TOKEN,
    SIGNALS_DATA_DIR: dataDir,
    SIGNALS_SCHEDULER_ENABLED: "0",
    STORAGE_DIR: join(dataDir, "realtimex-storage"),
  };
}

async function waitForHealth(maxMs = 90_000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (server && (server.exitCode !== null || server.signalCode !== null)) break;
    const health = await readHealth(baseUrl);
    if (health) return health;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The server did not become healthy at ${baseUrl}:\n${serverLog}`);
}

function send(path: string, headers: Record<string, string>, body?: unknown) {
  return rawRequest(new URL(path, baseUrl), {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Calls a tool from localhost, checks the envelope and returns the tool's own answer. */
async function call(tool: string, input: object) {
  const reply = await send("/api/agent-tools/invoke", {}, { tool, input });
  expect(reply.status, `${tool}: ${reply.text}`).toBe(200);
  const body = JSON.parse(reply.text);
  expect(body).toMatchObject({ success: true, tool, result: expect.any(Object) });
  return body.result;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "signals-agent-tool-answers-it-"));
  const port = await pickFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  const env = serverEnv(port);

  const migrate = spawnSync("npm", ["run", "db:migrate"], { env, encoding: "utf8" });
  if (migrate.status !== 0) throw new Error(`db:migrate failed:\n${migrate.stdout}\n${migrate.stderr}`);

  server = spawnInGroup(process.execPath, [NEXT_BIN, "start", "-p", port, "-H", "127.0.0.1"], {
    env,
    stdio: "pipe",
  }) as ChildProcess;
  forgetExitHook = killGroupOnExit(server);
  server.stdout?.on("data", (chunk) => (serverLog += String(chunk)));
  server.stderr?.on("data", (chunk) => (serverLog += String(chunk)));

  const health = await waitForHealth();
  assertOwnServer(health, dataDir, baseUrl);
  await waitForBootMaintenance(server, baseUrl, dataDir, health);
});

afterAll(async () => {
  if (server) await stopGroup(server);
  forgetExitHook?.();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

describe("agent tools for a caller that isn't on localhost", () => {
  const NAME = "Refused Caller Probe";
  const INVOKE = { tool: "create_contact", input: { name: NAME } };

  it.each([
    ["a wrong bearer token", { authorization: `Bearer ${randomUUID()}` }],
    ["the right token with one more character", { authorization: `Bearer ${TOKEN}x` }],
    ["the token without the word Bearer", { authorization: TOKEN }],
    ["no token", {}],
  ])("answers 401 to %s, for the list and for a call", async (_caller, headers: Record<string, string>) => {
    for (const reply of [
      await send("/api/agent-tools", { ...OTHER_HOST, ...headers }),
      await send("/api/agent-tools/invoke", { ...OTHER_HOST, ...headers }, INVOKE),
    ]) {
      expect(reply.status, reply.text).toBe(401);
      expect(JSON.parse(reply.text)).toEqual({ success: false, error: "Unauthorized", code: "UNAUTHORIZED" });
    }
    expect((await call("query_contacts", { name: NAME })).total).toBe(0);
  });

  it("serves the right token", async () => {
    const headers = { ...OTHER_HOST, authorization: `Bearer ${TOKEN}` };
    const list = await send("/api/agent-tools", headers);
    expect(list.status, list.text).toBe(200);
    const called = await send("/api/agent-tools/invoke", headers, { tool: "query_contacts", input: { name: NAME } });
    expect(called.status, called.text).toBe(200);
  });
});

describe("the answers of the most used agent tools", () => {
  const PERSON = {
    name: "Mai Answer Probe",
    email: "mai.probe@signals.test",
    company: "Answer Probe Ltd",
    title: "Head of Probes",
    platform: "x",
    platformUserId: "880011",
    platformHandle: "maianswerprobe",
    provenance: { kind: "self_declared", sourceUrl: "https://example.com/mai" },
  };
  const answers: Record<string, unknown> = {};
  let contactId = "";
  let runId = "";

  // One contact with an entry in every list that is checked field by field, and one run.
  beforeAll(async () => {
    const created = await call("create_contact", PERSON);
    contactId = created.id;
    answers.created = created;
    answers.reused = await call("create_contact", PERSON);
    answers.updated = await call("update_contact", { contactId, title: "Chief of Probes", tags: ["probe"] });

    const event = await call("upsert_event", { name: "Answer Probe Day", startsAt: 1_800_000_000 });
    await call("upsert_edge", {
      srcType: "contact", srcId: contactId, dstType: "event", dstId: event.id, edgeType: "registered_for",
    });
    answers.listed = await call("query_contacts", { contactId });
    answers.read = await call("get_contact", { contactId });

    const template = await send("/api/workflows/templates", {}, {
      name: "Answer probe", templateType: "prospecting", status: "active", config: "{}",
    });
    expect(template.status, template.text).toBe(201);
    const started = await call("start_workflow", { templateId: JSON.parse(template.text).id });
    runId = started.runId;
    answers.started = started;
    answers.completed = await call("complete_workflow_run", {
      runId, status: "completed", processedItems: 1, createdContactIds: [contactId], summary: "Probe finished",
    });
    answers.runs = await call("query_workflows", { runId });
  });

  it("create_contact", () => {
    expect(shapeProblems(createContactAnswer, answers.created)).toEqual([]);
    expect(answers.created).toMatchObject({
      name: PERSON.name, email: PERSON.email, company: PERSON.company, currentEmployment: { title: PERSON.title },
    });
  });

  it("create_contact, for someone who is already there", () => {
    expect(shapeProblems(reusedContactAnswer, answers.reused)).toEqual([]);
    expect(answers.reused).toMatchObject({ id: contactId });
  });

  it("update_contact", () => {
    expect(shapeProblems(updateContactAnswer, answers.updated)).toEqual([]);
    expect(answers.updated).toMatchObject({ id: contactId, title: "Chief of Probes" });
  });

  it("query_contacts", () => {
    expect(shapeProblems(queryContactsAnswer, answers.listed)).toEqual([]);
    expect(answers.listed).toMatchObject({
      total: 1,
      contacts: [{ id: contactId, title: "Chief of Probes", identities: [{ provenance: { kind: "self_declared" } }] }],
    });
  });

  it("get_contact", () => {
    expect(shapeProblems(getContactAnswer, answers.read)).toEqual([]);
    expect(answers.read).toMatchObject({
      id: contactId,
      channels: [{ value: PERSON.email }],
      employments: [{ orgName: PERSON.company, title: "Chief of Probes" }],
      identities: [{ handle: PERSON.platformHandle, provenance: { kind: "self_declared" } }],
      events: [{ name: "Answer Probe Day", roles: ["registered_for"] }],
      eventsTotal: 1,
    });
  });

  it("start_workflow", () => {
    // Without RealTimeX no agent can start, so the recorded run has failed already.
    expect(shapeProblems(startWorkflowAnswer, answers.started)).toEqual([]);
    expect(answers.started).toMatchObject({ status: "failed" });
  });

  it("complete_workflow_run", () => {
    expect(shapeProblems(completeWorkflowRunAnswer, answers.completed)).toEqual([]);
    expect(answers.completed).toMatchObject({
      runId, status: "completed", processedItems: 1, createdContactIds: [contactId], cohortSources: ["explicit"],
    });
  });

  it("query_workflows", () => {
    expect(shapeProblems(queryWorkflowsAnswer, answers.runs)).toEqual([]);
    expect(answers.runs).toMatchObject({ total: 1, runs: [{ id: runId, status: "completed" }] });
  });
});
