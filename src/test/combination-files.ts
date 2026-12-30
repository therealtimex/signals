/**
 * Tests that try very many combinations of names and addresses against a real database. They took
 * more than half of the unit tests' time, so they have a Vitest project of their own, `combinations`:
 * it runs without coverage and isn't repeated in other time zones (setup-no-local-time.ts refuses
 * local time, with the limits named in refuse-local-time.ts). `unit` leaves out these files;
 * test-projects.test.ts checks that.
 */
export const COMBINATION_FILES = [
  "src/lib/agent-tools/create-contact-shared-email.test.ts",
  "src/lib/contacts/dedupe/shared-address.test.ts",
  "src/lib/platforms/gmail/google-name-table.test.ts",
  "src/lib/platforms/gmail/google-shared-address.test.ts",
  "src/lib/platforms/gmail/google-swapped-words.test.ts",
  "src/lib/platforms/gmail/mail-scan-shared-address.test.ts",
  "src/lib/platforms/linkedin/csv-import-shared-address.test.ts",
  "src/lib/platforms/renamed-in-signals.test.ts",
];
