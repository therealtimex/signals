import { describe, expect, it } from "vitest";
import type { AccountObjective } from "@/lib/writing/account-objective";
import { describeFactUse, messageView, settleMessage } from "@/lib/writing/fact-use";

const claim = (id: string, over: Record<string, unknown> = {}) => ({
  id, text: `Text of ${id}`, sourceId: "src_open", sensitivity: "public", includeInOutput: true, ...over,
});
const spine = (message: Record<string, unknown>, claims = [claim("clm_a"), claim("clm_b")]) => ({
  sources: [{ id: "src_open" }, { id: "src_secret" }],
  claims,
  message: { core: "Core", supporting: [], proofClaimIds: [], ...message },
});
const present = (...ids: string[]) => ids.map((claimId) => ({ claimId, present: true, unit: 0 }));

describe("which facts a draft needs and uses (#551)", () => {
  it("names needed facts with their reason, and used ones that aren't needed", () => {
    const value = spine({ proofClaimIds: ["clm_a"], selection: [{ claimId: "clm_a", reason: " It is the point. " }] });
    expect(describeFactUse(value, present("clm_a", "clm_b"))).toEqual({
      needed: [{ claimId: "clm_a", text: "Text of clm_a", reason: "It is the point.", use: "used" }],
      alsoUsed: [{ claimId: "clm_b", text: "Text of clm_b" }],
      sellerProof: [],
    });
  });

  it("says nothing about an optional fact that is left out, listed or not", () => {
    const value = spine({ proofClaimIds: ["clm_a"] });
    const unlisted = describeFactUse(value, present("clm_a"));
    expect(describeFactUse(value, [...present("clm_a"), { claimId: "clm_b", present: false }])).toEqual(unlisted);
    expect(JSON.stringify(unlisted)).not.toContain("clm_b");
  });

  it("tells a needed fact that was left out from a private one that nobody approved", () => {
    const value = spine({ proofClaimIds: ["clm_a", "clm_b", "clm_c"] }, [
      claim("clm_a"),
      claim("clm_b", { sensitivity: "private", includeInOutput: false }),
      claim("clm_c", { sensitivity: "private", includeInOutput: true }),
    ]);
    expect(describeFactUse(value, []).needed.map(({ claimId, use }) => [claimId, use])).toEqual([
      ["clm_a", "left_out"], ["clm_b", "not_approved"], ["clm_c", "left_out"],
    ]);
  });

  it("compares seller proof with the offering that the run carries", () => {
    const objective = {
      offering: { slug: "engineering-workflow", proofPointCount: 2, mentionIndex: 1 },
      mentions: [{ resolved: { excerpt: "Other file. Cuts costs by 90%." } }, { resolved: { excerpt: "- **Local control:** Runs on the\n  developer's machine.\n- Real tools…" } }],
    } as unknown as AccountObjective;
    const proof = (locator: string, over: Record<string, unknown> = {}, run: AccountObjective | null = objective) =>
      describeFactUse(spine({}, [claim("clm_a", { text: "Runs on the developer's  machine.", locator, ...over })]), present("clm_a"), run).sellerProof
        .map(({ inOffering }) => inOffering);
    expect(proof("offering:engineering-workflow#proof[0]")).toEqual([true]);
    expect(proof("offering:engineering-workflow#proof[1]")).toEqual([true]);
    expect(proof("offering:engineering-workflow#proof[0]", { text: "on the developer" })).toEqual([true]);
    expect(proof("offering:engineering-workflow#proof[0]", { text: "machine. Real" })).toEqual([false]);
    // Part of a longer word or number isn't in the offering.
    expect(proof("offering:engineering-workflow#proof[0]", { text: "the develop" })).toEqual([false]);
    // Another product, a position that doesn't exist, another form, other words, no offering.
    expect(proof("offering:no-such-product#proof[0]")).toEqual([false]);
    expect(proof("offering:engineering-workflow#proof[2]")).toEqual([false]);
    expect(proof("offering:engineering-workflow")).toEqual([false]);
    expect(proof("offering:engineering-workflow#proof[0]", { text: "Cuts costs by 90%." })).toEqual([false]);
    expect(proof("offering:engineering-workflow#proof[0]", { text: "  " })).toEqual([false]);
    expect(proof("offering:engineering-workflow#proof[0]", {}, null)).toEqual([false]);
    expect(proof("offering:engineering-workflow#proof[0]", { text: null })).toEqual([null]);
    expect(proof("offering page, line 2")).toEqual([]);
  });

  it("takes an entry with both IDs, or with the other one as null", () => {
    const reasonFor = (entry: Record<string, unknown>) =>
      describeFactUse(spine({ proofClaimIds: ["clm_a"], selection: [{ reason: "Why", ...entry }] }), []).needed[0].reason;
    expect(reasonFor({ claimId: "clm_a", sourceId: null })).toBe("Why");
    expect(reasonFor({ claimId: "clm_a", sourceId: "src_open" })).toBe("Why");
    expect(reasonFor({ claimId: "clm_a", sourceId: "src_secret" })).toBeNull();
    const value = spine({ selection: [{ claimId: null, sourceId: "src_open", reason: "Why" }] });
    expect(messageView(value, new Set())).toEqual(value.message);
  });

  it("reads any stored shape without failing", () => {
    for (const selection of [null, "text", 5, {}, [null, "x", {}, { claimId: "clm_a" }, { claimId: "clm_a", sourceId: "src_secret", reason: "both" }, { claimId: "clm_gone", reason: "r" }, { claimId: "clm_a", reason: 5 }]]) {
      expect(describeFactUse(spine({ proofClaimIds: ["clm_a", "clm_a", "clm_gone"], selection }), null).needed)
        .toEqual([{ claimId: "clm_a", text: "Text of clm_a", reason: null, use: "left_out" }]);
    }
    for (const value of [null, undefined, "x", {}, { message: null, claims: "x" }]) {
      expect(describeFactUse(value, "x")).toEqual({ needed: [], alsoUsed: [], sellerProof: [] });
    }
  });
});

