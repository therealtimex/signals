---
name: signals-publish
description: >-
  Deterministic social publish for Signals CRM via RealTimeX Browser. Use when a
  terminal agent must publish content to X, Facebook, or report LinkedIn beta failures
  from a publish job: resolve the signals-publish browser session, run the platform
  publish script over CDP, and report results via complete_publish agent-tools.
author: RealtimeX
license: Apache-2.0
allowed-tools: Read Bash
---

# Signals Publish

Publish content from **Signals** publish jobs through a named RealTimeX Browser session and deterministic CDP scripts. The terminal agent owns browser session lifecycle; Signals owns CRM state via agent-tools.

## Session doctrine

| Rule | Value |
|------|-------|
| Default session | `signals-publish` (canonical shared connection) |
| Lifecycle | **Stop** between runs — never delete the profile |
| Login | User signs in via RealTimeX Browser when `session_expired` |
| Concurrency | Hold the target lease for the full prepare → act → callback operation |

Resolve/create/start the session with `realtimex-pp-cli` or the `agent-browser` skill before running publish scripts.

**Dependency:** publish scripts delegate browser automation to the host **`agent-browser` CLI** (locked external skill). They do not bundle npm packages.

## Workflow (per publish job)

In the commands below, `<signals-skill>` is the folder of the `realtimex-signals` skill, next to this skill's own folder.

1. Load `realtimex-signals` and call `get_publish_job` with the job id from the initial message. Before opening a browser composer, confirm the job names an existing Signals Content item and the requested target is pending. If no job exists, create or materialize the Content item through the applicable Signals writing or Compose path, then use `send-to-agent` to create a job. Never publish directly in a browser and reconcile Contents afterward as the normal path.
2. Read `payload.kind` (`original` when omitted), `payload.platforms`, and any `sourcePostUrl` / `resolvedSourcePostUrl` for repost/quote jobs.
3. For each pending target:
   - Run `bash <signals-skill>/scripts/run-signals-pp-cli.sh targets prepare <targetId> --intent publish`. Use the returned `sessionName`, `expectedHandle`, and `lease.leaseId`. If the job is legacy and has no `targetId`, prepare the platform's default target but remember that the job snapshot remains platform-only.
   - Call `update_publish_job` with `status: "publishing"` and `leaseId`. Include `targetId` only when the job target snapshot contains that ID; omit it for a legacy platform-only target.
   - Resolve the returned browser session and note its CDP port.
   - Build `job.json` from the payload (`kind`, `text`, optional `threadTexts`, `sourcePostUrl` / `sourcePostId` / `resolvedSourcePostUrl`, resolved `mediaPaths`) and include `jobId`, `contentItemId`, and the snapshotted `targetId` when present. Include the returned `expectedHandle` only when it is a non-null string. Set `SIGNALS_BASE_URL` to the exact local app origin from the brief. Live X and Facebook scripts check the job, Content item, target, text, and media against Signals before any browser action; `--dry-run` skips that check because it never submits a public post.
   - Dispatch on **platform + kind**:

| Platform | kind | Script |
|----------|------|--------|
| `x` | `original` (default) | `scripts/x-publish.cjs` |
| `x` | `repost` or `quote` | `scripts/x-publish.cjs` (same script; `kind` in payload) |
| `x` | outbound reply (Social Intent Patrol, not a publish job) | `scripts/x-reply.cjs` |
| `facebook` | `original` | `scripts/facebook-publish.cjs` |
| `linkedin` | `original` | `scripts/linkedin-publish.cjs` |

```bash
node .claude/skills/signals-publish/scripts/x-publish.cjs \
  --port <cdpPort> \
  --payload /tmp/x-publish-job.json
```

