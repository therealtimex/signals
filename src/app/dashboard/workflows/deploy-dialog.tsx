"use client";

import { useEffect, useReducer } from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Loader2, Rocket, Save, X } from "lucide-react";
import { SnowballSeedScoutFields } from "@/app/dashboard/workflows/snowball-seed-scout-fields";
import {
  buildSnowballSeedScoutDeployConfig,
  readSnowballSeedScoutConfig,
} from "@/lib/workflows/snowball-seed-scout";
import {
  formatDeployedAt,
  isSnowballSeedScoutTemplate,
} from "@/app/dashboard/workflows/deploy-dialog.utils";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { useSnowballDeployment } from "@/app/dashboard/workflows/use-snowball-deployment";

interface Template {
  id: string;
  name: string;
  description: string | null;
  config: string;
}

interface DeployDialogProps {
  template: Template;
  open: boolean;
  onClose: () => void;
}

type DialogState = {
  loading: boolean;
  saving: boolean;
  deploying: boolean;
  error: string | null;
  deployedAt: string | null;
  workspaceSlug: string | null;
  /** What the user should know about the workspace's heartbeat, from the server. */
  heartbeatNotes: string[];
  scout: ReturnType<typeof readSnowballSeedScoutConfig>;
};

type DialogAction =
  | { type: "SET_SCOUT"; scout: DialogState["scout"] }
  | { type: "SET_LOADING"; loading: boolean }
  | { type: "SET_SAVING"; saving: boolean }
  | { type: "SET_DEPLOYING"; deploying: boolean }
  | { type: "SET_ERROR"; error: string | null }
  | { type: "SET_HEARTBEAT_NOTES"; notes: string[] }
  | {
      type: "DEPLOY_SUCCESS";
      deployedAt: string;
      workspaceSlug: string;
    };

function initState(template: Template): DialogState {
  const config = parseTemplateConfig(template.config);
  return {
    loading: false,
    saving: false,
    deploying: false,
    error: null,
    deployedAt: null,
    workspaceSlug: null,
    heartbeatNotes: [],
    scout: readSnowballSeedScoutConfig(config),
  };
}

function reducer(state: DialogState, action: DialogAction): DialogState {
  switch (action.type) {
    case "SET_SCOUT":
      return { ...state, scout: action.scout };
    case "SET_LOADING":
      return { ...state, loading: action.loading };
    case "SET_SAVING":
      return { ...state, saving: action.saving };
    case "SET_DEPLOYING":
      return { ...state, deploying: action.deploying };
    case "SET_ERROR":
      return { ...state, error: action.error };
    case "SET_HEARTBEAT_NOTES":
      return { ...state, heartbeatNotes: action.notes };
    case "DEPLOY_SUCCESS":
      return {
        ...state,
        deployedAt: action.deployedAt,
        workspaceSlug: action.workspaceSlug,
        error: null,
      };
    default:
      return state;
  }
}

