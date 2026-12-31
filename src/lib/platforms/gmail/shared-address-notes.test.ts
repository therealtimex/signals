import { expect, it } from "vitest";
import { importResultMessage } from "@/app/dashboard/workflows/action-cards-utils";
import { sharedAddressNotes } from "@/lib/platforms/gmail/shared-address-notes";

it("names the skipped cards, and only the first three of many", () => {
  expect(sharedAddressNotes({ unclear: ["Bob Hill"] })).toBe("Skipped because more than one contact fits: Bob Hill.");
  expect(sharedAddressNotes({ unclear: ["A", "B", "C"] })).toBe("Skipped because more than one contact fits: A, B, C.");
  expect(sharedAddressNotes({ unclear: ["A", "B", "C", "D", "E"] })).toBe(
    "Skipped because more than one contact fits: A, B, C and 2 more.",
  );
});

it("says how many were added next to a contact with the same address", () => {
  expect(sharedAddressNotes({ unclear: ["Bob Hill"], addedWithKnownAddress: 2 })).toBe(
    "Skipped because more than one contact fits: Bob Hill. Added although another contact has the same email address: 2.",
  );
});

it("says how much mail a scan or sync didn't count", () => {
  expect(sharedAddressNotes({ uncountedMessages: 3 })).toBe(
    "Messages not counted for an address in them, because several contacts share it or none there has the name in the message: 3.",
  );
  expect(sharedAddressNotes({ uncountedContacts: 2 })).toBe(
    "Contacts whose mail was not counted, because another contact has the same email address: 2.",
  );
});

it("the import message is the same as before when there is nothing to say", () => {
  const counts = { fileName: "contacts.vcf", added: 1, updated: 2, skipped: 0, failed: 0 };
  expect(sharedAddressNotes({})).toBeUndefined();
  expect(importResultMessage(counts)).toBe("Imported contacts.vcf: 1 added, 2 updated, 0 skipped");
  expect(importResultMessage({ ...counts, addedWithKnownAddress: 1 })).toBe(
    "Imported contacts.vcf: 1 added, 2 updated, 0 skipped. Added although another contact has the same email address: 1.",
  );
});

it("says how many companies weren't stored, because they were rejected", () => {
  expect(importResultMessage({ fileName: "contacts.vcf", added: 0, updated: 1, skipped: 0, failed: 0, rejectedCompanies: 2 })).toBe(
    "Imported contacts.vcf: 0 added, 1 updated, 0 skipped. Companies not stored, because they were rejected for the contact: 2.",
  );
});
