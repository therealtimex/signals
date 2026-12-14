import { NextRequest } from "next/server";
import { expect, it } from "vitest";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { handleCreateContact, handleGetContact } from "@/lib/agent-tools/handlers";
import { resetCoreTables } from "@/test/db";

it.each(["handler", "REST"])("retains profile details through %s", async (mode) => {
  resetCoreTables();
  const input = {
    name: "Synthetic " + mode,
    channels: [{ channelType: "email" as const, value: "synthetic@example.com", isPrimary: true }],
    location: "Test City",
    avatarUrl: "https://example.com/synthetic.png",
  };
  let id: string;
  if (mode === "handler") {
    id = (await handleCreateContact(input)).id;
  } else {
    const response = await POST(new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ tool: "create_contact", input }),
    }));
    expect(response.status).toBe(200);
    id = (await response.json()).result.id;
  }
  expect(await handleGetContact({ contactId: id })).toMatchObject({
    identities: [],
    location: input.location,
    resolvedAvatarUrl: input.avatarUrl,
  });
});
