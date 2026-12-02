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

  constructor(readonly contactId: string, readonly personaId: string) {
    super(
      "This persona's text was derived from a private (local_only) seen post, so it can't be made shared while it keeps that text. " +
        "Run generate_persona to replace it (the new persona is shared once no local_only seen post is in its evidence), " +
        "or give every text field anew in the same upsert_persona call: archetype, tone, summary, description, interests, conversionTriggers and engagementFormats.",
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
