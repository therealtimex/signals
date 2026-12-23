import type { PipelineChainPosition, PipelineRunResult } from "@/lib/workflows/pipeline/types";

export type PipelineRunContext = {
  backlogTotal: number;
  batchSize: number;
  selectedCount: number;
  chain: PipelineChainPosition | null;
  isStopRequested: boolean;
  /** Null while the run works, and when it broke off before it could count. */
  result: PipelineRunResult | null;
};

export function parsePipelineRunContext(run: {
  config: string | null;
  result: string | null;
}): PipelineRunContext | null {
  try {
    const config = JSON.parse(run.config ?? "{}") as {
      pipeline?: unknown;
      backlogTotal?: number;
      batchSize?: number;
      selectedContactIds?: string[];
      chain?: PipelineChainPosition;
      stopRequestedAt?: number;
    };
    if (!config.pipeline) return null;

    const result = JSON.parse(run.result ?? "{}") as Partial<PipelineRunResult>;
    return {
      backlogTotal: config.backlogTotal ?? 0,
      batchSize: config.batchSize ?? 0,
      selectedCount: config.selectedContactIds?.length ?? config.batchSize ?? 0,
      chain: config.chain ?? null,
      isStopRequested: config.stopRequestedAt != null,
      result: typeof result.processed === "number" ? (result as PipelineRunResult) : null,
    };
  } catch {
    return null;
  }
}
