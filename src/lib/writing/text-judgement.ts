/**
 * What the agent thinks of a draft's text (#552).
 *
 * The audit checks a draft against rules and decides what may be approved. This judgement stands next
 * to it, as `metadata.writing.textJudgement`: whether the text is worth reading is the agent's own
 * view, and nothing that decides about risk, approval or sending reads it. It is in no hash, so a new
 * remark ends no approval.
 *
 * `counted` is the part that code knows. It never turns into a mark.
 *
 * Signals stores any shape of the judgement and refuses none, so it is read leniently.
 */
import { isConnectionNote } from "@/lib/writing/connection-note";
import { holdsText } from "@/lib/writing/fact-use";
import { sha256 } from "@/lib/writing/hash";

type Entry = Record<string, unknown>;

export const JUDGED_POINTS = ["reader", "aim", "facts", "tone", "length", "repetition", "ask", "voice"] as const;
export const JUDGEMENT_MARKS = ["good", "could_be_better", "not_sure"] as const;
export const TEXT_PURPOSES = ["greeting", "question", "information", "proposal", "other"] as const;

export type JudgedPointId = (typeof JUDGED_POINTS)[number];
export type JudgementMark = (typeof JUDGEMENT_MARKS)[number];
export type TextPurpose = (typeof TEXT_PURPOSES)[number];

/**
 * About how many characters serve a purpose. Nobody has measured these; they are no limit, and the
 * platform's ceiling is no aim. The writing skill's helper has the same numbers, one test compares them.
 */
const LENGTH_GUIDES: Record<string, Partial<Record<TextPurpose, number>>> = {
  direct_message: { greeting: 300, question: 400, information: 800, proposal: 700 },
  comment: { greeting: 200, question: 300, information: 600, proposal: 400 },
  // An X reply ends at 280 characters, so only a greeting needs a guide.
  reply: { greeting: 200 },
};
const CONNECTION_NOTE_GUIDE = 200;

export type LengthGuide = { for: TextPurpose | "connection_note"; characters: number };

export type JudgedPoint = {
  point: JudgedPointId;
  mark: JudgementMark | "not_judged";
  /** `null` when none was given or when it isn't shown to this reader. */
  reason: string | null;
};

export type TextJudgementView = {
  /**
   * `other_version`: the judgement was made for another version of this draft, or for another draft.
   * `no_text`: a connection request without a note.
   */
  status: "judged" | "not_judged" | "other_version" | "unreadable" | "no_text";
  purpose: TextPurpose | null;
  /** All points in a fixed order when `status` is `judged`, else none. */
  points: JudgedPoint[];
  /**
   * Whether the agent read a `VOICE.md` with text in it. The mark is for the file as it was then. Being
   * bound to a Personality is another matter.
   */
  voiceFile: "read" | "none" | null;
  reasonsHidden?: true;
  counted: {
    characters: number;
    lengthGuide: LengthGuide | null;
    /** Facts whose exact words stand in the draft more than once; `null` when that can't be compared. */
    repeated: Array<{ claimId: string; text: string }> | null;
  };
};

const REASON_MAX = 600;

function object(value: unknown): Entry {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}