/** What the server said about the workspace's heartbeat after a deploy, save or load. */
export function HeartbeatNotes({ notes }: { notes: string[] }) {
  return (
    <div role="status" className="shrink-0">
      {notes.length > 0 && (
        <div className="max-h-[30vh] space-y-1 overflow-y-auto border-t px-6 py-3 text-sm break-words">
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}
    </div>
  );
}

function DeployDialogContent({
  template,
  onClose,
}: {
  template: Template;
  onClose: () => void;
}) {
  const [state, dispatch] = useReducer(reducer, template, initState);
  const isDeployed = Boolean(state.deployedAt);

  const deploymentLoad = useSnowballDeployment(template.id);

  useEffect(() => {
    dispatch({ type: "SET_LOADING", loading: deploymentLoad.status === "loading" });
    if (deploymentLoad.status === "error") {
      dispatch({ type: "SET_ERROR", error: deploymentLoad.error });
      return;
    }
    if (deploymentLoad.status !== "ready" || !deploymentLoad.deployment) return;

    const deployment = deploymentLoad.deployment;
    dispatch({ type: "SET_HEARTBEAT_NOTES", notes: deploymentLoad.heartbeatNotes });
    dispatch({
      type: "SET_SCOUT",
      scout: readSnowballSeedScoutConfig(deployment),
    });
    if (typeof deployment.deployedAt === "string") {
      dispatch({
        type: "DEPLOY_SUCCESS",
        deployedAt: deployment.deployedAt,
        workspaceSlug: "signals",
      });
    }
  }, [deploymentLoad]);

  const deployConfig = buildSnowballSeedScoutDeployConfig(state.scout);

  const handleDeploy = async (action: "deploy" | "undeploy") => {
    dispatch({ type: "SET_DEPLOYING", deploying: true });
    dispatch({ type: "SET_ERROR", error: null });
    try {
      const res = await fetch(`/api/workflows/templates/${template.id}/deploy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, config: deployConfig }),
      });
      const payload = await res.json();
      if (!res.ok) {
        throw new Error(payload.error || "Deploy failed");
      }
      dispatch({ type: "SET_HEARTBEAT_NOTES", notes: payload.heartbeat?.notes ?? [] });
      if (action === "deploy" && payload.deployment?.deployedAt) {
        dispatch({
          type: "DEPLOY_SUCCESS",
          deployedAt: payload.deployment.deployedAt,
          workspaceSlug: payload.workspaceSlug ?? "signals",
        });
      } else if (action === "undeploy") {
        dispatch({ type: "DEPLOY_SUCCESS", deployedAt: "", workspaceSlug: "" });
        dispatch({
          type: "SET_SCOUT",
          scout: { ...state.scout, enabled: false },
        });
      }
    } catch (error) {
      dispatch({
        type: "SET_ERROR",
        error: error instanceof Error ? error.message : "Deploy failed",
      });
    } finally {
      dispatch({ type: "SET_DEPLOYING", deploying: false });
    }
  };

  const handleSave = async () => {
    if (!isDeployed) return;
    dispatch({ type: "SET_SAVING", saving: true });
    dispatch({ type: "SET_ERROR", error: null });
    try {
      const res = await fetch("/api/snowball-seed-scout/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          templateId: template.id,
          config: deployConfig,
        }),
      });
      const payload = await res.json();
      if (!res.ok) {
        throw new Error(payload.error || "Save failed");
      }
      dispatch({ type: "SET_HEARTBEAT_NOTES", notes: payload.heartbeat?.notes ?? [] });
      if (payload.deployment) {
        dispatch({
          type: "SET_SCOUT",
          scout: readSnowballSeedScoutConfig(payload.deployment),
        });
      }
    } catch (error) {
      dispatch({
        type: "SET_ERROR",
        error: error instanceof Error ? error.message : "Save failed",
      });
    } finally {
      dispatch({ type: "SET_SAVING", saving: false });
    }
  };

  return (
    <>
      <DialogHeader className="shrink-0 px-6 pt-6 pb-2">
        <DialogTitle className="flex items-center gap-2">
          <Rocket className="h-4 w-4" />
          {template.name}
        </DialogTitle>
        <DialogDescription>
          Deploy adds a heartbeat shell task to your RealTimeX workspace, and switches the
          workspace&apos;s heartbeat on if it has no heartbeat setting yet. The scout harvests post
          URLs deterministically and queues Network Snowball runs on the calendar.
        </DialogDescription>
      </DialogHeader>

      <div className="relative min-h-0 space-y-4 px-6 py-2 max-h-[65vh] overflow-y-auto">
        {state.loading ? (
          <div className="flex items-center justify-center py-8 text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading deployment…
          </div>
        ) : (
          <SnowballSeedScoutFields
            value={state.scout}
            onChange={(scout) => dispatch({ type: "SET_SCOUT", scout })}
            disabled={state.deploying || state.saving}
          />
        )}

        {isDeployed && (
          <p className="text-xs text-muted-foreground">
            Deployed
            {state.deployedAt ? ` ${formatDeployedAt(state.deployedAt)}` : ""}
            {state.workspaceSlug ? ` · workspace ${state.workspaceSlug}` : ""}
          </p>
        )}
      </div>

      {/* Outside the scrolling form, so the answer to a click is in view. */}
      <HeartbeatNotes notes={state.heartbeatNotes} />
      {state.error && (
        <p className="max-h-[30vh] shrink-0 overflow-y-auto border-t px-6 py-3 text-sm break-words text-destructive">
          {state.error}
        </p>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-6 py-4">
        <DialogClose asChild>
          <Button variant="ghost" size="sm">
            <X className="mr-1.5 h-3.5 w-3.5" />
            Close
          </Button>
        </DialogClose>
        <div className="flex flex-wrap gap-2">
          {isDeployed && (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleDeploy("undeploy")}
                disabled={state.deploying || state.saving || state.loading}
              >
                Undeploy
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleSave()}
                disabled={state.deploying || state.saving || state.loading}
              >
                {state.saving ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="mr-1.5 h-3.5 w-3.5" />
                )}
                Save settings
              </Button>
            </>
          )}
          <Button
            size="sm"
            onClick={() => void handleDeploy("deploy")}
            disabled={state.deploying || state.saving || state.loading}
          >
            {state.deploying ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Rocket className="mr-1.5 h-3.5 w-3.5" />
            )}
            {isDeployed ? "Redeploy" : "Deploy"}
          </Button>
        </div>
      </div>
    </>
  );
}

export function DeployDialog({ template, open, onClose }: DeployDialogProps) {
  if (!isSnowballSeedScoutTemplate(template)) {
    return null;
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col gap-0 overflow-y-auto p-0">
        <DeployDialogContent template={template} onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}
