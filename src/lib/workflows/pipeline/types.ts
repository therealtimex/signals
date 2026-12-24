import type { EnvLike } from "@/lib/rtx/env";
import type { ProfilePipelineFilters } from "@/lib/db/queries/profile-pipeline-backlog";

/** Default contacts per manual pipeline run (template config may override). */
export const PROFILE_PIPELINE_DEFAULT_BATCH = 20;
/** Hard cap enforced by planner and run input validation. */
export const PROFILE_PIPELINE_MAX_BATCH = 50;

export type PipelineExecutor = "code" | "llm" | "agent";

export type PipelineStepDecl = {
  id: string;
  executor: PipelineExecutor;
  handler: string;
  options?: Record<string, unknown>;
};

export type PipelineConfig = {
  version: number;
  planner: string;
  batchSize?: number;
  filters?: ProfilePipelineFilters;
  scheduleDrain?: boolean;
  steps: PipelineStepDecl[];
};

export type PipelineContactOutcome = {
  contactId: string;
  status: "updated" | "generated" | "verified" | "skipped" | "failed";
  reason?: string;
  detail?: Record<string, unknown>;
  /** The contact has several accounts, and another one was skipped for this reason, or X calls it suspended. */
  alsoSkipped?: { reason: string; detail?: Record<string, unknown> };
};

export type PipelineStepReport = {
  stepId: string;
  outcomes: PipelineContactOutcome[];
  aborted: boolean;
  abortReason?: string;
};

export type PipelineContactStepTiming = {
  durationMs: number;
  completedAtMs?: number;
};

export type PipelineRunScope = {
  /** Stable selected-contact order for batch preparation within contact-major execution. */
  contactIds: readonly string[];
  /** Handler-owned state that lives for exactly one pipeline run. */
  resources: Map<string, unknown>;
  /** Picture hosts that said their limit is reached. No batch of this press asks them again. */
  limitedPictureHosts?: Set<string>;
  /** Registers best-effort teardown that runs even when execution throws. */
  deferCleanup: (cleanup: () => void | Promise<void>) => void;
};

export type PipelineStepContext = {
  workflowRunId: string;
  stepId: string;
  trigger: "template" | "scheduled";
  forcePersona: boolean;
  personaStale: boolean;
  fetchImpl: typeof fetch;
  env: EnvLike;
  options?: Record<string, unknown>;
  runScope?: PipelineRunScope;
  /** The X profile step has already run for this contact in this run, whatever X said. */
  hasXProfileStepRun?: boolean;
  /** Somebody picked these contacts by hand; the planner did not. */
  isExplicitSelection?: boolean;
  appendThreadMessage: (markdown: string) => Promise<void>;
  /** Records a per-contact pipeline step immediately (for live runs and real timing). */
  recordContactOutcome?: (
    outcome: PipelineContactOutcome,
    timing: PipelineContactStepTiming,
  ) => void;
};

export type PipelineStepHandler = (
  contactIds: string[],
  ctx: PipelineStepContext,
) => Promise<PipelineStepReport>;

/** Where a run stands among the batches of one press (#183). Stored in the run's `config.chain`. */
export type PipelineChainPosition = {
  batch: number;
  batches: number;
  /** Contacts that were in the backlog when the first batch started. */
  total: number;
};

/** Why a run was the last one, or which run goes on after it (#183). */
export type PipelineRunContinuation = {
  outcome: "continued" | "finished" | "stopped";
  /** What a person reads on the run page. */
  message: string;
  /** Contacts of this press that need work and that no batch has reached. After a restart: all that are due, or those of the named contacts that are. */
  remaining: number;
  nextRunId?: string;
};

export type PipelineRunResult = {
  backlogTotal: number;
  batchSize: number;
  selected: number;
  processed: number;
  profilesHydrated: number;
  avatarsUpdated: number;
  personasGenerated: number;
  skipped: Record<string, number>;
  failed: number;
  aborted: number;
  avatarOutcomes: { updated: number; gravatarVerified: number };
  hydrationOutcomes: {
    updated: number;
    notFound: number;
    /**
     * Contacts whose hydration was skipped by the anonymous-X cooldown. Surfaced because that
     * breaker lives in a module-level variable — without this a stalled pipeline leaves no trace
     * in the run record and takes aggregating many runs to spot (#436).
     */
    deferred: number;
  };
  cleared: number;
  remainingBacklog: number;
  complete: boolean;
  /**
   * Only on runs that work through the whole backlog, that a person stopped, or that broke off. Those
   * that broke off usually have no other field of this result.
   */
  continuation?: PipelineRunContinuation;
};
