import type {
  SnowballCandidateStats,
  SnowballCandidateView,
} from "@/lib/workflows/snowball-candidates";
import type { CandidateStatusParam } from "@/lib/workflows/snowball-candidate-filter";
import type { SnowballCandidatePromotionPreview } from "@/lib/workflows/snowball-candidate-bulk";
import type { WorkflowRunAgentThread } from "@/lib/workflows/workflow-run-agent-thread";

export type QuarantineStatusFilter = CandidateStatusParam;

export type QuarantineCandidateItem = SnowballCandidateView & {
  version: string;
  promotion: SnowballCandidatePromotionPreview;
  runStatus: string | null;
  agentThread: WorkflowRunAgentThread;
};

export type QuarantinePageStats = SnowballCandidateStats;
