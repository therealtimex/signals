import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import SCOUT_SCRIPT_FILES from "./scout-script-files.json";
import { getRtxAppId, type EnvLike } from "@/lib/rtx/env";
import { ensureRtxWorkspace, getSignalsRtxWorkspaceSlug, resolveSignalsRtxWorkspaceSlug } from "@/lib/rtx/cli-provisioning";
import {
  adviseOnMissingTask,
  defaultHeartbeatSkeleton,
  deployHeartbeatShellTask,
  describeHeartbeatMistake,
  hasHeartbeatTask,
  HEARTBEAT_FILENAME,
  HeartbeatRefusal,
  readHeartbeatSwitch,
  retireHeartbeatShellTask,
  upsertHeartbeatShellTask,
  type HeartbeatDeployEdit,
  type HeartbeatShellTask,
} from "@/lib/rtx/heartbeat-task-block";
import { resolveRtxWorkspaceWorkingDir } from "@/lib/rtx/storage-path";
import { writeRtxWorkspaceBriefFile } from "@/lib/rtx/workspace-brief-files";
import {
  formatHeartbeatInterval,
  readSnowballSeedScoutConfig,
  scoutConfigRelativePath,
  scoutShellCommandRelative,
  SNOWBALL_SEED_SCOUT_HEARTBEAT_TASK_NAME,
  SNOWBALL_SEED_SCOUT_WORKSPACE_REL_DIR,
  toDeploymentState,
  type SnowballSeedScoutConfig,
} from "@/lib/workflows/snowball-seed-scout";

/** What an enabled scout needs from the workspace's heartbeat, for the API and the page. */
export interface ScoutHeartbeatStatus {
  /** `missing` only when an existing deployment is read: a deploy adds the setting or says why not. */
  state: HeartbeatDeployEdit["state"] | "missing";
  /** Other scheduled tasks in the same file that this deploy switched on too. */
  alsoSwitchedOn: string[];
  /** Plain sentences for the user. */
  notes: string[];
}

const SWITCH_ON_IN_REALTIMEX =
  "until the heartbeat is switched on in the workspace's settings in RealTimeX.";

function scoutHeartbeatStatus(
  state: ScoutHeartbeatStatus["state"],
  { alsoSwitchedOn = [], mistake, advice }: { alsoSwitchedOn?: string[]; mistake?: string | null; advice?: string | null } = {},
): ScoutHeartbeatStatus {
  const notes: string[] = [];
  if (state === "switched_on") {
    notes.push(
      "Signals wrote the setting that switches this workspace's heartbeat on into HEARTBEAT.md.",
    );
    if (alsoSwitchedOn.length > 0) {
      notes.push(
        `That also applies to the other scheduled tasks in this workspace: ${alsoSwitchedOn.join(", ")}.`,
      );
    }
  } else if (state === "off") {
    notes.push(`The scout won't run by itself ${SWITCH_ON_IN_REALTIMEX}`);
  } else if (state === "missing") {
    // RealTimeX then uses a setting saved on its side, if there is one.
    notes.push(
      "HEARTBEAT.md has no heartbeat setting, so Signals can't tell whether the scout runs by itself. You can check it in the workspace's settings in RealTimeX.",
    );
  } else if (state === "unreadable") {
    notes.push(
      mistake ??
        "Signals can't tell from HEARTBEAT.md whether the scout runs by itself, and it doesn't switch the heartbeat on there. You can check it in the workspace's settings in RealTimeX.",
    );
  } else if (state === "no_task") {
    notes.push(
      `RealTimeX finds no scheduled task for the scout in HEARTBEAT.md, so the scout won't run by itself.${advice ? ` ${advice}` : ""}`,
    );
  }
  // RealTimeX starts a shell task only after its owner approved the command.
  // Signals can't see that approval, so it never says whether there is one.
  notes.push(
    "RealTimeX may ask you to approve the scout's command before its first run.",
  );
  return { state, alsoSwitchedOn, notes };
}

export type DeploySnowballSeedScoutResult =
  | {
      success: true;
      workspaceSlug: string;
      heartbeatPath: string;
      scoutConfigPath: string;
      deployment: ReturnType<typeof toDeploymentState>;
      /** Absent while the scout is paused or removed: the switch is not touched then. */
      heartbeat?: ScoutHeartbeatStatus;
    }
  | {
      success: false;
      error: string;
      errorCode?: "not_deployed" | "unsupported_heartbeat";
    };

