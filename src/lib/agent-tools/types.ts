import type { z } from "zod";

export type AgentToolCategory =
  | "contacts"
  | "goals"
  | "content"
  | "workflows"
  | "analytics"
  | "tasks"
  | "graph"
  | "platforms";

export type AgentToolContext = {
  signalsBaseUrl?: string;
  /** Aborted when the caller is gone, so that a long search can end. */
  signal?: AbortSignal;
  /** Runs work once the answer has been sent. */
  afterResponse?: (work: () => Promise<void>) => void;
};

export type AgentToolDefinition<T extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  description: string;
  category: AgentToolCategory;
  parameters: Record<string, unknown>;
  schema: T;
  execute: (input: z.infer<T>, context?: AgentToolContext) => Promise<unknown>;
};

export type AgentToolErrorCode =
  | "TOOL_NOT_FOUND"
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "CONFLICT"
  | "MISSING_DEPENDENCY"
  | "AUDIT_STALE"
  | "AUDIT_BLOCKED"
  | "APPROVAL_REQUIRED"
  | "CAPABILITY_UNSUPPORTED"
  | "WORKSPACE_UNAVAILABLE"
  | "TARGET_REQUIRED"
  | "STORE_BUSY"
  | "STORE_CONFLICT"
  | "DEV_INSTANCE_GUARD"
  | "EXECUTION_ERROR";

export class AgentToolError extends Error {
  constructor(
    public readonly code: AgentToolErrorCode,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "AgentToolError";
  }
}
