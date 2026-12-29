import type { RejectedCompany } from "@/lib/orgs/rejected-links";
import type { WorkflowType } from "@/lib/workflows/types";

/** Search provider for web search routing. */
export type SearchProvider = "serper" | "tavily";

/** Configuration for an agent workflow run. */
export interface AgentRunConfig {
  templateId?: string;
  workflowType: WorkflowType;
  systemPrompt?: string;
  maxSteps?: number;
  model?: string;
  config?: Record<string, unknown>;
}

/** Result of a URL fetch operation. */
export interface UrlFetchResult {
  url: string;
  title: string;
  description: string;
  content: string;
  contentLength: number;
  needsBrowser: boolean;
}

/** A single web search result. */
export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** Result of a web search operation. */
export interface WebSearchResult {
  query: string;
  results: SearchResult[];
  totalResults: number;
  provider?: SearchProvider;
  /** AI-generated summary (Tavily only). */
  answer?: string;
}

/** What a field needs before `enrich_contact` can store it (#749). */
export type EnrichDependency = "company" | "platform_identity" | "organization" | "owner" | "evidence";

/** A job of the contact, as `get_contact` shows it. */
export interface EnrichedJob {
  /** Left out for an organization that a dry run would create. */
  orgId?: string;
  orgName?: string;
  title: string | null;
  startedAt: number | null;
  endedAt: number | null;
  isCurrent: boolean;
}

/** What happened to one field of the call, read from the rows before and after the write (#749). */
export interface EnrichFieldResult {
  field: string;
  /** Position in `observedEmails` or `employmentObservations`. */
  index?: number;
  outcome: "written" | "already_present" | "kept_existing" | "missing_dependency" | "refused";
  missing?: EnrichDependency;
  reason?: "blank" | "is_owner" | "not_stored" | "rejected_company";
  /** With `rejected_company`: which one, and why (#747). */
  rejectedCompany?: RejectedCompany;
  /** The value stored now. Never one that `get_contact` doesn't show. */
  stored?: string;
  /** Of `tags` and `aliases`. */
  added?: string[];
  alreadyPresent?: string[];
  /** Keys of `metadata` that are stored now, whether or not they were there before. */
  keys?: string[];
  /** Sent, but not in the row after the write. */
  notStored?: string[];
  /** Parts of an observation that were written, or that keep another stored value. */
  changed?: string[];
  kept?: string[];
  job?: EnrichedJob;
  /** Whether this call stored the evidence that was sent for the field (#847). */
  evidence?: "stored" | "not_stored";
}

/** An organization that a job in the call needed. */
export interface EnrichOrgResult {
  /** The name as it was sent. */
  name: string;
  result: "found" | "created" | "not_created";
  orgId?: string;
  storedName?: string;
}

/** Result of enriching a contact. */
export interface EnrichContactResult {
  contactId: string;
  contactName: string;
  fieldsUpdated: string[];
  /** Inputs that were not stored, with the reason. Absent when every input was handled. */
  warnings?: string[];
  previousScore: number;
  newScore: number;
  emailsObserved: number;
  experiencesUpserted: number;
  /** One entry per field sent, and one per item of the two observation lists. */
  fields?: EnrichFieldResult[];
  organizations?: EnrichOrgResult[];
}

/** Result of engaging with a post via browser automation. */
export interface EngagePostResult {
  success: boolean;
  action: "like" | "reply" | "retweet";
  platform: "x" | "linkedin";
  postUrl: string;
  error?: string;
}

/** Routing strategy for a URL. */
export type FetchStrategy = "url_fetch" | "browser_scrape";

/** Result of the routing decision. */
export interface RoutingDecision {
  url: string;
  strategy: FetchStrategy;
  reason: string;
}

/** Cost rates for Claude models (per 1M tokens). */
export const MODEL_COST_RATES: Record<string, { input: number; output: number }> = {
  "claude-sonnet-4-5-20250929": { input: 3.0, output: 15.0 },
  "claude-haiku-4-5-20251001": { input: 0.80, output: 4.0 },
};

/** Default model for agent workflows. */
export const DEFAULT_AGENT_MODEL = "claude-sonnet-4-5-20250929";
