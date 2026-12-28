# signals-publish reference

## x-publish.cjs CLI

Requires **`agent-browser`** on PATH (locked external skill). The script delegates CDP automation to the CLI; it does not bundle npm packages.

```bash
node scripts/x-publish.cjs --port <cdpPort> --payload <job.json> [--dry-run]
node scripts/x-reply.cjs --port <cdpPort> --payload <reply.json> [--dry-run]
```

### Payload (`job.json`)

```jsonc
{
  "jobId": "Signals publish job ID",
  "contentItemId": "Signals Content item ID",
  "targetId": "snapshotted target ID when present",
  "text": "Main post body",
  "threadTexts": ["optional tweet 2", "tweet 3"],
  "mediaPaths": ["/abs/path/img.png"],
  "expectedHandle": "@handle"   // required for target-aware jobs
}
```

`mediaPaths` may be `string[]` for a single post, or nested arrays per thread tweet.
Live X and Facebook posts require `SIGNALS_BASE_URL` set to the running local Signals origin. The scripts verify the active job and Content item before opening the browser; `--dry-run` skips this check.

### stdout (last line)

Success:

```json
{"success":true,"handle":"@user","platformPostId":"123","platformUrl":"https://x.com/user/status/123"}
```

Failure:

```json
{"success":false,"error":"…","errorCode":"session_expired|captcha|upload_failed|timeout|wrong_account|unknown"}
```

## X selectors (fragility surface)

| Key | Selector |
|-----|----------|
| primaryColumn | `[data-testid="primaryColumn"]` |
| composeButton | `[data-testid="SideNav_NewTweet_Button"]` |
| composeDialog | `[role="dialog"]` (scope compose modal; avoids home inline composer) |
| composeTweetTextarea | `[role="dialog"] [data-testid="tweetTextarea_{n}"]` |
| composeAddButton | `[data-testid="addButton"]` or `button[aria-label="Add post"]` (focus+Enter preferred) |
| tweetButton | `[role="dialog"] [data-testid="tweetButton"]` |
| fileInput | `[role="dialog"] input[data-testid="fileInput"]` |
| attachments | `[data-testid="attachments"]` |
| profileLink | `[data-testid="AppTabBar_Profile_Link"]` |

## Compose flow

Thread add: prefer `[role="dialog"]`-scoped textareas on compose/post, but add controls may be **global** (`[data-testid="addButton"]` outside dialog). Candidate list includes dialog-scoped then global fallbacks. X lazy-renders add after first tweet has content (~2.5s). **Do not click** add — focus last matching control + Enter (a11y). Duplicate `tweetTextarea_0` slots may appear instead of `tweetTextarea_1`.

### Single-pass text insertion

X Draft.js / Lexical serializes only the focused active block when paragraphs are created with separate `insertParagraph` or per-line `insertText` mutations. `innerText` can still show every line.

1. Inject the full string with one CDP `Input.insertText` (`agent-browser keyboard inserttext` in `x-publish.cjs` and `x-reply.cjs`). Never `document.execCommand("insertText"|"selectAll"|"delete")`.
2. Before Tweet / `[data-testid="tweetButtonInline"]` (modal fallback: `[role="dialog"] [data-testid="tweetButton"]`), compare per-editable selection, Draft leaf texts, and EditorState `getPlainText()` when readable. Missing leaf evidence, DOM/EditorState desync, or flattened paragraphs fail closed. Do not drop a readable EditorState that disagrees with the DOM — `editor_state_mismatch` is the issue's truncated-block mode. `range.toString()` may omit Draft block breaks; treat that collapsed join as the same selection when the block texts still match. Snapshot must not call `selectAll` (that reads the focused slot, not the target). `x-publish.cjs` rechecks every `threadTexts` slot immediately before submit. Re-inject with the same per-editable range select + CDP inserttext (not Control+a).
3. After `[data-testid="reply"]`, prefer `[role="dialog"] [data-testid="tweetTextarea_0"]` + scoped `tweetButton` when that dialog exists (the inline `tweetTextarea_0` stays in the page and is covered). Otherwise use the inline composer + `tweetButtonInline`.
4. On mismatch, re-inject once and recheck. If the snapshot still diverges, abort the command. Do not submit.
5. After clicking Reply, `x-reply.cjs` refreshes the acting profile's `/with_replies` timeline, reads `[data-testid="tweetText"]` on owned cards, and requires the **full** canonical draft. Failure after click is `verify_uncertain` (do not retry / do not click Reply again).

