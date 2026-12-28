"use client";

import { useCallback, useReducer, useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Loader2, Play, X } from "lucide-react";
import Link from "next/link";
import {
  PROFILE_PIPELINE_DEFAULT_BATCH,
  PROFILE_PIPELINE_MAX_BATCH,
  clampPipelineBatchSize,
  readRunLimitFromTemplateConfig,
} from "@/app/dashboard/workflows/activate-dialog.utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ORG_DEDUPE_TIER_PRESETS,
  isOrgDedupeTemplateConfig,
  readOrgDedupeControls,
} from "@/lib/orgs/dedupe/template";
import { PipelineRunNotes } from "@/app/dashboard/workflows/pipeline-run-notes";
import { SocialPatrolFields } from "@/app/dashboard/workflows/social-patrol-fields";
import { ProfilePublishFields } from "@/app/dashboard/workflows/profile-publish-fields";
import { ContactNurtureFields } from "@/app/dashboard/workflows/contact-nurture-fields";
import { NetworkSnowballFields } from "@/app/dashboard/workflows/network-snowball-fields";
import type { SnowballSourceLaunchReadiness } from "@/app/dashboard/workflows/network-snowball-event-fields";
import {
  buildSocialPatrolRunConfig,
  isSocialPatrolTemplateConfig,
  readSocialPatrolConfig,
} from "@/lib/workflows/social-patrol";
import {
  buildProfilePublishRunConfig,
  isProfilePublishTemplateConfig,
  readProfilePublishConfig,
} from "@/lib/workflows/profile-publish";
import {
  buildContactNurtureRunConfig,
  isContactNurtureTemplateConfig,
  readContactNurtureConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import {
  applyNurtureApprovalGate,
  resolveNurtureApprovalGate,
} from "@/lib/workflows/nurture-approval-gate";
import {
  buildNetworkSnowballRunConfig,
  isNetworkSnowballTemplateConfig,
  readNetworkSnowballConfig,
} from "@/lib/workflows/network-snowball";
import { NurtureStartWarning } from "@/app/dashboard/workflows/nurture-start-warning";
import { EventParticipantReport } from "@/components/event-participant-report";
import { RUN_WAITS_TEXT } from "@/lib/workflows/run-waits-text";
import {
  AccountObjectiveFields,
  useSavedObjectiveBriefs,
} from "@/app/dashboard/workflows/account-objective-fields";
import {
  BRIEF_NAME_FORMAT_ERROR,
  BRIEF_OUTCOME_ERROR,
  RUN_REFUSED_TITLE,
  SAVED_BRIEF_OUTCOME_ERROR,
  TEMPLATE_CHANGED_NOTE,
  TEMPLATE_DEFAULT_NOTE,
  briefNameExistsError,
  briefPath,
  buildAccountObjectiveRunInput,
  emptyObjectiveDraft,
  launchedObjectiveLine,
  objectiveDraftFromTemplate,
  refusalText,
  sameObjectiveDraft,
  validateObjectiveDraft,
  type ObjectiveDraft,
  type ObjectiveFieldErrors,
  type ObjectiveMentionsView,
} from "@/app/dashboard/workflows/account-objective-copy";
import { parseObjectiveBrief } from "@/lib/writing/objective-brief";
import type { ObjectiveBriefPreview } from "@/lib/writing/account-objective";

interface Template {
  id: string;
  name: string;
  description: string | null;
  templateType: string;
  systemPrompt: string | null;
  targetPersona: string | null;
  config: string;
}

interface ActivateDialogProps {
  template: Template;
  open: boolean;
  onClose: () => void;
}

type PipelineBacklogPreview = {
  backlogTotal: number;
  batchSize: number;
  hasXAccount: boolean;
};

function parseTemplateConfig(config: string): Record<string, unknown> {
  try {
    return JSON.parse(config || "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}

function isPipelineTemplateConfig(config: string): boolean {
  return Boolean(parseTemplateConfig(config).pipeline);
}

interface DialogState {
  running: boolean;
  error: string | null;
  /** Heading for the red box, e.g. "Signals didn't start the run" for a refused objective. */
  errorTitle: string | null;
  threadPath: string | null;
  /** The run waits until the agent of the template is done with another one (#556). */
  isWaiting: boolean;
  workflowRunId: string | null;
  eventReportCapability: string | null;
  backlog: PipelineBacklogPreview | null;
  backlogLoading: boolean;
  pipelineBatchSize: number;
  /** Go on with the next batch until the backlog is done (#183). */
  isWholeBacklog: boolean;
  freshThread: boolean;
  systemPrompt: string;
  patrol: ReturnType<typeof readSocialPatrolConfig>;
  profilePublish: ReturnType<typeof readProfilePublishConfig>;
  contactNurture: ReturnType<typeof readContactNurtureConfig>;
  snowball: ReturnType<typeof readNetworkSnowballConfig>;
  limits: ReturnType<typeof readRunLimitFromTemplateConfig>;
  /** Run objective (#549), Contact Relationship Nurture only. */
  objective: ObjectiveDraft;
  /** The template's default objective; untouched, it is not sent (the server records the default). */
  objectiveTemplateDefault: ObjectiveDraft | null;
  objectiveErrors: ObjectiveFieldErrors;
  /** "Objective attached: …" once the run launched. */
  launchedObjective: string | null;
  /** Saved briefs the server reported missing; they leave the select. */
  hiddenSavedPaths: string[];
  /** A brief saved by an earlier attempt in this dialog, so a retry does not hit 409 on itself. */
  savedBrief: { name: string; text: string } | null;
}

type DialogAction =
  | { type: "START_RUN" }
  | {
      type: "RUN_SUCCESS";
      workflowRunId?: string;
      threadPath?: string;
      isWaiting?: boolean;
      eventReportCapability?: string;
      launchedObjective?: string | null;
    }
  | { type: "RUN_ERROR"; error: string; title?: string; workflowRunId?: string; eventReportCapability?: string }
  | { type: "SET_OBJECTIVE"; objective: ObjectiveDraft }
  | { type: "OBJECTIVE_FIELD_ERRORS"; errors: ObjectiveFieldErrors }
  | { type: "OBJECTIVE_BRIEF_SAVED"; name: string; text: string }
  | { type: "SAVED_BRIEF_MISSING"; path: string }
  | { type: "SET_BACKLOG_LOADING"; loading: boolean }
  | { type: "SET_BACKLOG"; backlog: PipelineBacklogPreview | null; batchSize?: number }
  | { type: "SET_PIPELINE_BATCH_SIZE"; batchSize: number }
  | { type: "SET_WHOLE_BACKLOG"; isWholeBacklog: boolean }
  | { type: "SET_FRESH_THREAD"; freshThread: boolean }
  | { type: "SET_SYSTEM_PROMPT"; systemPrompt: string }
  | { type: "SET_PATROL"; patrol: ReturnType<typeof readSocialPatrolConfig> }
  | { type: "SET_PROFILE_PUBLISH"; profilePublish: ReturnType<typeof readProfilePublishConfig> }
  | { type: "SET_CONTACT_NURTURE"; contactNurture: ReturnType<typeof readContactNurtureConfig> }
  | { type: "SET_NETWORK_SNOWBALL"; snowball: ReturnType<typeof readNetworkSnowballConfig> }
  | {
      type: "SET_LIMIT";
      key: keyof ReturnType<typeof readRunLimitFromTemplateConfig>;
      value: string;
    };

function initDialogState(template: Template): DialogState {
  const config = parseTemplateConfig(template.config);
  const contactNurture = applyNurtureApprovalGate(
    readContactNurtureConfig(config),
    resolveNurtureApprovalGate(null),
  );
  const storedSnowball = readNetworkSnowballConfig(config);
  const snowball = {
    ...storedSnowball,
    // Interactive launch consent is per-run. A saved/legacy opt-in is never carried forward.
    participantAccess: { ...storedSnowball.participantAccess, enabled: false },
  };
  const objectiveTemplateDefault = objectiveDraftFromTemplate(config.accountObjective);
  return {
    running: false,
    error: null,
    errorTitle: null,
    threadPath: null,
    isWaiting: false,
    workflowRunId: null,
    eventReportCapability: null,
    backlog: null,
    backlogLoading: false,
    pipelineBatchSize: PROFILE_PIPELINE_DEFAULT_BATCH,
    isWholeBacklog: false,
    freshThread: false,
    systemPrompt: template.systemPrompt ?? "",
    patrol: readSocialPatrolConfig(config),
    profilePublish: readProfilePublishConfig(config),
    contactNurture,
    snowball,
    limits: readRunLimitFromTemplateConfig(config),
    objective: objectiveTemplateDefault ?? emptyObjectiveDraft(),
    objectiveTemplateDefault,
    objectiveErrors: {},
    launchedObjective: null,
    hiddenSavedPaths: [],
    savedBrief: null,
  };
}

function dialogReducer(state: DialogState, action: DialogAction): DialogState {
  switch (action.type) {
    case "START_RUN":
      return {
        ...state,
        running: true,
        error: null,
        errorTitle: null,
        threadPath: null,
        workflowRunId: null,
        eventReportCapability: null,
        objectiveErrors: {},
      };
    case "RUN_SUCCESS":
      return {
        ...state,
        running: false,
        error: null,
        errorTitle: null,
        workflowRunId: action.workflowRunId ?? null,
        threadPath: action.threadPath ?? null,
        isWaiting: action.isWaiting ?? false,
        eventReportCapability: action.eventReportCapability ?? null,
        launchedObjective: action.launchedObjective ?? null,
      };
    case "RUN_ERROR":
      return {
        ...state,
        running: false,
        error: action.error,
        errorTitle: action.title ?? null,
        threadPath: null,
        workflowRunId: action.workflowRunId ?? null,
        eventReportCapability: action.eventReportCapability ?? null,
      };
    case "SET_BACKLOG_LOADING":
      return { ...state, backlogLoading: action.loading };
    case "SET_BACKLOG":
      return {
        ...state,
        backlog: action.backlog,
        backlogLoading: false,
        ...(action.batchSize !== undefined ? { pipelineBatchSize: action.batchSize } : {}),
      };
    case "SET_PIPELINE_BATCH_SIZE":
      return { ...state, pipelineBatchSize: action.batchSize };
    case "SET_WHOLE_BACKLOG":
      return { ...state, isWholeBacklog: action.isWholeBacklog };
    case "SET_FRESH_THREAD":
      return { ...state, freshThread: action.freshThread };
    case "SET_SYSTEM_PROMPT":
      return { ...state, systemPrompt: action.systemPrompt };
    case "SET_PATROL":
      return { ...state, patrol: action.patrol };
    case "SET_PROFILE_PUBLISH":
      return { ...state, profilePublish: action.profilePublish };
    case "SET_CONTACT_NURTURE":
      return { ...state, contactNurture: action.contactNurture };
    case "SET_NETWORK_SNOWBALL":
      return { ...state, snowball: action.snowball };
    case "SET_LIMIT":
      return { ...state, limits: { ...state.limits, [action.key]: action.value } };
    case "SET_OBJECTIVE":
      return { ...state, objective: action.objective, objectiveErrors: {} };
    case "OBJECTIVE_FIELD_ERRORS":
      return { ...state, running: false, objectiveErrors: action.errors };
    case "OBJECTIVE_BRIEF_SAVED":
      return { ...state, savedBrief: { name: action.name, text: action.text } };
    case "SAVED_BRIEF_MISSING":
      return {
        ...state,
        hiddenSavedPaths: [...state.hiddenSavedPaths, action.path],
        objective: { ...state.objective, mode: "write", savedPath: null },
      };
    default:
      return state;
  }
}

export function ActivateDialog({ template, open, onClose }: ActivateDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      {open && (
        <ActivateDialogContent
          key={template.id}
          template={template}
          onClose={onClose}
        />
      )}
    </Dialog>
  );
}

export function ActivateDialogPipelineBacklog({
  backlog,
  backlogLoading,
  pipelineRunDisabled,
  pipelineBatchSize,
  pipelineBatchMax,
  isWholeBacklog,
  onBatchSizeChange,
  onWholeBacklogChange,
}: {
  backlog: PipelineBacklogPreview | null;
  backlogLoading: boolean;
  pipelineRunDisabled: boolean;
  pipelineBatchSize: number;
  pipelineBatchMax: number;
  isWholeBacklog: boolean;
  onBatchSizeChange: (value: number) => void;
  onWholeBacklogChange: (isWholeBacklog: boolean) => void;
}) {
  const isMoreThanOneBatch = backlog !== null && backlog.backlogTotal > pipelineBatchSize;
  return (
    <div className="rounded-lg bg-muted/50 p-3 text-sm">
      {backlogLoading ? (
        <span className="text-muted-foreground">Loading backlog…</span>
      ) : backlog ? (
        pipelineRunDisabled ? (
          <span>All contacts are up to date</span>
        ) : (
          <div className="space-y-3">
            <p>
              <strong>{backlog.backlogTotal}</strong> contacts need profile work ·
              weakest scores first
            </p>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="pipeline-batch-size" className="text-xs">
                  {isWholeBacklog && isMoreThanOneBatch ? "Contacts in each batch" : "Contacts this run"}
                </Label>
                <span className="text-xs font-medium tabular-nums">
                  {pipelineBatchSize}
                </span>
              </div>
              <input
                id="pipeline-batch-size"
                type="range"
                min={1}
                max={pipelineBatchMax}
                step={1}
                value={pipelineBatchSize}
                onChange={(e) => onBatchSizeChange(Number(e.target.value))}
                className="h-2 w-full cursor-pointer accent-primary"
              />
              <p className="text-xs text-muted-foreground">
                Up to {pipelineBatchMax} per run
              </p>
            </div>
            {isMoreThanOneBatch && (
              <div className="flex items-center gap-2">
                <Switch
                  id="pipeline-whole-backlog"
                  size="sm"
                  checked={isWholeBacklog}
                  onCheckedChange={onWholeBacklogChange}
                />
                <Label htmlFor="pipeline-whole-backlog" className="text-xs">
                  Go on until all {backlog.backlogTotal} are done
                </Label>
              </div>
            )}
            <PipelineRunNotes
              contactCount={backlog.backlogTotal}
              hasXAccount={backlog.hasXAccount}
              isWholeBacklog={isMoreThanOneBatch}
            />
          </div>
        )
      ) : (
        <span className="text-muted-foreground">Could not load backlog preview</span>
      )}
    </div>
  );
}

function ActivateDialogRunStatus({
  isPipeline,
  waitingMessage,
  workflowRunId,
  threadPath,
  eventReportCapability,
  objectiveLine,
  boxRef,
}: {
  isPipeline: boolean;
  waitingMessage: string | null;
  workflowRunId: string | null;
  threadPath: string | null;
  eventReportCapability: string | null;
  objectiveLine: string | null;
  boxRef: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div
      ref={boxRef}
      tabIndex={-1}
      data-testid="activate-run-status"
      className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-100 space-y-2"
    >
      {isPipeline ? (
        <p>Profile pipeline run started.</p>
      ) : (
        <p>{waitingMessage ?? "Agent launched in RealTimeX."}</p>
      )}
      {objectiveLine ? <p className="break-words" data-testid="activate-objective-line">{objectiveLine}</p> : null}
      {workflowRunId && (
        <Link
          href={`/dashboard/workflows/${workflowRunId}`}
          className="text-xs font-medium underline"
        >
          View run details
        </Link>
      )}
      {threadPath && <p className="font-mono text-xs">{threadPath}</p>}
      {workflowRunId && eventReportCapability && (
        <EventParticipantReport
          workflowRunId={workflowRunId}
          capability={eventReportCapability}
          isWaiting={waitingMessage !== null}
        />
      )}
    </div>
  );
}

function ActivateDialogFormFields({
  template,
  limits,
  patrol,
  profilePublish,
  contactNurture,
  snowball,
  systemPrompt,
  freshThread,
  running,
  isPatrol,
  isProfilePublish,
  isContactNurture,
  isNetworkSnowball,
  isOrgDedupe,
  onSnowballSourceReadinessChange,
  objectiveSection,
  dispatch,
}: {
  template: Template;
  limits: DialogState["limits"];
  patrol: DialogState["patrol"];
  profilePublish: DialogState["profilePublish"];
  contactNurture: DialogState["contactNurture"];
  snowball: DialogState["snowball"];
  systemPrompt: string;
  freshThread: boolean;
  running: boolean;
  isPatrol: boolean;
  isOrgDedupe: boolean;
  isProfilePublish: boolean;
  isContactNurture: boolean;
  isNetworkSnowball: boolean;
  onSnowballSourceReadinessChange: (readiness: SnowballSourceLaunchReadiness) => void;
  objectiveSection?: React.ReactNode;
  dispatch: React.Dispatch<DialogAction>;
}) {
  return (
    <>
      {template.templateType === "prospecting" && !isNetworkSnowball && (
        <div className="space-y-2">
          <Label htmlFor="max-results">Max Results</Label>
          <Input
            id="max-results"
            type="number"
            value={limits.maxResults}
            onChange={(e) =>
              dispatch({
                type: "SET_LIMIT",
                key: "maxResults",
                value: e.target.value,
              })
            }
          />
        </div>
      )}

      {template.templateType === "enrichment" && (
        <>
          <div className="space-y-2">
            <Label htmlFor="max-contacts">Max Contacts</Label>
            <Input
              id="max-contacts"
              type="number"
              value={limits.maxContacts}
              onChange={(e) =>
                dispatch({
                  type: "SET_LIMIT",
                  key: "maxContacts",
                  value: e.target.value,
                })
              }
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="max-score">Max Enrichment Score</Label>
            <Input
              id="max-score"
              type="number"
              value={limits.maxEnrichmentScore}
              onChange={(e) =>
                dispatch({
                  type: "SET_LIMIT",
                  key: "maxEnrichmentScore",
                  value: e.target.value,
                })
              }
            />
          </div>
        </>
      )}

      {template.templateType === "pruning" && isOrgDedupe && (
        <>
          <div className="space-y-2">
            <Label htmlFor="org-dedupe-tiers">Detection tiers</Label>
            <Select
              value={limits.orgDedupeTiers}
              onValueChange={(value) =>
                dispatch({ type: "SET_LIMIT", key: "orgDedupeTiers", value })
              }
            >
              <SelectTrigger id="org-dedupe-tiers">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ORG_DEDUPE_TIER_PRESETS.map((preset) => (
                  <SelectItem key={preset.value} value={preset.value}>
                    {preset.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Tier 2 is suggestive — a venture arm or regional office can carry its parent&apos;s
              name. Every candidate is previewed and needs your approval before it merges.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="org-dedupe-limit">Max candidates per run</Label>
            <Input
              id="org-dedupe-limit"
              type="number"
              value={limits.orgDedupeLimit}
              onChange={(e) =>
                dispatch({ type: "SET_LIMIT", key: "orgDedupeLimit", value: e.target.value })
              }
            />
          </div>
        </>
      )}

      {template.templateType === "pruning" && !isOrgDedupe && (
        <>
          <div className="space-y-2">
            <Label htmlFor="company-name">Company Name</Label>
            <Input
              id="company-name"
              placeholder="e.g., Acme Corp"
              value={limits.companyName}
              onChange={(e) =>
                dispatch({
                  type: "SET_LIMIT",
                  key: "companyName",
                  value: e.target.value,
                })
              }
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="inactivity-days">Inactivity Days</Label>
            <Input
              id="inactivity-days"
              type="number"
              value={limits.inactivityDays}
              onChange={(e) =>
                dispatch({
                  type: "SET_LIMIT",
                  key: "inactivityDays",
                  value: e.target.value,
                })
              }
            />
          </div>
        </>
      )}

      {template.templateType === "content" && !isProfilePublish && (
        <>
          <div className="space-y-2">
            <Label htmlFor="topics">Topics / Industries</Label>
            <Input
              id="topics"
              placeholder="AI, fintech, developer tools"
              value={limits.topics}
              onChange={(e) =>
                dispatch({
                  type: "SET_LIMIT",
                  key: "topics",
                  value: e.target.value,
                })
              }
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="tone">Tone</Label>
            <Input
              id="tone"
              placeholder="professional"
              value={limits.tone}
              onChange={(e) =>
                dispatch({
                  type: "SET_LIMIT",
                  key: "tone",
                  value: e.target.value,
                })
              }
            />
          </div>
        </>
      )}

      {isPatrol && (
        <SocialPatrolFields
          value={patrol}
          onChange={(next) => dispatch({ type: "SET_PATROL", patrol: next })}
          disabled={running}
        />
      )}

      {isProfilePublish && (
        <ProfilePublishFields
          value={profilePublish}
          onChange={(next) =>
            dispatch({ type: "SET_PROFILE_PUBLISH", profilePublish: next })
          }
          disabled={running}
        />
      )}

      {isContactNurture && (
        <ContactNurtureFields
          value={contactNurture}
          onChange={(next) =>
            dispatch({ type: "SET_CONTACT_NURTURE", contactNurture: next })
          }
          disabled={running}
          objectiveSection={objectiveSection}
        />
      )}

      {isNetworkSnowball && (
        <NetworkSnowballFields
          value={snowball}
          onChange={(next) =>
            dispatch({ type: "SET_NETWORK_SNOWBALL", snowball: next })
          }
          disabled={running}
          onSourceLaunchReadinessChange={onSnowballSourceReadinessChange}
        />
      )}

      {!isPatrol &&
        !isContactNurture &&
        (template.templateType === "engagement" ||
          template.templateType === "outreach") && (
          <div className="space-y-2">
            <Label htmlFor="max-engagements">Max Engagements</Label>
            <Input
              id="max-engagements"
              type="number"
              value={limits.maxEngagements}
              onChange={(e) =>
                dispatch({
                  type: "SET_LIMIT",
                  key: "maxEngagements",
                  value: e.target.value,
                })
              }
            />
          </div>
        )}

      <Separator />

      <details className="space-y-2">
        <summary className="text-sm font-medium cursor-pointer">
          Instructions (Advanced)
        </summary>
        <div className="pt-2">
          <Textarea
            value={systemPrompt}
            onChange={(e) =>
              dispatch({
                type: "SET_SYSTEM_PROMPT",
                systemPrompt: e.target.value,
              })
            }
            rows={8}
            className="text-xs font-mono"
          />
        </div>
      </details>

      <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
        <div className="space-y-0.5">
          <Label htmlFor="fresh-thread" className="text-sm font-medium">
            Start a new conversation for this run
          </Label>
          <p className="text-xs text-muted-foreground">
            Leave this off to keep the runs of this template together in RealTimeX, one after the
            other. If an agent still works on another one, this run normally waits for it. Turn it on
            to give this run a thread of its own, where an agent can work at the same time.
          </p>
        </div>
        <Switch
          id="fresh-thread"
          checked={freshThread}
          onCheckedChange={(checked) =>
            dispatch({ type: "SET_FRESH_THREAD", freshThread: checked })
          }
          disabled={running}
        />
      </div>
    </>
  );
}

function ActivateDialogContent({
  template,
  onClose,
}: {
  template: Template;
  onClose: () => void;
}) {
  const [state, dispatch] = useReducer(dialogReducer, template, initDialogState);
  const [snowballSourceReadiness, setSnowballSourceReadiness] = useState<SnowballSourceLaunchReadiness>({
    ready: false,
    reason: "preview_pending",
    sourceValue: "",
  });
  const handleSnowballSourceReadiness = useCallback(
    (readiness: SnowballSourceLaunchReadiness) => setSnowballSourceReadiness(readiness),
    [],
  );
  const pipelineBatchSizeTouched = useRef(false);

  const templateConfig = parseTemplateConfig(template.config);
  const isPipeline = isPipelineTemplateConfig(template.config);
  const isPatrol = isSocialPatrolTemplateConfig(templateConfig);
  const isProfilePublish = isProfilePublishTemplateConfig(templateConfig);
  const isContactNurture = isContactNurtureTemplateConfig(templateConfig);
  const isNetworkSnowball = isNetworkSnowballTemplateConfig(templateConfig);
  const isOrgDedupe = isOrgDedupeTemplateConfig(templateConfig);
  const orgDedupeControls = readOrgDedupeControls(templateConfig);

  const {
    running,
    error,
    threadPath,
    isWaiting,
    workflowRunId,
    eventReportCapability,
    backlog,
    backlogLoading,
    pipelineBatchSize,
    isWholeBacklog,
    freshThread,
    systemPrompt,
    patrol,
    profilePublish,
    contactNurture,
    snowball,
    limits,
    errorTitle,
    objective,
    objectiveTemplateDefault,
    objectiveErrors,
    launchedObjective,
    hiddenSavedPaths,
    savedBrief,
  } = state;

  const briefTextRef = useRef<HTMLTextAreaElement | null>(null);
  const editCopyRef = useRef<HTMLButtonElement | null>(null);
  const briefNameRef = useRef<HTMLInputElement | null>(null);
  const mentionListOpenRef = useRef(false);
  const errorBoxRef = useRef<HTMLDivElement | null>(null);
  const launchedBoxRef = useRef<HTMLDivElement | null>(null);
  const lastObjectivePreview = useRef<ObjectiveBriefPreview | null>(null);
  const handleObjectivePreview = useCallback((preview: ObjectiveBriefPreview | null) => {
    lastObjectivePreview.current = preview;
  }, []);
  const loadedSavedBriefs = useSavedObjectiveBriefs(isContactNurture && objective.kind === "commercial");
  const hiddenSaved = new Set(hiddenSavedPaths);
  const savedBriefs = loadedSavedBriefs.filter((brief) => !hiddenSaved.has(brief.path));
  const savedOutcome = objective.mode === "saved"
    ? savedBriefs.find((brief) => brief.path === objective.savedPath)?.outcome
    : undefined;
  const objectiveTemplateNote = objectiveTemplateDefault
    ? sameObjectiveDraft(objective, objectiveTemplateDefault) ? TEMPLATE_DEFAULT_NOTE : TEMPLATE_CHANGED_NOTE
    : null;

  // Focus the first field with an objective error once it is enabled again (contract §7).
  useEffect(() => {
    if (objectiveErrors.brief) briefTextRef.current?.focus();
    else if (objectiveErrors.saved) editCopyRef.current?.focus();
    else if (objectiveErrors.name) briefNameRef.current?.focus();
  }, [objectiveErrors]);

  useEffect(() => {
    if (error) errorBoxRef.current?.focus();
  }, [error]);

  useEffect(() => {
    if (!isPipeline) return;

    const controller = new AbortController();
    dispatch({ type: "SET_BACKLOG_LOADING", loading: true });
    fetch(`/api/workflows/templates/${template.id}/backlog`, {
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) {
          throw new Error("Failed to load backlog");
        }
        return r.json() as Promise<PipelineBacklogPreview & { error?: string }>;
      })
      .then((data) => {
        if (typeof data.backlogTotal === "number" && typeof data.batchSize === "number") {
          dispatch({
            type: "SET_BACKLOG",
            backlog: {
              backlogTotal: data.backlogTotal,
              batchSize: data.batchSize,
              hasXAccount: data.hasXAccount,
            },
            batchSize: pipelineBatchSizeTouched.current
              ? undefined
              : clampPipelineBatchSize(data.batchSize, data.backlogTotal),
          });
        } else {
          dispatch({ type: "SET_BACKLOG_LOADING", loading: false });
        }
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        dispatch({ type: "SET_BACKLOG", backlog: null });
      });

    return () => controller.abort();
  }, [isPipeline, template.id]);

  /** Save the written brief first when "Save as a reusable brief" is on; `false` stops the run. */
  async function saveObjectiveBrief(): Promise<boolean> {
    const name = objective.name.trim();
    if (savedBrief?.name === name && savedBrief.text === objective.text) return true;
    const response = await fetch(`/api/objectives/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      // Never `overwrite`: a 409 is a field error under Name (contract decision 3).
      body: JSON.stringify({ text: objective.text }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { errorCode?: unknown };
      if (response.status === 409 || body.errorCode === "objective_exists") {
        dispatch({ type: "OBJECTIVE_FIELD_ERRORS", errors: { name: briefNameExistsError(name) } });
      } else if (body.errorCode === "invalid_name") {
        dispatch({ type: "OBJECTIVE_FIELD_ERRORS", errors: { name: BRIEF_NAME_FORMAT_ERROR } });
      } else {
        dispatch({
          type: "RUN_ERROR",
          title: RUN_REFUSED_TITLE,
          error: refusalText(response.status === 503 ? "workspace_unavailable" : "invalid", {}) ?? "",
        });
      }
      return false;
    }
    dispatch({ type: "OBJECTIVE_BRIEF_SAVED", name, text: objective.text });
    return true;
  }

  /** "Objective attached: …", from the record the server stamped when it is in the response. */
  function launchedObjectiveFor(workflowRun: unknown, savedNow: string | null): string | null {
    if (!isContactNurture || !objective.kind) return null;
    const run = workflowRun && typeof workflowRun === "object" ? workflowRun as { config?: unknown } : {};
    const config = typeof run.config === "string" ? parseTemplateConfig(run.config) : {};
    const stamped = config.accountObjective as {
      kind?: unknown;
      parsed?: { outcome?: unknown } | null;
      mentions?: unknown;
      brief?: { source?: { kind?: unknown; path?: unknown } } | null;
    } | undefined;
    if (stamped?.kind === "relationship_only") {
      return launchedObjectiveLine({ kind: "relationship_only", outcome: null, view: { mentions: [] }, savedNow: null, fromSaved: null });
    }
    if (stamped?.kind === "commercial" && typeof stamped.parsed?.outcome === "string" && Array.isArray(stamped.mentions)) {
      const source = stamped.brief?.source;
      return launchedObjectiveLine({
        kind: "commercial",
        outcome: stamped.parsed.outcome,
        view: { mentions: stamped.mentions as ObjectiveMentionsView["mentions"] },
        savedNow,
        fromSaved: source?.kind === "saved" && typeof source.path === "string" ? source.path : null,
      });
    }
    const text = objective.mode === "saved" ? null : objective.text;
    return launchedObjectiveLine({
      kind: objective.kind,
      outcome: text === null ? lastObjectivePreview.current?.parsed.outcome ?? null : parseObjectiveBrief(text).outcome,
      view: lastObjectivePreview.current ?? { mentions: [] },
      savedNow,
      fromSaved: objective.mode === "saved" ? objective.savedPath : null,
    });
  }

  async function handleRun() {
    if (isContactNurture) {
      const fieldErrors = validateObjectiveDraft(objective, savedOutcome);
      if (Object.keys(fieldErrors).length) {
        dispatch({ type: "OBJECTIVE_FIELD_ERRORS", errors: fieldErrors });
        return;
      }
    }
    dispatch({ type: "START_RUN" });

    try {
      const config: Record<string, unknown> = {};

      if (isPipeline) {
        const backlogTotal = backlog?.backlogTotal ?? PROFILE_PIPELINE_MAX_BATCH;
        config.batchSize = clampPipelineBatchSize(pipelineBatchSize, backlogTotal);
        // Left out otherwise: then the template decides, as before.
        if (isWholeBacklog && backlogTotal > pipelineBatchSize) {
          config.scheduleDrain = true;
          // The number at the switch. More contacts may be due by now.
          config.maxContacts = backlogTotal;
        }
      } else if (isPatrol) {
        Object.assign(config, buildSocialPatrolRunConfig(patrol));
      } else if (isProfilePublish) {
        Object.assign(config, buildProfilePublishRunConfig(profilePublish));
      } else if (isContactNurture) {
        Object.assign(config, buildContactNurtureRunConfig(contactNurture));
        if (objective.kind === "commercial" && objective.mode === "write" && objective.save) {
          if (!(await saveObjectiveBrief())) return;
        }
        const accountObjective = buildAccountObjectiveRunInput(objective, objectiveTemplateDefault);
        if (accountObjective) config.accountObjective = accountObjective;
      } else if (isNetworkSnowball) {
        Object.assign(config, buildNetworkSnowballRunConfig(snowball));
      } else {
        if (template.templateType === "prospecting") {
          config.maxResults = parseInt(limits.maxResults, 10) || 20;
        }
        if (template.templateType === "enrichment") {
          config.maxContacts = parseInt(limits.maxContacts, 10) || 10;
          config.maxEnrichmentScore = parseInt(limits.maxEnrichmentScore, 10) || 50;
        }
        if (template.templateType === "pruning" && isOrgDedupe) {
          // companyName / inactivityDays belong to the prune templates and mean nothing here;
          // sending them would hand the agent run config it cannot act on.
          const preset = ORG_DEDUPE_TIER_PRESETS.find((p) => p.value === limits.orgDedupeTiers);
          config.orgDedupe = {
            ...orgDedupeControls,
            tiers: preset ? [...preset.tiers] : orgDedupeControls.tiers,
            limit: parseInt(limits.orgDedupeLimit, 10) || orgDedupeControls.limit,
          };
        } else if (template.templateType === "pruning") {
          config.maxContacts = parseInt(limits.maxContacts, 10) || 20;
          config.companyName = limits.companyName || undefined;
          config.inactivityDays = parseInt(limits.inactivityDays, 10) || 365;
        }
        if (template.templateType === "content") {
          const topicsList = limits.topics.split(",").map((t) => t.trim()).filter(Boolean);
          if (topicsList.length > 0) config.topics = topicsList;
          if (limits.tone) config.tone = limits.tone;
        }
        if (template.templateType === "engagement" || template.templateType === "outreach") {
          const maxEng = parseInt(limits.maxEngagements, 10);
          if (maxEng > 0) {
            config.maxEngagements = maxEng;
            config.maxReplies = maxEng;
          }
        }
      }

      const res = await fetch(`/api/workflows/templates/${template.id}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config,
          systemPrompt: systemPrompt !== template.systemPrompt ? systemPrompt : undefined,
          freshThread: freshThread || undefined,
        }),
      });

      if (!res.ok) {
        let errorMsg = "Failed to start agent";
        let failedRunId: string | undefined;
        let failedEventReportCapability: string | undefined;
        let errorTitleText: string | undefined;
        try {
          const data = (await res.json()) as {
            error?: unknown;
            errorCode?: unknown;
            details?: { reason?: string; name?: unknown; path?: unknown };
            workflowRunId?: string;
            eventReportCapability?: { token?: string };
          };
          if (typeof data.error === "string") errorMsg = data.error;
          failedRunId = data.workflowRunId;
          failedEventReportCapability = data.eventReportCapability?.token;
          if (data.errorCode === "invalid_account_objective") {
            // Contract §1.5: every entry is kept; the copy keys off `details.reason`.
            const reason = data.details?.reason;
            if (reason === "outcome_missing") {
              dispatch({
                type: "OBJECTIVE_FIELD_ERRORS",
                errors: objective.mode === "saved"
                  ? { saved: SAVED_BRIEF_OUTCOME_ERROR }
                  : { brief: BRIEF_OUTCOME_ERROR },
              });
              return;
            }
            if (reason === "saved_brief_not_found" && objective.mode === "saved" && objective.savedPath) {
              dispatch({ type: "SAVED_BRIEF_MISSING", path: objective.savedPath });
            }
            errorTitleText = RUN_REFUSED_TITLE;
            errorMsg = refusalText(reason, data.details ?? {}) ?? errorMsg;
          }
        } catch {
          // ignore json parse error on non-ok status
        }
        dispatch({
          type: "RUN_ERROR",
          error: errorMsg,
          title: errorTitleText,
          workflowRunId: failedRunId,
          eventReportCapability: failedEventReportCapability,
        });
        return;
      }

      const data = (await res.json().catch(() => ({}))) as {
        threadPath?: string;
        workflowRunId?: string;
        workflowRun?: unknown;
        waiting?: unknown;
        eventReportCapability?: { token?: string };
      };

      dispatch({
        type: "RUN_SUCCESS",
        workflowRunId: data.workflowRunId,
        threadPath: data.threadPath,
        isWaiting: Boolean(data.waiting),
        eventReportCapability: data.eventReportCapability?.token,
        launchedObjective: launchedObjectiveFor(
          data.workflowRun,
          objective.kind === "commercial" && objective.mode === "write" && objective.save
            ? briefPath(objective.name.trim())
            : null,
        ),
      });
    } catch {
      dispatch({
        type: "RUN_ERROR",
        error: "Failed to start agent",
      });
    }
  }

  const runLaunched = !error && Boolean(threadPath || workflowRunId);
  // Contract §1.5: after a launch, focus moves to the confirmation box (then View run details).
  useEffect(() => {
    if (runLaunched) launchedBoxRef.current?.focus();
  }, [runLaunched]);
  // A nurture run must say what it is for before it can start (contract decision 5).
  const objectiveRunDisabled = isContactNurture && !objective.kind;
  const pipelineRunDisabled =
    isPipeline &&
    (backlogLoading || backlog == null || backlog.backlogTotal === 0);
  // A patrol shift acts as a real profile — it cannot start without one.
  const patrolRunDisabled = isPatrol && !patrol.targetId;
  // Publishing needs at least one profile to publish to.
  const profilePublishRunDisabled =
    isProfilePublish && profilePublish.targetIds.length === 0;
  const networkSnowballRunDisabled =
    isNetworkSnowball &&
    (!snowball.seedValue.trim() ||
      ((snowball.seedType === "source_url" || snowball.seedType === "event_url")
        && (!snowballSourceReadiness.ready
          || snowballSourceReadiness.sourceValue !== snowball.seedValue.trim())) ||
      (snowball.participantAccess.enabled &&
        !snowball.participantAccess.browserSessionName.trim()));
  const networkSnowballDisabledLabel = !snowball.seedValue.trim()
    ? "Add a seed"
    : snowballSourceReadiness.reason === "preview_pending"
        || snowballSourceReadiness.sourceValue !== snowball.seedValue.trim()
      ? "Checking source…"
      : snowballSourceReadiness.reason === "invalid_source"
        ? "Fix source link"
        : snowballSourceReadiness.reason === "crm_target_pending"
          ? "Checking write identity…"
          : snowballSourceReadiness.reason === "crm_target_unavailable"
            ? "Write identity unavailable"
        : snowballSourceReadiness.reason === "sessions_pending"
          ? "Checking sessions…"
          : "Select running session";
  const pipelineBatchMax = backlog
    ? Math.min(PROFILE_PIPELINE_MAX_BATCH, Math.max(1, backlog.backlogTotal))
    : PROFILE_PIPELINE_MAX_BATCH;

  function handlePipelineBatchSizeChange(nextValue: number) {
    pipelineBatchSizeTouched.current = true;
    if (backlog) {
      dispatch({
        type: "SET_PIPELINE_BATCH_SIZE",
        batchSize: clampPipelineBatchSize(nextValue, backlog.backlogTotal),
      });
      return;
    }
    dispatch({
      type: "SET_PIPELINE_BATCH_SIZE",
      batchSize: Math.min(Math.max(1, Math.floor(nextValue)), PROFILE_PIPELINE_MAX_BATCH),
    });
  }

  return (
    <DialogContent
      showCloseButton={false}
      className="sm:max-w-2xl max-h-[85vh] p-0 flex flex-col overflow-hidden gap-0"
      onEscapeKeyDown={(event) => {
        // Esc closes the `@` list, not the dialog (contract §1.3).
        if (mentionListOpenRef.current) event.preventDefault();
      }}
    >
      <div className="flex flex-col gap-1.5 p-6 pb-4 border-b shrink-0 bg-background">
        <div className="flex items-center justify-between gap-4">
          <DialogTitle className="text-lg font-semibold leading-none">
            {template.name}
          </DialogTitle>
          <DialogClose asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 rounded-md opacity-70 hover:opacity-100 -mr-2"
              onClick={onClose}
            >
              <X className="h-4 w-4" />
              <span className="sr-only">Close</span>
            </Button>
          </DialogClose>
        </div>
        {template.description && (
          <DialogDescription className="text-sm text-muted-foreground">
            {template.description}
          </DialogDescription>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-6 space-y-4">
        {isPipeline && !runLaunched && (
          <ActivateDialogPipelineBacklog
            backlog={backlog}
            backlogLoading={backlogLoading}
            pipelineRunDisabled={pipelineRunDisabled}
            pipelineBatchSize={pipelineBatchSize}
            pipelineBatchMax={pipelineBatchMax}
            isWholeBacklog={isWholeBacklog}
            onBatchSizeChange={handlePipelineBatchSizeChange}
            onWholeBacklogChange={(value) => dispatch({ type: "SET_WHOLE_BACKLOG", isWholeBacklog: value })}
          />
        )}

        {template.targetPersona && !isPipeline && (
          <div className="rounded-lg bg-muted/50 p-3">
            <p className="text-xs font-medium text-muted-foreground mb-1">Audience / scope</p>
            <p className="text-sm">{template.targetPersona}</p>
          </div>
        )}

        {runLaunched && (
          <ActivateDialogRunStatus
            isPipeline={isPipeline}
            waitingMessage={isWaiting ? RUN_WAITS_TEXT : null}
            workflowRunId={workflowRunId}
            threadPath={threadPath}
            eventReportCapability={eventReportCapability}
            objectiveLine={launchedObjective}
            boxRef={launchedBoxRef}
          />
        )}

        {!runLaunched && !isPipeline && (
          <ActivateDialogFormFields
            template={template}
            limits={limits}
            patrol={patrol}
            profilePublish={profilePublish}
            contactNurture={contactNurture}
            snowball={snowball}
            systemPrompt={systemPrompt}
            freshThread={freshThread}
            running={running}
            isPatrol={isPatrol}
            isProfilePublish={isProfilePublish}
            isContactNurture={isContactNurture}
            isNetworkSnowball={isNetworkSnowball}
            isOrgDedupe={isOrgDedupe}
            onSnowballSourceReadinessChange={handleSnowballSourceReadiness}
            objectiveSection={isContactNurture ? (
              <AccountObjectiveFields
                draft={objective}
                onChange={(next) => dispatch({ type: "SET_OBJECTIVE", objective: next })}
                errors={objectiveErrors}
                savedBriefs={savedBriefs}
                templateNote={objectiveTemplateNote}
                disabled={running}
                briefTextRef={briefTextRef}
                editCopyRef={editCopyRef}
                nameRef={briefNameRef}
                mentionListOpenRef={mentionListOpenRef}
                onPreviewChange={handleObjectivePreview}
              />
            ) : undefined}
            dispatch={dispatch}
          />
        )}

        {error && (
          <div
            ref={errorBoxRef}
            tabIndex={-1}
            data-testid="activate-run-error"
            className="space-y-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
          >
            {errorTitle ? <p className="font-medium">{errorTitle}</p> : null}
            <p>{error}</p>
            {workflowRunId && eventReportCapability && (
              <EventParticipantReport
                workflowRunId={workflowRunId}
                capability={eventReportCapability}
              />
            )}
          </div>
        )}
      </div>

      {isContactNurture && !runLaunched && (
        <NurtureStartWarning templateId={template.id} targetId={contactNurture.targetId} />
      )}
      <div className="p-4 px-6 border-t shrink-0 bg-background/95 backdrop-blur flex justify-end gap-2">
        <Button variant="outline" onClick={onClose} disabled={running}>
          {runLaunched ? "Close" : "Cancel"}
        </Button>
        {!runLaunched && (
          <Button
            onClick={handleRun}
            disabled={
              running ||
              pipelineRunDisabled ||
              patrolRunDisabled ||
              profilePublishRunDisabled ||
              networkSnowballRunDisabled ||
              objectiveRunDisabled
            }
          >
            {running ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-2 h-4 w-4" />
            )}
            {running
              ? "Launching..."
              : pipelineRunDisabled
                ? "All contacts are up to date"
                : objectiveRunDisabled
                  ? "Choose what this run is for"
                : patrolRunDisabled || profilePublishRunDisabled
                  ? "Select an acting profile"
                  : networkSnowballRunDisabled
                    ? networkSnowballDisabledLabel
                  : isPipeline
                    ? "Run"
                    : isPatrol
                      ? "Start patrol shift"
                      : isProfilePublish
                        ? "Draft & publish"
                        : "Run Agent"}
          </Button>
        )}
      </div>
    </DialogContent>
  );
}
