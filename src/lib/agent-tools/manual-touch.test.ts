import { beforeEach, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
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