function entries(value: unknown): Entry[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function oneOf<T extends string>(values: readonly T[], value: unknown): T | null {
  return values.find((entry) => entry === value) ?? null;
}

function comparable(value: unknown): string | null {
  return typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : null;
}

function textsOf(writing: Entry): string[] {
  const { texts } = object(writing.units);
  return Array.isArray(texts) ? texts.map(String) : [];
}

export function lengthGuide(input: {
  surface: string;
  purpose: TextPurpose | null;
  relationshipGoal?: string | null;
}): LengthGuide | null {
  if (isConnectionNote(input)) return { for: "connection_note", characters: CONNECTION_NOTE_GUIDE };
  const characters = input.purpose ? LENGTH_GUIDES[input.surface.split("/")[1]]?.[input.purpose] : undefined;
  return characters ? { for: input.purpose!, characters } : null;
}

/**
 * What a judgement is about: the text, the facts behind it, who speaks, who reads it and what is asked.
 * A judgement holds for this and for nothing else, so a copy with another text or reader isn't judged.
 */
export function judgedFingerprint(writingValue: unknown): string {
  const writing = object(writingValue);
  const intent = object(writing.intent);
  const ask = object(intent.ask);
  return sha256(JSON.stringify([
    writing.surface ?? null,
    textsOf(writing),
    writing.targetId ?? null,
    object(writing.spine).hash ?? null,
    object(writing.personality).bindingId ?? null,
    object(intent.recipient).contactId ?? null,
    object(intent.goal).id ?? null,
    ask.relation ?? null,
    comparable(ask.statement),
  ]));
}

/** Whether a text holds another one at least twice, each time as whole words and whole numbers. */
export function repeatsText(within: string, text: string): boolean {
  const part = comparable(text);
  if (!part) return false;
  const pieces = comparable(within)!.split(part);
  let times = 0;
  for (let at = 0; at + 1 < pieces.length; at += 1) {
    if (holdsText(`${pieces[at].slice(-12)}${part}${pieces[at + 1].slice(0, 12)}`, part)) times += 1;
  }
  return times > 1;
}

function repeatedFacts(spine: Entry, texts: string[]) {
  const all = texts.join("\n");
  // A name may well stand in a text twice.
  return entries(spine.claims).flatMap((claim) =>
    typeof claim.text === "string" && claim.kind !== "name" && repeatsText(all, claim.text)
      ? [{ claimId: String(claim.id), text: claim.text }]
      : []);
}

/** A cut can go through an emoji or another character that takes two places; its first half goes, too. */
function wholeCharacters(text: string): string {
  return text.replace(/[\uD800-\uDBFF]$/, "");
}

function readPoints(value: unknown, voiceFile: TextJudgementView["voiceFile"]): JudgedPoint[] {
  const points = object(value);
  return JUDGED_POINTS.map((point) => {
    const entry = object(points[point]);
    const mark = oneOf(JUDGEMENT_MARKS, entry.mark);
    if (!mark || (point === "voice" && voiceFile !== "read")) return { point, mark: "not_judged", reason: null };
    const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
    return {
      point,
      mark,
      reason: reason.length > REASON_MAX ? `${wholeCharacters(reason.slice(0, REASON_MAX - 1)).trimEnd()}…` : reason || null,
    };
  });
}

/**
 * Whether an answer leaves something out: anywhere in it, a key that ends in `redacted` is `true`, as in
 * `redacted`, `itemRedacted` and `briefRedacted`. A field that gets hidden later needs such a mark, too.
 */
export function hidesText(answer: unknown): boolean {
  if (Array.isArray(answer)) return answer.some(hidesText);
  return Object.entries(object(answer)).some(([key, value]) =>
    (value === true && /redacted$/i.test(key)) || hidesText(value));
}

/** The marks without the reasons, for a reader who can't see everything that a reason could quote. */
export function withoutReasons(view: TextJudgementView): TextJudgementView {
  if (view.status !== "judged") return view;
  return { ...view, points: view.points.map((entry) => ({ ...entry, reason: null })), reasonsHidden: true };
}

/**
 * The judgement of a draft with all its reasons, as the operator sees it on the run page. An answer to an
 * agent goes through `hidesText` and `withoutReasons` when it is finished: a reason is free text, so nobody
 * can tell what it quotes or what its writer had read.
 */
export function describeTextJudgement(
  writingValue: unknown,
  spineValue: unknown,
): TextJudgementView {
  const writing = object(writingValue);
  const spine = object(spineValue);
  const texts = textsOf(writing);
  const judgement = object(writing.textJudgement);
  const isSameSpine = spine.hash !== undefined && object(writing.spine).hash === spine.hash;
  const purpose = oneOf(TEXT_PURPOSES, judgement.purpose);
  const goal = object(object(writing.intent).goal).id;
  const voiceFile = oneOf(["read", "none"] as const, judgement.voiceFile);
  const view = (status: TextJudgementView["status"], points: JudgedPoint[] = []): TextJudgementView => ({
    status,
    purpose: status === "judged" ? purpose : null,
    points,
    voiceFile: status === "judged" ? voiceFile : null,
    counted: {
      characters: texts.reduce((sum, text) => sum + text.length, 0),
      lengthGuide: status === "no_text" ? null : lengthGuide({
        surface: String(writing.surface ?? ""),
        purpose: status === "judged" ? purpose : null,
        relationshipGoal: typeof goal === "string" ? goal : null,
      }),
      repeated: isSameSpine ? repeatedFacts(spine, texts) : null,
    },
  });

  if (texts.every((text) => text.trim() === "")) return view("no_text");
  if (writing.textJudgement === undefined || writing.textJudgement === null) return view("not_judged");
  const points = readPoints(judgement.points, voiceFile);
  if (typeof judgement.of !== "string" || points.every(({ mark }) => mark === "not_judged")) return view("unreadable");
  if (!isSameSpine || judgement.of !== judgedFingerprint(writing)) return view("other_version");
  return view("judged", points);
}
