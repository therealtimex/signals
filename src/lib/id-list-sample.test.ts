import { describe, expect, it } from "vitest";
import { REFUSAL_ID_SAMPLE_SIZE, sampleIdList } from "@/lib/id-list-sample";

describe("sampleIdList (#660)", () => {
  it("keeps a list of up to 20 ids whole", () => {
    const ids = Array.from({ length: REFUSAL_ID_SAMPLE_SIZE }, (_, index) => `id-${index}`);
    expect(sampleIdList(ids)).toEqual({
      ids,
      count: 20,
      truncated: false,
      text: ids.join(", "),
    });
  });

  it("lists the first 20 of a longer list and counts the rest", () => {
    const ids = Array.from({ length: 21 }, (_, index) => `id-${index}`);
    expect(sampleIdList(ids)).toEqual({
      ids: ids.slice(0, 20),
      count: 21,
      truncated: true,
      text: `${ids.slice(0, 20).join(", ")} and 1 more (21 in all)`,
    });
  });

  it("describes an empty list as empty", () => {
    expect(sampleIdList([])).toEqual({ ids: [], count: 0, truncated: false, text: "" });
  });

  it("keeps real contact ids, UUIDs and ids at the encoded size limit whole", () => {
    const ids = ["0123456789abcdefghijk", "00000000-0000-4000-8000-000000000000", "x".repeat(62)];
    expect(sampleIdList(ids)).toEqual({ ids, count: 3, truncated: false, text: ids.join(", ") });
  });

  it("shortens each huge id in both the returned ids and message without omitting ids", () => {
    const ids = ["a", "b", "c"].map((character) => character.repeat(100_000));
    const sample = sampleIdList(ids);
    expect(Buffer.byteLength(JSON.stringify(sample), "utf8")).toBeLessThanOrEqual(4_096);
    expect(sample.ids).toEqual(["a", "b", "c"].map((character) => `${character.repeat(59)}…`));
    expect(sample.text).toBe(sample.ids.join(", "));
    expect(sample.count).toBe(3);
    expect(sample.truncated).toBe(false);
  });

  it("bounds encoded output for Unicode, control characters and JSON escapes", () => {
    const values = ["💥", "\u0000", '"\\', "\ud800"];
    const ids = Array.from({ length: 20 }, (_, index) => values[index % values.length].repeat(100_000));
    const sample = sampleIdList(ids);
    for (const [index, echo] of sample.ids.entries()) {
      expect(Buffer.byteLength(JSON.stringify(echo), "utf8")).toBeLessThanOrEqual(64);
      expect(echo.endsWith("…")).toBe(true);
      expect(ids[index].startsWith(echo.slice(0, -1))).toBe(true);
    }
    expect(sample.text).toBe(sample.ids.join(", "));
    expect(Buffer.byteLength(JSON.stringify({ message: sample.text, contactIds: sample.ids }), "utf8"))
      .toBeLessThanOrEqual(4_096);
    expect(sample.count).toBe(20);
    expect(sample.truncated).toBe(false);
  });
});