/** The bytes of the file, or null when there is none. Any other error is one for the caller. */
async function readWorkspaceBytes(workspaceDir: string, relativePath: string): Promise<Buffer | null> {
  try {
    return await readFile(join(workspaceDir, relativePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const readWorkspaceFile = async (workspaceDir: string, relativePath: string) =>
  (await readWorkspaceBytes(workspaceDir, relativePath))?.toString("utf8") ?? null;

const isSame = (one: Buffer | null, other: Buffer | null) =>
  one === null || other === null ? one === other : one.equals(other);

/**
 * Make a file again what it was before Signals wrote `written`, and say whether it is that now. When
 * somebody else changed it since, it stays as it is. `isCutOff`: that write itself failed, so the file
 * can also hold only the beginning of the text.
 */
async function putBack(
  workspaceDir: string,
  relativePath: string,
  { before, written, isCutOff }: { before: Buffer | null; written: string; isCutOff: boolean },
): Promise<boolean> {
  try {
    const now = await readWorkspaceBytes(workspaceDir, relativePath);
    if (isSame(now, before)) return true;
    const own = Buffer.from(written, "utf8");
    if (now === null || !now.equals(isCutOff ? own.subarray(0, now.length) : own)) return false;
    const path = join(workspaceDir, relativePath);
    await (before === null ? unlink(path) : writeFile(path, before));
    return true;
  } catch {
    return false;
  }
}

const describeReadError = (error: unknown) =>
  `Signals could not read HEARTBEAT.md${error instanceof Error ? ` (${error.message})` : ""}`;

/**
 * The text of HEARTBEAT.md. Written back, a file in another encoding would lose every character that
 * isn't valid UTF-8. A NUL is never part of a text: UTF-16 without a mark at its start has them.
 */
function decodeHeartbeat(bytes: Buffer): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.includes("\0")) return text;
  } catch {
    // The message below says it.
  }
  throw new HeartbeatRefusal(
    "Signals did not change HEARTBEAT.md, because the file isn't saved as UTF-8 text, and writing it would damage its special characters. Save it as UTF-8 in your editor, then try again.",
  );
}

async function copyBundledScoutScripts(
  workspaceSlug: string,
  env: EnvLike,
): Promise<{ success: true } | { success: false; error: string }> {
  const sourceRoot =
    env.SIGNALS_REPO_ROOT?.trim() ||
    join(process.cwd(), "scripts", "snowball-seed-scout");

  for (const relativePath of SCOUT_SCRIPT_FILES) {
    let source: string;
    try {
      source = await readFile(join(sourceRoot, relativePath), "utf8");
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? `Missing scout script ${relativePath}: ${error.message}`
            : `Missing scout script ${relativePath}`,
      };
    }

    const writeResult = await writeRtxWorkspaceBriefFile(
      workspaceSlug,
      `${SNOWBALL_SEED_SCOUT_WORKSPACE_REL_DIR}/${relativePath}`,
      source,
      env,
    );

    if (!writeResult.success) {
      return { success: false, error: writeResult.error };
    }
  }

  return { success: true };
}

function buildHeartbeatTask(config: SnowballSeedScoutConfig): HeartbeatShellTask {
  return {
    name: SNOWBALL_SEED_SCOUT_HEARTBEAT_TASK_NAME,
    executor: "shell",
    command: scoutShellCommandRelative(),
    interval: config.enabled
      ? formatHeartbeatInterval(config.heartbeatIntervalHours)
      : "disabled",
    timeout: 900,
  };
}

/** What the user asked for, when that changes what a refusal has to say. */
interface HeartbeatChange {
  isRemoval?: boolean;
  isSettingsSave?: boolean;
}