### x-reply.cjs payload

Set `SIGNALS_BASE_URL` to the Local App origin in the brief. Obtain explicit user approval in the thread for the source, acting profile and verbatim text. Record the actual decision time (Unix seconds) and evidence. Include the workflow run ID on workflow replies. Every live browser reply requires the materialized `contentItemId` of an explicitly approved standalone `x/reply` from signals-writing. Never send a composed assist-only proposal or invent evidence. A dry run never submits or records a reply.

```jsonc
{
  "contentItemId": "approved_reply_example",
  "text": "Entire reply",
  "tweetId": "123",
  "sourcePostUrl": "https://x.com/user/status/123",
  "targetId": "tgt_example",
  "workflowRunId": "run_example",
  "approval": {
    "by": "user", "at": 1797100000,
    "text": "Entire reply", "tweetId": "123", "targetId": "tgt_example",
    "evidence": { "kind": "thread_message", "workspaceSlug": "signals", "threadSlug": "example" }
  }
}
```

The script calls Signals before submission and again after verification. Keep the returned `contentItemId` and `engagementId`. Only a confirmed pre-click rejection (click_rejected) releases the draft. For click_uncertain or verify_uncertain, keep the attemptId and reconcile the original record with that attemptId, contentItemId and verified platformPostId via the confirm action at `/api/platforms/x/replies`. Do not click Reply again.

Inline replies are for Social Intent Patrol / agent-browser outbound comments. They are **not** a `PublishJobKind`. Success stdout is the new owned reply, not the parent:

```json
{"success":true,"kind":"reply","handle":"@user","platformPostId":"456","platformUrl":"https://x.com/user/status/456","sourcePostUrl":"https://x.com/user/status/123"}
```

## linkedin-publish.cjs payload for a repost

`kind`, `sourcePostUrl` and `sourcePost` come from `get_publish_job` without a change. Before a real run, the script's check of the job refuses any difference. A dry run doesn't make this check.

```jsonc
{
  "jobId": "Signals publish job ID",
  "contentItemId": "Signals Content item ID",
  "targetId": "target ID of the job",
  "kind": "quote",
  "text": "The person's own words",
  "sourcePostUrl": "https://www.linkedin.com/feed/update/urn:li:activity:7300000000000000001/",
  "sourcePost": { "author": "Alex Example", "opening": "The post's first words" },
  "expectedHandle": "/in/name"
}
```

How it compares: white space and emoji don't count, and a text ends at "…more" or at its first link, because LinkedIn shortens both. First words shorter than 30 characters (without spaces) must be the whole text. When in doubt it stops.

No page of LinkedIn's repost was recorded for this script. It relies on: one button "Repost" on the post's page that says itself that it opens a menu (`aria-haspopup` is `menu` or `true`; without `aria-haspopup`, `aria-expanded` is `true` or `false`); one entry that starts with "Repost with your thoughts"; a window with one text field, the post below it and a "Post" button. If one of them is different, it stops before Post. Right before the click on Repost it reads the page once more. After that click the result is `verify_uncertain` unless it finds an entry that starts with "Repost with your thoughts". Start with `--dry-run`. It opens the post, fills in the text and checks the window, but it doesn't ask Signals for the job and doesn't click Post.

## Verification invariant (P6a port) (owned status ids + max snowflake) **before** compose.
2. Post via compose UI.
3. Poll profile timeline for a **new** owned status where text matches and snowflake id > baseline max.

This prevents false positives from retweets and stale timeline cards.

## Packaging

```bash
scripts/package-signals-publish-skill.sh
```

Upload the zip to the Signals workspace agent-skills endpoint alongside `realtimex-signals`.
