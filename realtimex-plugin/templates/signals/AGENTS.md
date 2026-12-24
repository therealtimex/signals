# Signals workspace

This workspace is provisioned by the **Signals** RealtimeX plugin (`com.realtimex.signals`).

## Operating model

- **Signals Local App** holds CRM graph data, dashboard UI, and the stable `/api/agent-tools` API.
- **Terminal agents** in this workspace perform open-ended CRM work via workspace skills:
  - `realtimex-signals` — query and mutate contacts, goals, tasks, workflows, analytics
  - `signals-writing` — evidence-grounded, voice-matched X, LinkedIn, and Facebook variants with structured audits and explicit approval
  - `signals-publish` — publish jobs through RealTimeX Browser + `complete_publish`
- **Agent Flows** (import from plugin `flows/`): deterministic create/enrich pipelines and CRM agent tasks.

## Session checklist

1. Confirm Signals Local App is **running** (embedded in RealTimeX or standalone dev).
2. Load the `realtimex-signals` skill, run `bash .claude/skills/realtimex-signals/scripts/run-signals-pp-cli.sh health`, and call CRM tools through that launcher. It runs the CLI bundled with that Signals, else the health-pinned npm package (`npx @realtimex/signals-pp-cli@<cliVersion>`). Use skill-bundled shell helpers only when the CLI does not cover the operation or is unavailable.
3. For platform-native writing runs, load `signals-writing`, preserve its audit/approval contract, and treat the workspace Personality as the canonical voice (read the files below first). Never publish without a separate explicit instruction. X and Facebook publish direct; LinkedIn is beta; all other surfaces are draft/export-only.
4. For enrichment or publish, use **agent-browser** / RealTimeX Browser — then write results back via agent-tools.
5. Do not use deprecated in-app chat (`/api/chat`); intelligence stays in the terminal agent.
6. **Resource Teardown Protocol:** Workflow agents — call `complete_workflow_run` when finished (Signals stops the browser sessions created from this thread when no other active run uses it, and schedules terminal session release after the chat-linked turn finishes). Publish agents — call `complete_publish` for each platform; when the job reaches a terminal state, Signals uses the same deferred workflow-style terminal release and posts a Done summary to the thread. Persona synthesis agents — call `complete_persona_job`; Signals schedules the same release when no other persona jobs are active on the shared session. Orchestrator/handoff agents — after a successful `dispatch_follow_on_workflow`, Signals schedules orchestrator terminal release automatically; otherwise stop only the browser sessions you created in this thread, never `signals-publish` or another thread's session, and `realtimex-pp-cli terminate-terminal-session <sessionId>` manually. Do not use `process.exit(0)`; it does not release the RTX terminal runtime.

## Personality

Read IDENTITY.md, SOUL.md, VOICE.md, and BRAND.md when present; they are the canonical identity and voice for this workspace. HEARTBEAT.md is scheduling, not personality.

Personality binding, proposals, drift, and rollback are managed in Signals (Settings → Personality
or the projection agent tools). Never edit these files or their managed blocks by hand; propose a
new projection instead.

## Data and privacy

- User graph data lives under `SIGNALS_DATA_DIR` (default `~/.signals/`).
- Private relationship notes stay local; do not export to external simulations without explicit permission.

## References

- Signals agent-tools: `docs/agent-tools.md` (in the Signals app repo)
- Plugin packaging: `docs/realtimex-marketplace-plugin.md`