/** Why nothing was changed. That the scout is still there comes first for a pause or removal. */
function describeRefusal(
  error: unknown,
  existing: string,
  enabled: boolean,
  { isRemoval, isSettingsSave }: HeartbeatChange,
): string {
  const isRejected = error instanceof HeartbeatRefusal && error.isRejected;
  const sentences: string[] = [];
  if (isRemoval || !enabled) {
    if (hasHeartbeatTask(existing, SNOWBALL_SEED_SCOUT_HEARTBEAT_TASK_NAME)) {
      sentences.push("The scout is still in the file.");
      if (isRejected) {
        sentences.push("After the correction it can run on schedule again, so pause or remove it then.");
      }
    } else if (isRejected) {
      sentences.push(
        "Signals can't tell whether the scout is still in the file. If it is, it can run on schedule again after the correction, so pause or remove it then.",
      );
    } else if (existing.includes(SNOWBALL_SEED_SCOUT_HEARTBEAT_TASK_NAME)) {
      sentences.push(
        "Signals can't tell whether the scout is still in the file. If it is, it may still run on schedule.",
      );
    }
  }
  if (isSettingsSave) sentences.push("The settings were not saved.");
  sentences.push(error instanceof Error ? error.message : "HEARTBEAT.md cannot be edited");
  return sentences.join(" ");
}

/**
 * The new HEARTBEAT.md, or why Signals must not write one. Nothing is written
 * here, so a refusal leaves the workspace as it was.
 *
 * Only a running scout needs the switch. Pausing or removing it leaves the
 * heartbeat as it is, because other tasks may depend on it.
 */
function planHeartbeat(
  bytes: Buffer | null,
  config: SnowballSeedScoutConfig,
  change: HeartbeatChange = {},
): { content: string; status?: ScoutHeartbeatStatus } | { error: string } {
  const task = buildHeartbeatTask(config);
  let existing = bytes?.toString("utf8") ?? defaultHeartbeatSkeleton();
  try {
    if (bytes) existing = decodeHeartbeat(bytes);
    if (change.isRemoval) return { content: retireHeartbeatShellTask(existing, task) };
    if (!config.enabled) return { content: upsertHeartbeatShellTask(existing, task) };
    const edit = deployHeartbeatShellTask(existing, task);
    return {
      content: edit.content,
      status: scoutHeartbeatStatus(edit.state, {
        alsoSwitchedOn: edit.alsoSwitchedOn,
        advice: edit.state === "no_task" ? adviseOnMissingTask(edit.content, task) : null,
      }),
    };
  } catch (error) {
    return { error: describeRefusal(error, existing, config.enabled, change) };
  }
}

