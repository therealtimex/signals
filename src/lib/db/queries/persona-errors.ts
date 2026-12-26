import type { RtxChatErrorCode } from "@/lib/rtx/llm";

export type PersonaBackendErrorCode =
  | RtxChatErrorCode
  | "TERMINAL_DISPATCH_REQUIRED"
  | "AGENT_TIMEOUT"
  | "AGENT_FAILED"
  | "LAUNCH_FAILED";

export class PersonaEvidenceError extends Error {
  readonly code = "PERSONA_EVIDENCE_ERROR" as const;

  constructor(message: string) {
    super(message);
    this.name = "PersonaEvidenceError";
  }
}

/** Generation meets a private persona that somebody scoped by hand. An agent can read it, so it names nothing else of the persona. */
export const PRIVATE_PERSONA_MESSAGE =
  "The persona of this contact was made private (local_only) by hand, so generation doesn't replace it. It is the person's decision to share it: only if they want that, call upsert_persona with scope: \"shared\" and includeLocalOnly: true, then generate again.";

export class PersonaScopeError extends Error {
  readonly code = "PERSONA_SCOPE_ERROR" as const;

  constructor(message: string) {
    super(message);
    this.name = "PersonaScopeError";
  }
}

/** A shared persona would keep text derived from a private seen post (#593, #610 review). */
export class PersonaPrivateTextError extends Error {
  readonly code = "PERSONA_PRIVATE_TEXT" as const;

  constructor(
    readonly contactId: string,
    readonly personaId: string,
    opts: { generationReplaces: boolean },
  ) {
    const rewrite =
      "write its text anew in one upsert_persona call: new archetype, tone, summary, description, interests, conversionTriggers and engagementFormats that repeat none of its text";
    super(
      "This persona's text was derived from a private (local_only) seen post, so it can't be shared while it keeps any of that text, inherited or repeated. " +
        (opts.generationReplaces
          ? `Run generate_persona with force: true to replace it (without force it is skipped while its evidence is unchanged; the new persona is shared once no local_only seen post is in its evidence), or ${rewrite}.`
          : `It was scoped local_only by hand, so generate_persona won't replace it: ${rewrite[0]!.toUpperCase()}${rewrite.slice(1)}.`),
    );
    this.name = "PersonaPrivateTextError";
  }
}

export class PersonaSynthesisError extends Error {
  readonly code = "PERSONA_SYNTHESIS_ERROR" as const;

  constructor(message: string) {
    super(message);
    this.name = "PersonaSynthesisError";
  }
}

export class PersonaGenerationUnavailableError extends Error {
  readonly code = "PERSONA_GENERATION_UNAVAILABLE" as const;
  readonly rtxCode: PersonaBackendErrorCode;

  constructor(rtxCode: PersonaBackendErrorCode, message: string) {
    super(message);
    this.name = "PersonaGenerationUnavailableError";
    this.rtxCode = rtxCode;
  }
}
