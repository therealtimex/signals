import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH, PUT } from "@/app/api/contacts/[id]/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { sqlite } from "@/lib/db/client";
import { RELATIONSHIP_GOAL_STATUS_ENUM } from "@/lib/relationship-goals";
import { resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;
const START = 1_800_000_000;
let now = START;

const call = (tool: string, input: Row) => invokeAgentTool(tool, input) as Promise<Row>;
const update = (contactId: string, input: Row) => call("update_contact", { contactId, ...input });
/** Goal, status and the date of their last change, as they are stored. */
const goalOf = (id: string) => sqlite.prepare(
  "SELECT relationship_goal AS goal, relationship_goal_status AS status, relationship_goal_updated_at AS at FROM contacts WHERE id = ?",
).get(id);

/** A contact whose goal `connect` got this status at START; the next write comes a minute later. */
async function person(status: string | null): Promise<string> {
  const id = (await call("create_contact", { name: "Lee Probe", relationshipGoal: "connect" })).id as string;
  sqlite.prepare("UPDATE contacts SET relationship_goal_status = ?, relationship_goal_updated_at = ? WHERE id = ?").run(status, START, id);
  now = START + 60;
  return id;
}

beforeEach(() => {
  resetCoreTables();
  now = START;
  vi.spyOn(Date, "now").mockImplementation(() => now * 1_000);
});
afterEach(() => vi.restoreAllMocks());

describe("a relationship goal that changes to another one (#810)", () => {
  it.each([...RELATIONSHIP_GOAL_STATUS_ENUM, null])("starts from the beginning after the status %s", async (status) => {
    const id = await person(status);

    const answer = await update(id, { relationshipGoal: "follow_back" });

    expect(answer).toMatchObject({ relationshipGoal: "follow_back", relationshipGoalStatus: "not_started" });
    expect(goalOf(id)).toEqual({ goal: "follow_back", status: "not_started", at: START + 60 });
    expect(await call("query_contacts", { relationshipGoalStatus: "not_started" })).toMatchObject({ total: 1 });
  });

  it("starts again on the way back", async () => {
    const id = await person("achieved");
    await update(id, { relationshipGoal: "follow_back" });
    now += 60;
    await update(id, { relationshipGoal: "connect" });
    expect(goalOf(id)).toEqual({ goal: "connect", status: "not_started", at: START + 120 });
  });

  it.each(RELATIONSHIP_GOAL_STATUS_ENUM)("gets the status %s when that is sent with it", async (status) => {
    const id = await person("achieved");
    await update(id, { relationshipGoal: "follow_back", relationshipGoalStatus: status });
    expect(goalOf(id)).toEqual({ goal: "follow_back", status, at: START + 60 });
  });

  it("starts from the beginning when the status sent with it is null", async () => {
    const id = await person("achieved");
    await update(id, { relationshipGoal: "follow_back", relationshipGoalStatus: null });
    expect(goalOf(id)).toEqual({ goal: "follow_back", status: "not_started", at: START + 60 });
  });
});

describe("a relationship goal that stays", () => {
  it.each(RELATIONSHIP_GOAL_STATUS_ENUM)("keeps the status %s and its date when it is sent again", async (status) => {
    const id = await person(status);
    await update(id, { relationshipGoal: "connect" });
    expect(goalOf(id)).toEqual({ goal: "connect", status, at: START });
  });

  it("keeps both when other fields change", async () => {
    const id = await person("achieved");
    await update(id, { funnelStage: "engaged" });
    expect(goalOf(id)).toEqual({ goal: "connect", status: "achieved", at: START });
  });
});

it("a relationship goal that is removed takes its status along, and the next one starts from the beginning", async () => {
  const id = await person("achieved");
  await update(id, { relationshipGoal: null });
  expect(goalOf(id)).toEqual({ goal: null, status: null, at: START + 60 });
  now += 60;
  await update(id, { relationshipGoal: "connect" });
  expect(goalOf(id)).toEqual({ goal: "connect", status: "not_started", at: START + 120 });
});

describe("the dashboard's route", () => {
  const send = (handler: typeof PUT, id: string, body: Row) => handler(
    new NextRequest(`http://localhost/api/contacts/${id}`, { method: "PUT", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );

  it.each([["PUT", PUT], ["PATCH", PATCH]] as const)("%s follows the same rule", async (_name, handler) => {
    const id = await person("achieved");
    expect((await send(handler, id, { name: "Lee Probe", relationshipGoal: "connect" })).status).toBe(200);
    expect(goalOf(id)).toEqual({ goal: "connect", status: "achieved", at: START });
    expect((await send(handler, id, { relationshipGoal: "follow_back" })).status).toBe(200);
    expect(goalOf(id)).toEqual({ goal: "follow_back", status: "not_started", at: START + 60 });
  });

  it.each([" connect ", "Connect"])("refuses the goal %o, so another spelling is no change", async (goal) => {
    const id = await person("achieved");
    expect((await send(PUT, id, { relationshipGoal: goal })).status).toBe(400);
    expect(goalOf(id)).toEqual({ goal: "connect", status: "achieved", at: START });
  });
});