describe("reasons for hidden sources and claims (#551)", () => {
  const claims = [claim("clm_a"), claim("clm_h", { sourceId: "src_secret" })];
  const hidden = new Set(["src_secret"]);
  const selection = [
    { claimId: "clm_a", reason: "Open reason", extra: 1 },
    { claimId: "clm_h", reason: "SECRET claim" },
    { sourceId: "src_secret", reason: "SECRET source" },
    { claimId: "clm_gone", reason: "SECRET lost" },
    "SECRET text",
  ];
  const stored = spine({ selection }, claims);
  const settle = (message: unknown, hiddenAfter: ReadonlySet<string> = hidden, sent = true, nextClaims = claims) =>
    (settleMessage({ spine: { ...stored, claims: nextClaims, message }, hiddenSources: hiddenAfter }, { spine: stored, hiddenSources: hidden }, sent) as { selection: unknown[] }).selection;

  it("shows neither a hidden reason nor one that can't be assigned", () => {
    const view = messageView(stored, hidden) as { selection: unknown[] };
    expect(JSON.stringify(view)).not.toContain("SECRET");
    expect(view.selection).toEqual([
      { claimId: "clm_a", reason: "Open reason", extra: 1 },
      { claimId: "clm_h", redacted: true },
      { sourceId: "src_secret", redacted: true },
      { redacted: true },
      { redacted: true },
    ]);
    expect(messageView(spine({ selection: "SECRET" }), hidden)).not.toHaveProperty("selection");
    const plain = spine({});
    expect(messageView(plain, hidden)).toBe(plain.message);
  });

  it("restores every reason when the view is sent back, and stores no mark", () => {
    expect(settle(messageView(stored, hidden))).toEqual(selection);
  });

  it("takes a sent reason, and drops a marked entry that stands for nothing", () => {
    expect(settle({ selection: [{ claimId: "clm_h", redacted: true, reason: "My own" }, { claimId: "clm_new", redacted: true }] }))
      .toEqual([{ claimId: "clm_h", reason: "My own" }]);
  });

  it("keeps a hidden entry that names the other ID as null", () => {
    const own = spine({ selection: [{ claimId: "clm_h", sourceId: null, reason: "SECRET" }] }, claims);
    const state = { spine: own, hiddenSources: hidden };
    const view = messageView(own, hidden) as { selection: unknown[] };
    expect(view.selection).toEqual([{ claimId: "clm_h", redacted: true }]);
    expect(settleMessage({ ...state, spine: { ...own, message: view } }, state, true)).toEqual(own.message);
  });

  it("drops a reason that would start to belong to a new claim", () => {
    const withLost = [...claims, claim("clm_gone")];
    expect(JSON.stringify(settle(stored.message, hidden, false, withLost))).not.toContain("SECRET lost");
  });

  it("drops a hidden reason instead of opening it with the claim's new source", () => {
    const moved = [claims[0], claim("clm_h", { sourceId: "src_open" })];
    for (const [message, sent] of [[messageView(stored, hidden), true], [stored.message, false]] as const) {
      const kept = settle(message, hidden, sent, moved);
      expect(JSON.stringify(kept)).not.toContain("SECRET claim");
      expect(kept).toContainEqual({ sourceId: "src_secret", reason: "SECRET source" });
      expect(settle(message, new Set(), sent)).not.toContainEqual({ sourceId: "src_secret", reason: "SECRET source" });
    }
  });
});
