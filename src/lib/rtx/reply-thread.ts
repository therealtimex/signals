/**
 * The thread that a run was started from (#553, #556), where its report goes as well as to the run's own.
 *
 * The caller names it, so it is checked when the run is started: only a thread that RealTimeX finds in
 * the workspace Signals is linked with. A wrong one never stops the start; the report then goes only to
 * the run's own thread, and the answer of the start says why. Outside RealTimeX, or when a pipeline run
 * can't set up its own thread, nothing is checked, and the answer has no `replyThread`. A follow-on run
 * doesn't inherit it.
 *
 * The report starts no agent there: it is sent as a passive note (`skipTerminalDispatch`), which
 * RealTimeX stores and shows without a turn. So a report can't lead to another run by itself.
 */
import { z } from "zod";
import { getRtxThread } from "@/lib/rtx/cli-provisioning";
import type { EnvLike } from "@/lib/rtx/env";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

/** Server-owned, and hidden from the brief by its underscore. */
export const REPLY_THREAD_CONFIG_KEY = "_replyThread";

const LOOKUP_TIMEOUT_MS = 10_000;

export const replyThreadSchema = z.object({
  workspaceSlug: z.string().max(200).optional().describe("Defaults to the workspace that Signals is linked with, the only one a report goes to."),
  threadSlug: z.string().max(200).describe("The slug of the thread you work in."),
});
export type ReplyThreadInput = z.infer<typeof replyThreadSchema>;

export const REPLY_THREAD_DESCRIPTION =
  "The thread you work in, if the run's report should come there, too. When the run ends, Signals puts one short report into it and one into the run's own thread; it starts no turn of yours. Signals normally checks the thread at the start, and `replyThread` in the answer then says where the report goes. A thread that isn't in the workspace Signals is linked with, or that RealTimeX doesn't confirm, is ignored; the run starts anyway, and the answer says why. Without `replyThread` in the answer, no report comes to your thread: the run wasn't started, Signals runs outside RealTimeX, or a pipeline run couldn't set up its own thread.";

/** What a value of the wrong form is read as, so that the start can say that it was ignored. */
export const INVALID_REPLY_THREAD: ReplyThreadInput = { threadSlug: "" };

export type ReplyThreadChoice = {
  /** `reply_thread`: to the thread that was named, and to the run's own. `run_thread`: only to its own. */
  reportGoesTo: "reply_thread" | "run_thread";
  /** Why `replyThread` wasn't used. */
  ignored?: "invalid" | "other_workspace" | "not_found" | "not_confirmed";
};

export async function resolveReplyThread(
  input: ReplyThreadInput | undefined,
  linkedWorkspaceSlug: string,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<{ thread: { workspaceSlug: string; threadSlug: string } | null; choice: ReplyThreadChoice }> {
  const ownThread = (ignored?: ReplyThreadChoice["ignored"]) =>
    ({ thread: null, choice: { reportGoesTo: "run_thread" as const, ...(ignored ? { ignored } : {}) } });
  if (!input) return ownThread();
  const threadSlug = input.threadSlug.trim();
  if (!threadSlug) return ownThread("invalid");
  if (input.workspaceSlug !== undefined && input.workspaceSlug.trim() !== linkedWorkspaceSlug) {
    return ownThread("other_workspace");
  }
  const boundedFetch: typeof fetch = (url, init) =>
    fetchImpl(url, { ...init, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
  const { presence } = await getRtxThread(linkedWorkspaceSlug, threadSlug, env, boundedFetch);
  if (presence !== "exists") return ownThread(presence === "missing" ? "not_found" : "not_confirmed");
  return {
    thread: { workspaceSlug: linkedWorkspaceSlug, threadSlug },
    choice: { reportGoesTo: "reply_thread" },
  };
}

const storedSchema = z.object({ workspaceSlug: z.string().min(1), threadSlug: z.string().min(1) });

export function readReplyThread(config: string | null | undefined): { workspaceSlug: string; threadSlug: string } | null {
  const stored = storedSchema.safeParse(parseTemplateConfig(config)[REPLY_THREAD_CONFIG_KEY]);
  return stored.success ? stored.data : null;
}
