import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { GET, PUT } from "@/app/api/contacts/[id]/relationship/route";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { contacts } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("contact relationship route", () => {
  let id: string;
  const call = { params: () => ({ params: Promise.resolve({ id }) }), url: "http://localhost/api/contacts/c/relationship" };

  async function save(body: Record<string, unknown>) {
    const response = await PUT(
      new NextRequest(call.url, { method: "PUT", body: JSON.stringify(body) }),
      call.params(),
    );
    expect(response.status).toBe(200);
    return (await response.json()).relationship;
  }
  const read = async () => (await (await GET(new NextRequest(call.url), call.params())).json()).relationship;

  beforeEach(() => {
    resetCoreTables();
    const owner = createContact({ name: "Owner" });
    db.update(contacts).set({ isSelf: true }).where(eq(contacts.id, owner.id)).run();
    id = createContact({ name: "Subject" }).id;
  });

  it("removes a note that is saved as empty", async () => {
    await save({ stage: "close", warmth: 72, notes: "Met at the fair" });
    expect(await save({ notes: null })).toMatchObject({ stage: "close", warmth: 72, notes: null });
    expect(await read()).toMatchObject({ stage: "close", warmth: 72, notes: null });
  });

  it("saves one field without the others, so a removed note stays removed", async () => {
    await save({ stage: "warm", warmth: 10, notes: "Met at the fair" });
    await save({ notes: null });
    // The two saves that a page still open with the old values sends.
    await save({ stage: "close" });
    await save({ warmth: 0 });
    expect(await read()).toMatchObject({ stage: "close", warmth: 0, notes: null });
  });
});
