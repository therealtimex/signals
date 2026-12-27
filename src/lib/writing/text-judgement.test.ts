// #552: Signals and the skill's helper count and bind in the same way.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SURFACE_IDS } from "@/lib/writing/surfaces";
import {
  describeTextJudgement, hidesText, judgedFingerprint, JUDGED_POINTS, lengthGuide, repeatsText, TEXT_PURPOSES, withoutReasons,
} from "@/lib/writing/text-judgement";

type Entry = Record<string, unknown>;
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.claude/skills/signals-writing");
const helper = createRequire(import.meta.url)(path.join(SKILL_DIR, "scripts/writing-cli.cjs")) as {
  lengthGuide(input: Entry): Entry | null;
  judgedFingerprint(writing: Entry): string;
  repeatsText(within: string, text: string): boolean;
  buildJudgement(writing: Entry, points: Entry, options: Entry): Entry & { of: string };
};
const page = readFileSync(path.join(SKILL_DIR, "core/judgement.md"), "utf8");

const WRITING = {
  surface: "linkedin/direct_message", units: { texts: ["Hi Alex, thanks!"] }, spine: { id: "spn_1", hash: "h1" }, personality: { bindingId: "pb_1", personalityHash: "a" },
  intent: { recipient: { contactId: "c1", name: "Alex" }, goal: { id: "warm_conversation" }, ask: { relation: "defers", statement: "Say  thanks." } },
};
const SPINE = { hash: "h1", sources: [], claims: [] };
const points = Object.fromEntries(JUDGED_POINTS.map((point) => [point, { mark: "good" }]));
const judged = (writing: Entry, over: Entry = {}) => ({ ...writing, textJudgement: { ...helper.buildJudgement(writing, points, { purpose: "greeting", voiceText: "Warm.", at: 1 }), ...over } });