export async function deploySnowballSeedScout(
  input: {
    templateId: string;
    config: Record<string, unknown>;
    preserveDeployedAt?: string | null;
    /**
     * Persist the scout as undeployed. `enabled: false` alone means paused — the
     * deploy files stay and settings remain editable — so undeploy needs its own
     * marker rather than being inferred from the run toggle.
     */
    markUndeployed?: boolean;
    /** The user saved settings, so a refusal has to say that they were not saved. */
    isSettingsSave?: boolean;
  },
  env: EnvLike = process.env,
): Promise<DeploySnowballSeedScoutResult> {
  const scoutConfig = readSnowballSeedScoutConfig(input.config);
  const preferredSlug = getSignalsRtxWorkspaceSlug(env);
  const change = { isRemoval: input.markUndeployed, isSettingsSave: input.isSettingsSave };

  // Refuse an uneditable heartbeat before `ensureRtxWorkspace`, which would
  // otherwise create a remote workspace for a deploy that cannot proceed. The
  // check repeats after slug resolution, since the resolved slug may differ.
  //
  // Resolve non-creatingly first: if the workspace actually lives under another
  // slug, a stale file at the preferred path is not the heartbeat we would edit
  // and must not block the deploy.
  let preflightSlug = preferredSlug;
  try {
    preflightSlug = await resolveSignalsRtxWorkspaceSlug(env);
  } catch {
    // Fall back to the configured slug when RTX cannot be reached.
  }
  const preflightDir = resolveRtxWorkspaceWorkingDir(preflightSlug, env);
  const unsupported = (error: string) => ({ success: false, error, errorCode: "unsupported_heartbeat" }) as const;
  const notSaved = change.isSettingsSave ? "The settings were not saved. " : "";
  const unreadable = (error: unknown) =>
    unsupported(`${notSaved}${describeReadError(error)}, so it did not change the file.`);
  if (preflightDir) {
    try {
      const bytes = await readWorkspaceBytes(preflightDir, HEARTBEAT_FILENAME);
      const preflight = bytes?.length ? planHeartbeat(bytes, scoutConfig, change) : null;
      if (preflight && "error" in preflight) return unsupported(preflight.error);
    } catch (error) {
      return unreadable(error);
    }
  }

  let workspaceSlug: string;
  try {
    workspaceSlug = await ensureRtxWorkspace(preferredSlug, "Signals", env);
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to ensure RealTimeX workspace",
    };
  }

  const workspaceDir = resolveRtxWorkspaceWorkingDir(workspaceSlug, env);
  if (!workspaceDir) {
    return {
      success: false,
      error:
        "Cannot resolve RealTimeX workspace directory. Set STORAGE_DIR or REALTIMEX_USER_DATA_PATH.",
    };
  }

  // Read and validate the heartbeat before writing anything. A representation we
  // cannot edit must abort the whole deploy, not surface after the scripts and
  // scout.json have already landed and left a half-provisioned workspace.
  let existing: Buffer | null;
  try {
    existing = await readWorkspaceBytes(workspaceDir, HEARTBEAT_FILENAME);
  } catch (error) {
    return unreadable(error);
  }
  let heartbeat = planHeartbeat(existing, scoutConfig, change);
  if ("error" in heartbeat) return unsupported(heartbeat.error);

  const scriptCopy = await copyBundledScoutScripts(workspaceSlug, env);
  if (!scriptCopy.success) {
    return scriptCopy;
  }

  // Somebody can have saved the file since it was read. Then the edit starts over, once. This comes
  // before anything but the scripts is written, so a refusal here leaves the settings as they were.
  for (let isRetry = false; ; isRetry = true) {
    let now: Buffer | null;
    try {
      now = await readWorkspaceBytes(workspaceDir, HEARTBEAT_FILENAME);
    } catch (error) {
      return unreadable(error);
    }
    if (isSame(now, existing)) break;
    if (isRetry) {
      return unsupported(
        `${notSaved}Signals did not change HEARTBEAT.md, because something else keeps changing the file. Try again when that is done.`,
      );
    }
    existing = now;
    heartbeat = planHeartbeat(existing, scoutConfig, change);
    if ("error" in heartbeat) return unsupported(heartbeat.error);
  }

  const heartbeatText = heartbeat.content;
  const heartbeatWrite = await writeRtxWorkspaceBriefFile(
    workspaceSlug,
    HEARTBEAT_FILENAME,
    heartbeatText,
    env,
  );
  const undoHeartbeat = (isCutOff: boolean) =>
    putBack(workspaceDir, HEARTBEAT_FILENAME, { before: existing, written: heartbeatText, isCutOff });
  if (!heartbeatWrite.success) {
    const state = (await undoHeartbeat(true))
      ? "The file is as it was before."
      : "The file was changed and may be incomplete. Check it, then try again.";
    return { success: false, error: `${notSaved}Signals could not write HEARTBEAT.md (${heartbeatWrite.error}). ${state}` };
  }

  const deployment = toDeploymentState(scoutConfig, {
    deployedAt: input.markUndeployed
      ? null
      : (input.preserveDeployedAt ?? new Date().toISOString()),
    templateId: input.templateId,
    signalsLocalAppId: getRtxAppId(env),
  });

  // Undefined when they can't be read; then there is nothing to put back.
  const settingsBefore = await readWorkspaceBytes(workspaceDir, scoutConfigRelativePath()).catch(() => undefined);
  const settingsText = `${JSON.stringify(deployment, null, 2)}\n`;
  const scoutConfigWrite = await writeRtxWorkspaceBriefFile(
    workspaceSlug,
    scoutConfigRelativePath(),
    settingsText,
    env,
  );
  if (!scoutConfigWrite.success) {
    // Without its settings the scout would run differently from what the page says.
    if (settingsBefore !== undefined) {
      await putBack(workspaceDir, scoutConfigRelativePath(), { before: settingsBefore, written: settingsText, isCutOff: true });
    }
    const state = (await undoHeartbeat(false))
      ? "HEARTBEAT.md is as it was before."
      : "HEARTBEAT.md was already changed. Check it, then try again.";
    return { success: false, error: `Signals could not save the scout's settings (${scoutConfigWrite.error}). ${state}` };
  }

  return {
    success: true,
    workspaceSlug,
    heartbeatPath: heartbeatWrite.absolutePath,
    scoutConfigPath: scoutConfigWrite.absolutePath,
    deployment,
    ...(heartbeat.status ? { heartbeat: heartbeat.status } : {}),
  };
}