**Before an X reply**, use signals-writing to audit a standalone reply and include the approved materialized contentItemId for every live submission. Show the exact text, source post and acting profile to the user. Wait for explicit confirmation of that reply even if the workflow disables batch review. Use the [reply payload](reference.md#x-replycjs-payload) and the Signals origin from the brief. Never send an assist-only proposal. The script reserves and records the reply. On an uncertain result, inspect the record and X timeline before any further action.

```bash
node .claude/skills/signals-publish/scripts/x-reply.cjs \
  --port <cdpPort> \
  --payload /tmp/x-reply.json
```

```bash
node .claude/skills/signals-publish/scripts/facebook-publish.cjs \
  --port <cdpPort> \
  --payload /tmp/facebook-publish-job.json
```

```bash
node .claude/skills/signals-publish/scripts/linkedin-publish.cjs \
  --port <cdpPort> \
  --payload /tmp/linkedin-publish-job.json
```

For QA without sending a public post, add `--dry-run` (fills compose fields, skips Post/Tweet/Repost/Reply confirm).

### LinkedIn compose insertion (TipTap / ProseMirror)

LinkedIn has migrated from Quill (`.ql-editor`) to **TipTap / ProseMirror** (`.tiptap.ProseMirror`).
TipTap renders the document through ProseMirror transactions. If automation injects text via synthetic DOM manipulation (`innerHTML`, `document.execCommand`, clipboard events, or `editor.commands.setContent()`), the TipTap DOM updates visually, but LinkedIn's outer React component state does **not** receive the change because trusted browser `beforeinput` events were bypassed. On submit, LinkedIn serializes the empty React state, publishing an image-only post with dropped text.

- **Sequence media first:** Upload and attach media before text insertion so the compose dialog returns to its stable view. `linkedin-publish.cjs` also checks there that the composer shows at least as many new previews as files, because a link in the text brings a preview picture of its own, and counts once more before the click on Post; with fewer it stops with `upload_failed` and posts nothing.
- **Focus `.tiptap.ProseMirror`:** Always focus the TipTap ProseMirror contenteditable element.
- **Inject with native CDP `Input.insertText`:** Use `agent-browser keyboard inserttext "<text>"`. This sends browser-level input events (`isTrusted: true`) that trigger TipTap's ProseMirror transaction cycle and keep LinkedIn's outer React state synchronized.
- **Pre-flight assertion:** Before clicking Post, assert that the editor holds the job's words in the same order and that the Post button (`button.share-actions__primary-action`, `[aria-label="Post"]`) is enabled (`aria-disabled` is not `"true"`).
- **Post-publish verification:** Inspect the published post URL. If body text is absent on the published update, automatically roll back (delete) the malformed post immediately.

### X compose insertion (Draft.js / Lexical)

X's inline and modal composers serialize **only the focused active block** if paragraphs were inserted with separate `insertParagraph` / per-line `insertText` calls. `innerText` can still show every line.

- Inject the entire string with **one** CDP `Input.insertText` (`agent-browser keyboard inserttext` in `x-publish.cjs` / `x-reply.cjs`). Do not use `document.execCommand("insertText"|"selectAll"|"delete")`.
- Never type line-by-line, press Enter between paragraphs, or split the payload.
- Before clicking Tweet / `[data-testid="tweetButtonInline"]` (or modal `[data-testid="tweetButton"]`), assert Draft-owned leaf text (`span[data-text="true"]`) and, when readable, EditorState `getPlainText()` match the draft paragraph structure. DOM `innerText` alone is not enough. Keep a readable EditorState even when it disagrees with the DOM — that desync is the issue's failure mode and must fail closed. Re-inject once on mismatch; if it still diverges, abort the command. Do not submit.
- After `[data-testid="reply"]`, prefer a visible `[role="dialog"] [data-testid="tweetTextarea_0"]` with its scoped `[data-testid="tweetButton"]`. Only use the unscoped inline composer + `tweetButtonInline` when no reply dialog is present. Clicking the unscoped textarea while the dialog is open hits the covered inline box.
- `x-reply.cjs` must not treat the Reply click as success. It confirms the **full** drafted text on the acting profile's `/with_replies` timeline (tweet body, not article chrome) and prints that reply's `platformPostId` / `platformUrl`. If confirmation fails after the click, it returns `verify_uncertain` — do **not** click Reply again.

4. Parse the **last stdout line** as JSON. On success call `complete_publish` with `leaseId`, `handle`, `platformPostId`, and the verified post permalink as `platformUrl`. Include `targetId` only when the job target snapshot contains it; omit `targetId` from both success and failure callbacks for legacy platform-only jobs. On failure pass `leaseId`, optional snapshotted `targetId`, and `error` + a supported callback `errorCode` (`session_expired`, `captcha`, `upload_failed`, `timeout`, `wrong_account`, `unknown`). Do not report a platform home page or a fabricated post ID as a verified result. If Facebook, X, or LinkedIn returns `postSubmitted: true` and `verify_uncertain`, inspect the acting profile's timeline, feed, or profile and open the matching new post. Call `complete_publish` with its real permalink and post ID only after verifying it; otherwise report the uncertainty and use `unknown` for the failure callback. Never click Post/Tweet/Reply again to resolve an uncertain result.
   - After a successful callback, call `get_content` for the job's Content item. Confirm `status: published`, the platform permalink, and the expected media attachment. An item of a private launch comes with `redacted: true` and without a title; that is not a discrepancy. If any check fails, report the discrepancy and reconcile the existing post; never submit the browser post again.
   - **X, `original` or `quote`:** then call `check_published_post` once with the job's `contentItemId` and the `platformPostId`, and report its findings in the thread. The publish result stands whatever the check says: never call `complete_publish` again, publish again, edit or delete because of it.
     - `not_right`: quote the `detail` and the permalink, and let the user decide.
     - `not_checked`: give the reason from `detail`, for example that X isn't connected, and say that this part wasn't checked. Don't call the tool again by yourself.
     - `notSaved: true`: the result is only in this answer, so give all of it and say that Signals couldn't save it.
5. Always run `bash <signals-skill>/scripts/run-signals-pp-cli.sh targets release --lease <leaseId>` after the completion callback, including failures.
6. **LinkedIn:** Use `scripts/linkedin-publish.cjs`. The script asks LinkedIn which member is signed in (`/in/me/`) and posts nothing when that is another member than `expectedHandle` or can't be read. It returns a permalink only when LinkedIn links to the new post; otherwise the result is `verify_uncertain`. It posts only when the editor holds the job's words in the same order (line breaks and spaces aren't compared), and on a page without LinkedIn's older button classes it finds the buttons only in English. If the script ended without a result line and its stderr has `linkedin-publish: clicking Post`, treat it as `verify_uncertain`: the post may be out, so don't run the script again; look at the profile's recent posts first. For multi-member setups, use dedicated accounts per lease. Verify published URL after completion.

## Error handling

| errorCode | Agent action |
|-----------|--------------|
| `session_expired` | Ask user to sign in in RealTimeX Browser `signals-publish`, then retry |
| `captcha` | Report in thread; `complete_publish` failure — do not solve |
| `upload_failed` | Report media issue; fail target |
| `timeout` | Retry once or fail with note — **only if a post or reply button was not clicked** |
| `click_rejected` | The browser blocked the click and Signals released the attempt. Resolve the obstruction and reconfirm the reply before trying again. |
| `click_uncertain` | The browser could not confirm whether it clicked. Keep the attempt ID, check the acting profile and reconcile the existing record. Never click again on an uncertain outcome. |
| `verify_uncertain` | A post or reply was already clicked. Do **not** retry or click Post/Tweet/Reply again; inspect the acting profile's timeline or feed for the full text and permalink before the callback |
| `wrong_account` | Do not publish; re-run target preparation or ask the user to activate the expected account |

## Related

- CRM tools: `.claude/skills/realtimex-signals/SKILL.md`
- Writing approval/materialization: `.claude/skills/signals-writing/SKILL.md` — approved items arrive with publish `text` and `threadTexts` derived from persisted ordered units
- Selector table + verification invariants: `reference.md`
- Spec: `specs/publish-via-terminal-agent.md`