describe("text judgement (#552)", () => {
  it("tells the agent what a remark never holds and never promises", () => {
    const oneLine = (text: string) => text.replace(/\s+/g, " ");
    const text = oneLine(page);
    expect(text).toContain("Never put text or links from a private source, a private claim, a private entry, a private message, a private CRM field, a private runbook or a private persona into a reason.");
    expect(text).toContain("Never say that a draft is likely to get an answer, that the reader is ready to buy, or that a passed audit shows that the text is good.");
    expect(text).toContain("- **Under the guide** is never a fault.");
    expect(oneLine(readFileSync(path.join(SKILL_DIR, "core/approval.md"), "utf8"))).toContain("Simulation scores and text judgements never approve anything.");
  });

  it("shows a reason of up to 600 characters whole, and cuts a longer one between two characters", () => {
    const shown = (reason: string) => describeTextJudgement(judged(WRITING, { points: { ...points, reader: { mark: "not_sure", reason } } }), SPINE)
      ?.points.find(({ point }) => point === "reader")?.reason;
    expect(shown("a".repeat(600))).toBe("a".repeat(600));
    expect(shown("a".repeat(601))).toBe(`${"a".repeat(599)}…`);
    expect(shown(`${"a".repeat(598)}😀 and more`)).toBe(`${"a".repeat(598)}…`);
    expect(shown(`${"a".repeat(597)}😀 and more`)).toBe(`${"a".repeat(597)}😀…`);
  });

  it("has one set of length guides in Signals, the helper and the skill page", () => {
    for (const surface of SURFACE_IDS) for (const purpose of [...TEXT_PURPOSES, null]) for (const relationshipGoal of ["connect", "warm_conversation", null]) {
      const input = { surface, purpose, relationshipGoal };
      expect({ ...input, guide: helper.lengthGuide(input) }).toEqual({ ...input, guide: lengthGuide(input) });
    }
    const about = (surface: string) => ["greeting", "question", "information", "proposal"]
      .map((purpose) => lengthGuide({ surface, purpose: purpose as "greeting" })?.characters ?? "-").join(" | ");
    expect(page).toContain(`| direct message | ${about("x/direct_message")} |`);
    expect(about("linkedin/direct_message")).toBe(about("x/direct_message"));
    expect(page).toContain(`| LinkedIn and Facebook comment | ${about("linkedin/comment")} |`);
    expect(about("facebook/comment")).toBe(about("linkedin/comment"));
    expect(page).toContain(`| X reply | ${about("x/reply")} |`);
    expect(page).toContain(`**Connection note:** about ${lengthGuide({ surface: "linkedin/direct_message", purpose: null, relationshipGoal: "connect" })?.characters},`);
    expect(lengthGuide({ surface: "linkedin/post", purpose: "information" })).toBeNull();
    // No key of an object is taken for a purpose or a surface.
    expect(lengthGuide({ surface: "x/constructor", purpose: "greeting" })).toBeNull();
  });

  it("binds a judgement to text, target, facts, speaker, reader, aim and ask", () => {
    const same = judgedFingerprint(WRITING);
    const changes: Entry[] = [
      { units: { texts: ["Hi Alex, thank you!"] } }, { targetId: "page" }, { surface: "x/direct_message" }, { spine: { hash: "h2" } }, { personality: { bindingId: "pb_2" } },
      { intent: { ...WRITING.intent, recipient: { contactId: "c2" } } }, { intent: { ...WRITING.intent, goal: { id: "connect" } } },
      { intent: { ...WRITING.intent, ask: { relation: "advances", statement: "Say  thanks." } } }, { intent: { ...WRITING.intent, ask: { relation: "defers", statement: "Ask." } } },
    ];
    for (const change of changes) {
      const other = { ...WRITING, ...change };
      expect(judgedFingerprint(other)).not.toBe(same);
      expect(helper.judgedFingerprint(other)).toBe(judgedFingerprint(other));
    }
    // What Signals adds or tidies up when it stores the draft leaves it as it is.
    const stored = { ...WRITING, approval: {}, audit: { id: "aud_1" }, personality: { bindingId: "pb_1", personalityHash: "b" }, intent: { ...WRITING.intent, ask: { ...WRITING.intent.ask, statement: "Say thanks. " } } };
    expect(judgedFingerprint(stored)).toBe(same);
    expect(helper.judgedFingerprint(WRITING)).toBe(same);
    for (const odd of [{}, { units: null }, { units: { texts: "a" } }]) expect(helper.judgedFingerprint(odd)).toBe(judgedFingerprint(odd));
  });

  it("finds words that stand in a text twice, as whole words and numbers", () => {
    for (const [within, text, twice] of [
      ["340 customers, yes 340 customers", "340 customers", true], ["340  customers and 340\ncustomers.", "340 customers", true],
      ["340 customers", "340 customers", false], ["340 customers and 1,340 customers", "340 customers", false], ["1 340 customers, 340 customers", "340 customers", false],
      ["Khách hàng và khách hàng, Khách hàng".normalize("NFD"), "Khách hàng", true], ["so so so", "so", true], ["anything", " ", false],
    ] as const) {
      expect([within, text, repeatsText(within, text)]).toEqual([within, text, twice]);
      expect(helper.repeatsText(within, text)).toBe(twice);
    }
    const spine = { ...SPINE, claims: [{ id: "clm_1", kind: "fact", text: "340 customers" }, { id: "clm_2", kind: "name", text: "Alex" }] };
    const writing = { ...WRITING, units: { texts: ["Alex, 340 customers!", "Alex: 340 customers."] } };
    expect(describeTextJudgement(writing, spine).counted.repeated).toEqual([{ claimId: "clm_1", text: "340 customers" }]);
  });

  it("names a purpose's guide without turning a long text into a fault", () => {
    const long = { ...WRITING, units: { texts: ["a".repeat(900)] } };
    const view = describeTextJudgement(judged(long), SPINE);
    expect(view.counted).toMatchObject({ characters: 900, lengthGuide: { for: "greeting", characters: 300 } });
    expect(view.points.find(({ point }) => point === "length")?.mark).toBe("good");
  });

  it("has nothing to judge in a connection request without a note", () => {
    const note = { ...WRITING, units: { texts: [""] }, intent: { goal: { id: "connect" } } };
    expect(describeTextJudgement(note, SPINE)).toMatchObject({ status: "no_text", points: [], counted: { characters: 0, lengthGuide: null } });
    expect(() => helper.buildJudgement(note, points, { purpose: "greeting", voiceText: null, at: 1 })).toThrow("no text to judge");
  });

  it("finds every mark that says that an answer leaves something out, also one that doesn't exist yet", () => {
    for (const answer of [
      { launch: { redacted: true } }, { niches: [{ id: "n" }, { redacted: true }] }, { launch: { briefRedacted: true } }, { sources: [{ itemRedacted: true }] },
      { launch: { writing: { deep: [{ audienceRedacted: true }] } } }, [null, { a: { somethingNewRedacted: true } }],
    ]) expect({ answer, hides: hidesText(answer) }).toEqual({ answer, hides: true });
    for (const answer of [null, "redacted", {}, { redacted: false }, { redactedAt: true }, { text: "redacted: true" }, [{ redacted: "true" }]]) {
      expect({ answer, hides: hidesText(answer) }).toEqual({ answer, hides: false });
    }
  });

  it("takes out the reasons and keeps the marks", () => {
    const view = describeTextJudgement(judged(WRITING, { points: { ...points, tone: { mark: "not_sure", reason: "SECRETWORD" } } }), SPINE);
    expect(JSON.stringify(view)).toContain("SECRETWORD");
    expect(withoutReasons(view)).toEqual({ ...view, reasonsHidden: true, points: view.points.map((entry) => ({ ...entry, reason: null })) });
    const none = describeTextJudgement(WRITING, SPINE);
    expect(withoutReasons(none)).toBe(none);
  });

  it("counts no mark for the voice when there was nothing to compare with", () => {
    for (const voiceFile of ["none", undefined, "maybe"]) {
      const view = describeTextJudgement(judged(WRITING, { voiceFile }), SPINE);
      expect(view.points.find(({ point }) => point === "voice")).toEqual({ point: "voice", mark: "not_judged", reason: null });
      expect(view.points.filter(({ mark }) => mark === "good")).toHaveLength(JUDGED_POINTS.length - 1);
    }
  });

  it("gives no overall mark that could be taken for a permission", () => {
    const view = describeTextJudgement(judged(WRITING), SPINE);
    expect(Object.keys(view).sort()).toEqual(["counted", "points", "purpose", "status", "voiceFile"]);
  });
});
