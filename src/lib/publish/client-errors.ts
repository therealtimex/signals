/** Map send-to-agent error codes to user-facing copy (§4.4). */
export function sendToAgentErrorMessage(
  errorCode: string | undefined,
  fallback: string
): string {
  switch (errorCode) {
    case "standalone":
      return "Publishing requires the RealTimeX Local App";
    case "permission_required":
      return "Grant 'Desktop Runtime Sessions' to Signals in RealTimeX → Local Apps";
    case "rtx_unavailable":
      return "RealTimeX desktop isn't running";
    case "launch_failed":
      return fallback || "Failed to launch publish agent";
    default:
      return fallback;
  }
}

const LOOK_FIRST = "Reload the page and look at the status of this post before you press Retry again.";

/** In front of any advice on a post whose last attempt ended without anybody knowing how. */
export const MAY_BE_OUT = "Look at the profile first: the post may already be out.";

/** Retry got no answer, so nobody knows whether it was sent. */
export const RETRY_UNANSWERED = `Signals didn't answer. Check that it is running. ${LOOK_FIRST}`;

/** Why "Mark failed" didn't end an attempt, and what the person can do. `null`: there was no answer. */
export function markFailedErrorMessage(errorCode: string | null | undefined): string {
  switch (errorCode) {
    case null:
      return "Signals didn't answer. Check that it is running. Then reload the page to see how this post stands.";
    case "job_not_stale":
      return "This attempt was sent or had news in the last 30 minutes, so Signals doesn't mark it as failed. Look in RealTimeX at what its agent is doing.";
    case "job_ended":
      return "This attempt has ended already, so there is nothing to mark as failed. Reload the page to see how this post stands.";
    case "not_found":
      return "Signals can't find this attempt any more. Reload the page.";
    default:
      return "Signals couldn't mark this attempt as failed. Reload the page to see how this post stands.";
  }
}

/** Under a post that isn't shown as published, although a post is recorded for its last attempt or an earlier one. */
export function recordedElsewhereMessage({ isOther, isForEditor }: { isOther: boolean; isForEditor: boolean }): string {
  if (!isOther) return retryErrorMessage({ errorCode: "retry_published" });
  return "An agent reported this post as published with another text or other media. " +
    (isForEditor ? "To send what it has now, choose Edit and send it from there." : "To send what it has now, ask your agent.");
}

/**
 * Why "Retry" didn't send a failed post again, and what the person can do. Of the server's own reasons nothing is
 * shown: they can hold an internal ID, the raw answer of another program or a parser's message.
 */
export function retryErrorMessage(answer: { errorCode?: string; code?: string; error?: string }): string {
  // The guards in front of the route say in their own text what is wrong and what to do.
  if (answer.code && answer.error) return answer.error;
  switch (answer.errorCode) {
    case "standalone":
      return "Publishing works only when Signals runs inside RealTimeX. Open Signals there, then press Retry again.";
    case "permission_required":
      return `${sendToAgentErrorMessage(answer.errorCode, "")}. Then press Retry again.`;
    case "terminal_dispatch_required":
      return "No agent took this post. In RealTimeX, open the settings of the Signals workspace and check under Agent that a default agent is chosen. Then press Retry again.";
    case "rtx_unavailable":
    case "launch_failed":
      return "RealTimeX didn't confirm that an agent took this post. Make sure that RealTimeX is running and that no agent there is working on this post, then press Retry again.";
    case "invalid_target":
    case "connection_unavailable":
      return "Signals can't use the profile that this post was for. Check the profile under Settings → Platform connections, then press Retry again. If that profile is gone, ask your agent to write a new draft for another one.";
    case "writing_approval_required":
    case "writing_artifact_stale":
      return "This post comes from the writing workflow. To publish it, ask your agent to prepare it again. It asks you when it needs a new approval.";
    case "retry_text_changed":
      return "The text or images of this draft aren't what was sent, so Retry doesn't send it. Ask your agent to write it as a new draft.";
    case "retry_published":
    case "already_published":
      return "An agent reported this post as published, so Retry doesn't send it. Look at the profile before you publish it another way.";
    case "retry_partly_published":
      return "An agent has just reported this post as published for some of its profiles. Reload the page to see what is still open.";
    case "repost_may_be_out":
      return "This repost may be out, so Signals doesn't send it again. Look at the activity of your profile on LinkedIn: if the repost is there, give the agent its link; if not, ask for a new draft of it and approve that.";
    case "retry_stalled":
      return "An attempt of this post hasn't reported anything for a long time. Check in RealTimeX that no agent is working on this post. Then choose Mark failed here, and press Retry again.";
    case "retry_in_progress":
      return "This post is already being sent. Reload the page to see how it stands.";
    case "retry_not_failed":
      return "The last attempt didn't fail, so there is nothing to send again. Reload the page to see how it stands.";
    case "retry_outdated":
      return "This post was sent again after this attempt failed. Reload the page to see how it stands.";
    case "invalid_status":
      return "This post can't be sent as it stands now. Reload the page to see its status.";
    case "not_found":
      return "Signals can't find this post or its last attempt any more. Reload the page.";
    case "capability_unsupported":
      return "Signals can't publish this kind of post. You can post it yourself on the platform.";
    case "invalid_request":
      return "The failed attempt doesn't fit this post any more, so Retry can't send it. Ask your agent to write it as a new draft.";
    default:
      return `Signals couldn't send this post again. ${LOOK_FIRST}`;
  }
}
