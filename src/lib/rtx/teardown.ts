/** Shared teardown copy for workflow and orchestrator agent briefs. */

/** Goes with every promise that Signals stops browser sessions: a remote RealTimeX is left alone. */
export const REMOTE_REALTIMEX_BROWSER_NOTE =
  "When RealTimeX runs on another computer than Signals, Signals stops no browser session.";

export const WORKFLOW_TERMINAL_TEARDOWN_AFTER_COMPLETE =
  `Call complete_workflow_run when finished. Signals stops the browser sessions created from this thread when no other active run uses it, leaves \`signals-publish\` and the sessions the user set up running, then schedules release of the linked terminal session after the chat-linked turn finishes — do not continue working in this thread after completion. ${REMOTE_REALTIMEX_BROWSER_NOTE}`;

export const PUBLISH_TERMINAL_TEARDOWN_AFTER_COMPLETE =
  "When all publish targets are terminal, complete_publish leaves browser sessions running, including the shared `signals-publish` session, and schedules release of the linked terminal session after the chat-linked turn finishes — do not continue working in this thread after the job completes.";

export const PERSONA_TERMINAL_TEARDOWN_AFTER_COMPLETE =
  "After complete_persona_job reaches a terminal state, Signals schedules release of the linked terminal session when no other persona jobs are active on it — do not continue working in this thread after submission.";

export const ORCHESTRATOR_TERMINAL_TEARDOWN_AFTER_DISPATCH =
  `After a successful dispatch_follow_on_workflow call, Signals stops the browser sessions created from this thread when no other hand-off here is open, posts an orchestrator Done summary, and schedules release of this orchestrator terminal session. ${REMOTE_REALTIMEX_BROWSER_NOTE} If you finish without dispatching, stop only the browser sessions you created in this thread and terminate this terminal session with realtimex-pp-cli.`;

export const MANUAL_TERMINAL_TEARDOWN_INSTRUCTION =
  "When finished without dispatching a follow-on workflow, stop only the browser sessions you created in this thread (`realtimex-pp-cli stop-browser-session <name>`), never `signals-publish` or another thread's session, then terminate this terminal session with `realtimex-pp-cli terminate-terminal-session <sessionId>` (discover the live session id via `realtimex-pp-cli list-terminal-sessions --agent --json`). Do not use `process.exit(0)` — it does not release the RealTimeX terminal runtime.";