export async function undeploySnowballSeedScout(
  input: {
    config: Record<string, unknown>;
  },
  env: EnvLike = process.env,
): Promise<DeploySnowballSeedScoutResult> {
  const scoutConfig = readSnowballSeedScoutConfig({
    ...input.config,
    enabled: false,
  });
  return deploySnowballSeedScout(
    {
      templateId:
        typeof input.config.templateId === "string"
          ? input.config.templateId
          : "",
      config: scoutConfig as unknown as Record<string, unknown>,
      markUndeployed: true,
    },
    env,
  );
}

/** What HEARTBEAT.md says about the scout. RealTimeX reads bytes that aren't UTF-8 like this as well. */
async function readScoutHeartbeat(workspaceDir: string, config: SnowballSeedScoutConfig): Promise<ScoutHeartbeatStatus> {
  let content: string;
  try {
    content = (await readWorkspaceFile(workspaceDir, HEARTBEAT_FILENAME)) ?? "";
  } catch (error) {
    return scoutHeartbeatStatus("unreadable", {
      mistake: `${describeReadError(error)}.`,
    });
  }
  const state = readHeartbeatSwitch(content, SNOWBALL_SEED_SCOUT_HEARTBEAT_TASK_NAME);
  return scoutHeartbeatStatus(state, {
    mistake: describeHeartbeatMistake(content),
    advice: state === "no_task" ? adviseOnMissingTask(content, buildHeartbeatTask(config)) : null,
  });
}

export async function readSnowballSeedScoutDeployment(
  env: EnvLike = process.env,
): Promise<
  | {
      success: true;
      deployment: ReturnType<typeof toDeploymentState> | null;
      /** Present for a deployed scout that is switched on. */
      heartbeat?: ScoutHeartbeatStatus;
    }
  | { success: false; error: string }
> {
  let workspaceSlug = getSignalsRtxWorkspaceSlug(env);
  try {
    workspaceSlug = await resolveSignalsRtxWorkspaceSlug(env);
  } catch {
    // Fall back to the configured slug when RTX CLI resolution is unavailable.
  }

  const workspaceDir = resolveRtxWorkspaceWorkingDir(workspaceSlug, env);
  if (!workspaceDir) {
    return {
      success: false,
      error: "Cannot resolve RealTimeX workspace directory.",
    };
  }

  let raw: string | null;
  try {
    raw = await readWorkspaceFile(workspaceDir, scoutConfigRelativePath());
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Failed to read scout.json" };
  }
  if (!raw) {
    return { success: true, deployment: null };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const config = readSnowballSeedScoutConfig(parsed);
    let heartbeat: ScoutHeartbeatStatus | undefined;
    if (config.enabled && typeof parsed.deployedAt === "string") {
      heartbeat = await readScoutHeartbeat(workspaceDir, config);
    }
    return {
      success: true,
      ...(heartbeat ? { heartbeat } : {}),
      deployment: toDeploymentState(config, {
        // `deployedAt` records whether the scout is deployed; `enabled` records
        // whether it is running. A paused scout keeps its deployedAt so settings
        // stay editable and it can be resumed. Undeploy persists deployedAt: null.
        deployedAt:
          typeof parsed.deployedAt === "string" ? parsed.deployedAt : null,
        templateId:
          typeof parsed.templateId === "string" ? parsed.templateId : null,
        signalsLocalAppId:
          typeof parsed.signalsLocalAppId === "string"
            ? parsed.signalsLocalAppId
            : null,
      }),
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error ? error.message : "Failed to parse scout.json",
    };
  }
}

export async function saveSnowballSeedScoutSettings(
  input: {
    templateId: string;
    config: Record<string, unknown>;
  },
  env: EnvLike = process.env,
): Promise<DeploySnowballSeedScoutResult> {
  const existing = await readSnowballSeedScoutDeployment(env);
  if (!existing.success) {
    return existing;
  }

  // Saving settings updates an existing deployment; it must never be the path
  // that first provisions workspace scripts and a heartbeat task. Only Deploy
  // creates automation.
  if (!existing.deployment?.deployedAt) {
    return {
      success: false,
      error: "Snowball Seed Scout is not deployed. Deploy it before saving settings.",
      errorCode: "not_deployed",
    };
  }

  return deploySnowballSeedScout(
    {
      templateId: input.templateId || existing.deployment?.templateId || "",
      config: input.config,
      preserveDeployedAt: existing.deployment?.deployedAt ?? null,
      isSettingsSave: true,
    },
    env,
  );
}
