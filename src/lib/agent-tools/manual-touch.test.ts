import { beforeEach, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getContactById, createContact } from "@/lib/db/queries/contacts";
import { createContentItem } from "@/lib/db/queries/content";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { listInteractions } from "@/lib/db/queries/interactions";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { db } from "@/lib/db/client";
import { interactions } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { resetCoreTables } from "@/test/db";

beforeEach(() => { resetCoreTables(); });

const touch = { url: "https://example.org/posts/616", platform: "linkedin", direction: "outbound" };

it("logs a linked outbound connection request", async () => {
  const contact = createContact({ name: "Sender" });
  const input = { ...touch, contactId: contact.id, interactionType: "connection_request" };
  expect(await invokeAgentTool("log_interaction", input)).toMatchObject(input);
});

it("retrieves a linked manual comment by contact", async () => {
  const contact = createContact({ name: "Participant" });
  await invokeAgentTool("log_interaction", { ...touch, contactId: contact.id, interactionType: "comment" });
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly: true }))
    .toMatchObject({ interactions: [touch] });
});

it.each(["comment", "post", "message", "connection_request"])("records and finds a manual %s without fetching its link", async (interactionType) => {
  const contact = createContact({ name: "Manual Touch" });
  const fetch = vi.spyOn(globalThis, "fetch");
  try {
    const recorded = await invokeAgentTool("log_interaction", {
      ...touch, contactId: contact.id, interactionType, summary: "Already performed by hand",
    });
    expect(recorded).toMatchObject({ ...touch, contactId: contact.id, interactionType });
    expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly: true }))
      .toMatchObject({ total: 1, interactions: [{ ...touch, interactionType, summary: "Already performed by hand" }] });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it.each(["file:///tmp/post", "javascript:alert(1)", "ftp://example.org/post", "not a link"])("refuses non-http(s) link %s without recording", async (url) => {
  const contact = createContact({ name: "Invalid Link" });
  await expect(invokeAgentTool("log_interaction", {
    contactId: contact.id, interactionType: "comment", url,
  })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly: true }))
    .toMatchObject({ total: 0 });
});

it("normalizes URL syntax, retains query/fragment, and appends duplicate events", async () => {
  const contact = createContact({ name: "Duplicates" });
  const input = { ...touch, contactId: contact.id, interactionType: "comment", url: "HTTPS://EXAMPLE.ORG:443/a/../post?utm_source=test#reply" };
  const first = await invokeAgentTool("log_interaction", input) as { id: string };
  const second = await invokeAgentTool("log_interaction", input) as { id: string };
  expect(second.id).not.toBe(first.id);
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly: true }))
    .toMatchObject({ total: 2, interactions: [
      { url: "https://example.org/post?utm_source=test#reply" },
      { url: "https://example.org/post?utm_source=test#reply" },
    ] });
});

