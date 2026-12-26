import { afterEach, describe, expect, it, vi } from "vitest";
import { placeExploreMapLabels, shortLabel } from "@/components/explore/explore-map-labels";

const person = (id: string, x: number, y: number, isOwner = false) => ({
  id,
  kind: "contact" as const,
  entityId: id,
  label: id,
  avatarUrl: null,
  isOwner,
  followersCount: null,
  nicheIds: [],
  val: 4,
  x,
  y,
});
const niche = (id: string, x: number, y: number) => ({
  id,
  kind: "niche" as const,
  entityId: id,
  label: id,
  nicheType: "interest",
  memberCount: 1,
  val: 4,
  x,
  y,
});
const width = () => 40;

describe("placeExploreMapLabels", () => {
  it("puts a label below its dot, and above it when there is no room below", () => {
    const nodes = [niche("n", 10, 0), person("owner", 0, 0, true)];
    // A dot with val 4 has a radius of 8, and a label is 15 high on the screen, at every zoom.
    for (const [scale, y] of [[1, 15.5], [2, 11.75]]) {
      const labels = placeExploreMapLabels(nodes, scale, null, false, width);
      expect(labels.map((label) => [label.node.id, label.x, label.y])).toEqual([["owner", 0, y], ["n", 10, -y]]);
    }
  });

  it("leaves out a niche's label where there is no room; the largest niches choose first", () => {
    const sized = (id: string, x: number, memberCount: number) => ({ ...niche(id, x, 0), memberCount });
    const nodes = [sized("tiny", 50, 1), sized("small", 25, 2), sized("large", 0, 9), sized("medium", 0, 5)];
    const labeled = (highlighted: Set<string> | null) =>
      placeExploreMapLabels(nodes, 1, highlighted, false, width).map(({ node, y }) => [node.id, y > 0 ? "below" : "above"]);
    const free = [["large", "below"], ["medium", "above"], ["tiny", "below"]];
    expect(labeled(null)).toEqual(free);
    // A highlighted niche always has its label, and the others keep theirs.
    expect(labeled(new Set(["small"]))).toEqual([...free, ["small", "below"]]);
    expect(labeled(new Set(["large"]))).toEqual(free);
  });

  it("leaves out a contact's name that would cover another label", () => {
    const nodes = [person("near", 5, 0), person("far", 100, 0), person("beside", 101, 0), niche("n", 0, 0)];
    const named = placeExploreMapLabels(nodes, 2.5, null, true, width).map(({ node }) => node.id);
    expect(named).toEqual(["n", "far"]);
  });

  it("names contacts only when asked to, and then only highlighted ones", () => {
    const nodes = [person("in", 0, 0), person("out", 100, 0)];
    expect(placeExploreMapLabels(nodes, 2.5, null, false, width)).toEqual([]);
    const named = placeExploreMapLabels(nodes, 2.5, new Set(["in"]), true, width);
    expect(named.map(({ node }) => node.id)).toEqual(["in"]);
  });

  it("cuts a long name and keeps only the room that the short one needs", () => {
    const long = niche("n".repeat(200), 0, 0);
    const [label, neighbor] = placeExploreMapLabels([long, person("far", 150, 0)], 1, null, true, (text) => text.length * 6);
    expect(label.text).toBe(`${"n".repeat(23)}…`);
    expect(neighbor.text).toBe("far");
  });
});

describe("shortLabel", () => {
  it.each([
    ["Fintech founders, Europe", "Fintech founders, Europe"],
    ["Fintech founders in Europe", "Fintech founders in Eur…"],
    ["Founders and operators in Asia", "Founders and operators…"],
    // 24 letters to a reader, though many more units in the text.
    ["👩‍🚀".repeat(24), "👩‍🚀".repeat(24)],
    ["👩‍🚀".repeat(25), `${"👩‍🚀".repeat(23)}…`],
    ["e\u0302\u0301".repeat(25), `${"e\u0302\u0301".repeat(23)}…`],
  ])("shows %j as %j", (name, shown) => {
    expect(shortLabel(name)).toBe(shown);
  });

  describe("in a browser without Intl.Segmenter", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    it("still loads, and cuts a long name", async () => {
      vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
      vi.resetModules();
      const older = await import("@/components/explore/explore-map-labels");
      expect(older.shortLabel("Fintech founders, Europe")).toBe("Fintech founders, Europe");
      expect(older.shortLabel("Fintech founders in Europe")).toBe("Fintech founders in Eur…");
      expect(older.shortLabel("🚀".repeat(25))).toBe(`${"🚀".repeat(23)}…`);
    });
  });
});
