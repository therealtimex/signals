import type { TextJudgementView } from "@/lib/writing/text-judgement";

/** The approval card in the conversation and the docs use the same words. */
export const AUDIT_SCOPE =
  "Checked: facts against the sources, private facts, platform limits and writing rules. Not checked: whether the text is worth sending.";
export const OWN_VIEW = "The agent's own view. It is no permission to send and no promise of an answer.";

const POINT_LABELS: Record<TextJudgementView["points"][number]["point"], string> = {
  reader: "Use for the reader",
  aim: "Fit with the aim",
  facts: "Choice of facts",
  tone: "Tone",
  length: "Length",
  repetition: "Repetition",
  ask: "Clear ask",
  voice: "Sounds like VOICE.md",
};

const MARK_LABELS: Record<TextJudgementView["points"][number]["mark"], string> = {
  good: "good",
  could_be_better: "could be better",
  not_sure: "not sure",
  not_judged: "not judged",
};

const GUIDE_LABELS: Record<NonNullable<TextJudgementView["counted"]["lengthGuide"]>["for"], string> = {
  greeting: "a greeting",
  question: "a question",
  information: "information",
  proposal: "a proposal",
  other: "this text",
  connection_note: "a connection note",
};

const STATUS_TEXT: Record<Exclude<TextJudgementView["status"], "judged" | "no_text">, string> = {
  not_judged: "Not judged.",
  other_version: "The agent's judgement was made for another version of this draft, so its remarks aren't shown.",
  unreadable: "The agent's judgement can't be read.",
};

function pointText({ point, mark, reason }: TextJudgementView["points"][number], judgement: TextJudgementView): string {
  if (point === "voice" && mark === "not_judged" && judgement.voiceFile === "none") {
    return "not judged, because the agent had no VOICE.md with text in it";
  }
  const label = point === "voice" && mark !== "not_judged" ? `${MARK_LABELS[mark]}, compared with the file as it was then` : MARK_LABELS[mark];
  if (reason) return `${label} — ${reason}`;
  return mark === "could_be_better" || mark === "not_sure" ? `${label} — no reason recorded` : label;
}

function countedText({ characters, lengthGuide }: TextJudgementView["counted"]): string {
  const guide = lengthGuide ? ` Guide for ${GUIDE_LABELS[lengthGuide.for]}: about ${lengthGuide.characters}.` : "";
  return `${characters} ${characters === 1 ? "character" : "characters"}.${guide}`;
}

/** What the agent thinks of the text, apart from the audit (#552). It has no part in any decision. */
export function TextJudgement({ judgement }: { judgement: TextJudgementView }) {
  if (judgement.status === "no_text") return null;
  return (
    <section className="space-y-1 border-t pt-2 text-xs" aria-label="Text" data-testid="proposal-text-judgement">
      <p>
        Text: {judgement.status === "judged"
          ? <span className="text-muted-foreground">{OWN_VIEW}</span>
          : <span className="text-muted-foreground">{STATUS_TEXT[judgement.status]}</span>}
      </p>
      {judgement.points.length ? (
        <dl className="space-y-1">
          {judgement.points.map((entry) => (
            <div key={entry.point} className="grid gap-x-3 sm:grid-cols-[10rem_1fr]" data-point={entry.point}>
              <dt className="text-muted-foreground">{POINT_LABELS[entry.point]}</dt>
              <dd className="min-w-0 wrap-anywhere">{pointText(entry, judgement)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <p className="text-muted-foreground">{countedText(judgement.counted)}</p>
      {judgement.counted.repeated?.map(({ claimId, text }) => (
        <p key={claimId} className="text-muted-foreground wrap-anywhere">In the text more than once: “{text}”</p>
      ))}
    </section>
  );
}