it("filters by contact, type, scope and page before returning rows and counts", async () => {
  const contact = createContact({ name: "Wanted" });
  const other = createContact({ name: "Other" });
  for (const [contactId, interactionType, scope, occurredAt] of [
    [contact.id, "comment", "shared", 1], [contact.id, "comment", "shared", 2],
    [contact.id, "message", "shared", 3], [contact.id, "comment", "local_only", 4],
    [other.id, "comment", "shared", 5],
  ] as const) {
    await invokeAgentTool("log_interaction", { ...touch, contactId, interactionType, scope, occurredAt });
  }
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, interactionType: "comment", page: 2, pageSize: 1 }))
    .toMatchObject({ total: 2, interactions: [{ occurredAt: 1 }] });
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly: true }))
    .toMatchObject({ total: 4, interactions: [{ occurredAt: 4 }, { occurredAt: 3 }, { occurredAt: 2 }, { occurredAt: 1 }] });
  await expect(invokeAgentTool("list_interactions", { contactId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(invokeAgentTool("list_interactions", { contactId: contact.id, pageSize: 101 })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

it("keeps old inputs accepted and typed URL authoritative over metadata", async () => {
  const contact = createContact({ name: "Compatibility" });
  const old = await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "note", metadata: { custom: 616 } }) as { id: string };
  expect(JSON.parse(db.select().from(interactions).where(eq(interactions.id, old.id)).get()!.metadata!)).toEqual({ custom: 616 });
  expect(await invokeAgentTool("log_interaction", {
    ...touch, contactId: contact.id, interactionType: "comment", metadata: { url: "https://wrong.example", custom: 616 },
  })).toMatchObject(touch);
});

it("does not achieve connect on a request and still guards run-tagged acceptance writes", async () => {
  const contact = createContact({ name: "Connect", platform: "linkedin", relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
  await invokeAgentTool("log_interaction", { ...touch, contactId: contact.id, interactionType: "connection_request" });
  expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
  const run = createWorkflowRun({ workflowType: "agent", status: "failed", trigger: "user" });
  await expect(invokeAgentTool("log_interaction", {
    ...touch, contactId: contact.id, interactionType: "connection_accepted", runId: run.id,
  })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(invokeAgentTool("log_interaction", {
    ...touch, contactId: contact.id, interactionType: "connection_accepted", runId: "missing",
  })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("in_progress");
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly: true })).toMatchObject({ total: 1 });
  await invokeAgentTool("log_interaction", { ...touch, contactId: contact.id, interactionType: "connection_accepted" });
  expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("achieved");
});

it("filters existing content by contact through query_content", async () => {
  const contact = createContact({ name: "Content Owner" });
  const other = createContact({ name: "Other Owner" });
  const item = createContentItem({ contactId: contact.id, contentType: "post", status: "published", body: "wanted" });
  createContentItem({ contactId: other.id, contentType: "post", status: "published", body: "other" });
  expect(await invokeAgentTool("query_content", { contactId: contact.id, status: "published" }))
    .toMatchObject({ total: 1, items: [{ id: item.id }] });
});


it.each([false, true])("excludes seen-post observations from interaction rows and counts (includeLocalOnly=%s)", async (includeLocalOnly) => {
  const contact = createContact({ name: "Real interactions only" });
  await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "comment", scope: "shared", occurredAt: 1 });
  await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "message", scope: "shared", occurredAt: 2 });
  logSeenPost({ contactId: contact.id, url: "https://example.org/shared-observation", excerpt: "Shared observed post", scope: "shared", seenAt: 3 });
  logSeenPost({ contactId: contact.id, url: "https://example.org/private-observation", excerpt: "Private observed post", scope: "local_only", seenAt: 4 });
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly }))
    .toMatchObject({ total: 2, interactions: [{ interactionType: "message" }, { interactionType: "comment" }] });
  expect(await invokeAgentTool("list_interactions", { contactId: contact.id, includeLocalOnly, page: 2, pageSize: 1 }))
    .toMatchObject({ total: 2, interactions: [{ interactionType: "comment" }] });
});

it("keeps seen-post rows excluded even from an explicit database-reader type filter", () => {
  const contact = createContact({ name: "Observed content is not a touch" });
  logSeenPost({ contactId: contact.id, url: "https://example.org/observation", excerpt: "Observed post", scope: "shared" });
  expect(listInteractions({ contactId: contact.id, interactionType: "post_seen", includeLocalOnly: true }))
    .toEqual({ total: 0, interactions: [] });
});

it("continues to reject an explicit post_seen agent-tool filter", async () => {
  const contact = createContact({ name: "Separate seen-post contract" });
  await expect(invokeAgentTool("list_interactions", { contactId: contact.id, interactionType: "post_seen" }))
    .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

it.each(["   ", "\t\n"])("rejects a whitespace-only interaction-query contact ID %j", async (contactId) => {
  await expect(invokeAgentTool("list_interactions", { contactId }))
    .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

it("trims surrounding whitespace from an interaction-query contact ID", async () => {
  const contact = createContact({ name: "Padded contact identifier" });
  await invokeAgentTool("log_interaction", { contactId: contact.id, interactionType: "comment", scope: "shared" });
  expect(await invokeAgentTool("list_interactions", { contactId: `  ${contact.id}\t` }))
    .toMatchObject({ total: 1, interactions: [{ contactId: contact.id, interactionType: "comment" }] });
});


it.each(["   ", "\t\n"])("rejects a whitespace-only content-query contact ID %j", async (contactId) => {
  await expect(invokeAgentTool("query_content", { contactId }))
    .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

it("trims the optional content contact filter while preserving an omitted filter", async () => {
  const contact = createContact({ name: "Padded content owner" });
  const other = createContact({ name: "Other content owner" });
  const wanted = createContentItem({ contactId: contact.id, contentType: "post", status: "published", body: "wanted" });
  createContentItem({ contactId: other.id, contentType: "post", status: "published", body: "other" });
  expect(await invokeAgentTool("query_content", { contactId: `  ${contact.id}\t`, status: "published" }))
    .toMatchObject({ total: 1, items: [{ id: wanted.id }] });
  expect(await invokeAgentTool("query_content", { status: "published" }))
    .toMatchObject({ total: 2 });
});
