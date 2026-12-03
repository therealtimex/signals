import { beforeEach, describe, expect, it } from "vitest";
import { getContactById } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";
import { createDispatchContact } from "@/test/dispatch-goal-fixture";

// #609 review: the fixture's identity id must not depend on how the name slugs.
describe("createDispatchContact", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("creates distinct contacts for names that slug the same", () => {
    const first = createDispatchContact("Lee Probe");
    const second = createDispatchContact("lee  PROBE");

    const identities = [first, second].map((contact) => getContactById(contact.id)!.identities[0]!);
    expect(identities.map((identity) => identity.platformHandle)).toEqual(["lee-probe", "lee-probe"]);
    expect(new Set(identities.map((identity) => identity.platformUserId)).size).toBe(2);
  });

  it("gives a name with no Latin letters or digits a handle", () => {
    const contact = createDispatchContact("李雷");

    const identity = getContactById(contact.id)!.identities[0]!;
    expect(identity.platformHandle).toMatch(/^contact-\d+$/);
    expect(identity.platformUrl).toBe(`https://www.linkedin.com/in/${identity.platformHandle}`);
  });
});
