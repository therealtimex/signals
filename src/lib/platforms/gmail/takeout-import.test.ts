import { beforeEach, describe, expect, it } from "vitest";
import { findContactByChannel } from "@/lib/db/queries/contact-channels";
import { getContactDtoById } from "@/lib/db/queries/contact-read-model";
import { listContactEmployments, resolveContactCareerSummary } from "@/lib/db/queries/contact-employments";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import type { TakeoutContactRow } from "@/lib/platforms/gmail/takeout-parse";
import { resetCoreTables } from "@/test/db";

const EMAIL = "takeout.person@example.com";

function row(overrides: Partial<TakeoutContactRow> = {}): TakeoutContactRow {
  return {
    resourceId: "people/c1",
    firstName: "Takeout",
    lastName: "Person",
    displayName: "Takeout Person",
    email: EMAIL,
    phone: null,
    company: "Acme",
    title: "CTO",
    location: null,
    notes: null,
    ...overrides,
  };
}

function employments(): Array<{ isCurrent: boolean; title: string | null }> {
  const contact = findContactByChannel("email", EMAIL);
  expect(contact).toBeDefined();
  return listContactEmployments(contact!.id).map((e) => ({ isCurrent: e.isCurrent, title: e.title }));
}

describe("a Takeout re-import keeps the current employment when the row has no title or company (#584)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  for (const path of [
    { name: "matched by its Takeout resource", resourceId: "people/c1" },
    { name: "matched by email", resourceId: "people/c1-again" },
  ]) {
    it(`${path.name}: an empty title cell leaves the title, a new one replaces it`, () => {
      expect(importTakeoutContacts([row()]).errors).toEqual([]);
      expect(employments()).toEqual([{ isCurrent: true, title: "CTO" }]);

      // Takeout parses an empty title cell as null; that is no title, not "clear it".
      const again = importTakeoutContacts([row({ resourceId: path.resourceId, title: null })]);
      expect(again).toMatchObject({ updated: 1, errors: [] });
      expect(employments()).toEqual([{ isCurrent: true, title: "CTO" }]);

      importTakeoutContacts([row({ resourceId: path.resourceId, title: "VP Engineering" })]);
      expect(employments()).toEqual([{ isCurrent: true, title: "VP Engineering" }]);
    });
  }

  for (const path of [
    { name: "matched by its Takeout resource", resourceId: "people/c1" },
    { name: "matched by email", resourceId: "people/c1-again" },
  ]) {
    it(`${path.name}: an empty company cell keeps the current employer`, () => {
      expect(importTakeoutContacts([row()]).errors).toEqual([]);
      expect(employments()).toEqual([{ isCurrent: true, title: "CTO" }]);

      // Takeout parses an empty company cell as null; that is no company, not "end the job".
      const again = importTakeoutContacts([row({ resourceId: path.resourceId, company: null, title: null })]);
      expect(again).toMatchObject({ updated: 1, errors: [] });
      expect(employments()).toEqual([{ isCurrent: true, title: "CTO" }]);
      const contact = findContactByChannel("email", EMAIL);
      expect(resolveContactCareerSummary(contact!.id)).toEqual({ company: "Acme", title: "CTO" });
    });
  }
});

it("keeps imported Takeout notes and location out of the contact profile fallback", () => {
  resetCoreTables();
  const result = importTakeoutContacts([row({ location: "Test City", notes: "Synthetic note" })]);
  expect(result.errors).toEqual([]);
  const contact = findContactByChannel("email", EMAIL)!;
  const dto = getContactDtoById(contact.id)!;
  expect(JSON.parse(dto.metadata ?? "{}")).not.toHaveProperty("contactProfile");
  expect(dto).toMatchObject({ location: null, bio: null });
});
