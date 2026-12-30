/**
 * Guard (#734): a changed built-in template reaches existing installs only when SEED_VERSION goes
 * up. #703 changed three prompts without it, and those installs kept the old text for two releases.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SEED_TEMPLATES, SEED_VERSION } from "@/lib/db/seed-templates";

/**
 * One line per seed version, with the hash of the templates it brought. When this test fails because
 * a template changed: raise SEED_VERSION and add a line. Never edit a line that is on main; the
 * installs of that version already have those texts.
 *
 * A changed `pipeline.steps` also needs a higher `pipeline.version`: a refresh leaves the steps of a
 * pipeline that has the seeded version alone.
 */
const SEED_HISTORY: readonly { version: number; sha256: string }[] = [
  { version: 42, sha256: "52ebb8fd10d7da3748ba23748a4ac49fed2895df2e47fe3930dc1a79afab9cc2" },
  { version: 43, sha256: "a86b5adf936b600669cb7ac1df4bd705f9ecb36c35e35fdcb05934ee052dc9b1" },
  { version: 44, sha256: "c8cb5585cef0b114a6bfb5b2c6a2cb4f35386a247a4c188817b803f95fbd0fae" },
  { version: 45, sha256: "5ce80acfa29545d84867674a1b2fc5869fc71a586028917bbe1f4442223cfe8e" },
  { version: 46, sha256: "c2bc5f5ee9463c556c8550ed240aacd49a25c10e581cf1f4e1092b827156125d" },
  { version: 47, sha256: "60d27a9981bb391f9725f6faf3f3e25c084bc401583e219f5fc84d16772937b9" },
  { version: 48, sha256: "5b260adc0bf873df5f2963ae355b3fcd8dd60f1553a31c80f687cb0aa3155c31" },
  { version: 49, sha256: "c706a1ce816eb5d8d3e65a5a4c64535510506d45b4575ef2fe701d0e610c0876" },
  { version: 50, sha256: "d812cf6d37a8808cd146399b24dc9a6f48a6b41e48373176a31d02d3051f6ebe" },
  { version: 51, sha256: "9ec103ee0ae596c26b86a3c4470e9c80f24f823d24cce73bdea87c8cc89cecb8" },
];

function hashSeeds(seeds: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(seeds)).digest("hex");
}

describe("SEED_VERSION", () => {
  it("goes up with every change of a built-in template", () => {
    const current = SEED_HISTORY[SEED_HISTORY.length - 1]!;
    expect(
      { version: SEED_VERSION, sha256: hashSeeds(SEED_TEMPLATES) },
      "A built-in template or SEED_VERSION changed alone. Raise SEED_VERSION and add a line to SEED_HISTORY.",
    ).toEqual(current);
  });

  it("has a history that only grows, with a new hash for every version", () => {
    for (let i = 1; i < SEED_HISTORY.length; i++) {
      expect(SEED_HISTORY[i]!.version).toBeGreaterThan(SEED_HISTORY[i - 1]!.version);
    }
    expect(new Set(SEED_HISTORY.map((entry) => entry.sha256)).size).toBe(SEED_HISTORY.length);
  });

  it("sees a change in any prompt", () => {
    const before = hashSeeds(SEED_TEMPLATES);
    expect(SEED_TEMPLATES.length).toBeGreaterThan(5);
    for (const [index, seed] of SEED_TEMPLATES.entries()) {
      const changed = SEED_TEMPLATES.with(index, { ...seed, systemPrompt: `${seed.systemPrompt} ` });
      expect(hashSeeds(changed), seed.name).not.toBe(before);
    }
  });
});
