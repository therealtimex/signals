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

/** Retry got no answer, so nobody knows whether it was sent. */
export const RETRY_UNANSWERED = `Signals didn't answer. Check that it is running. ${LOOK_FIRST}`;

/** Why "Retry" didn't send a failed post again, and what the person can do. */
export function retryErrorMessage(answer: { errorCode?: string; code?: string; error?: string }): string {
  // The guards in front of the route say in their own text what is wrong and what to do.
  if (answer.code && answer.error) return answer.error;
  const reason = answer.error?.trim().replace(/\.$/, "");
  switch (answer.errorCode) {
    case undefined:
      return `Signals couldn't send this post again${reason ? `: ${reason}` : ""}. ${LOOK_FIRST}`;
    case "standalone":
      return "Publishing works only when Signals runs inside RealTimeX. Open Signals there, then press Retry again.";
    case "permission_required":
      return `${sendToAgentErrorMessage(answer.errorCode, "")}. Then press Retry again.`;
    case "rtx_unavailable":
    case "launch_failed":
      return `RealTimeX didn't confirm that an agent took this post${reason ? `: ${reason}` : ""}. Check in RealTimeX that no agent is working on it, then press Retry again.`;
    case "invalid_target":
    case "connection_unavailable":
      return `Signals can't use the profile that this post was for: ${reason}. Check the profile under Settings → Platform connections, then press Retry again.`;
    case "writing_approval_required":
    case "writing_artifact_stale":
      return "Retry can't send a draft that was approved in the writing workflow. Ask your agent to prepare it for publishing again. It asks you when it needs a new approval.";
    case "retry_text_changed":
      return "The text or media of this draft isn't what was sent, so Retry doesn't send it. Ask your agent to publish the draft.";
    case "retry_in_progress":
    case "retry_not_failed":
    case "retry_outdated":
    case "invalid_status":
    case "not_found":
      return `${reason}. Reload the page to see how it stands.`;
    case "capability_unsupported":
    case "invalid_request":
      return `Retry can't send this post: ${reason}. Ask your agent to publish it anew.`;
    default:
      return answer.error || `Signals refused to send this post again. ${LOOK_FIRST}`;
  }
}
