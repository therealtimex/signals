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
});
