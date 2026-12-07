# Goal template links: visual evidence for #613

Captured on 2026-12-07 in the guarded **Signals Dev · task-613** Local App, with an empty profile and one synthetic goal named “Generate 100 leads”. The current value was set to 40, target 100, status active, with no linked template or saved progress snapshots. `GET /api/goals/<id>/progress` returned `{"data":[]}` after the value update.

The app's health response identified `kind: dev`, `externalEffects: denied`, `scheduler: disabled`, Node v24.22.2 / ABI 137, and the dedicated task-613 data directory. No permission was requested. The browser used its own throwaway profile and only the local Dev app origin.

## Source provenance

- Base: `0059380087412b903d84c0f60531bc45bb411ba1`.
- Changed application code: `5b23fed0542115d5f6e4d33ce6e26797a60fa99f`, tree `521ed5709600758221de819df64b3bf66e8403b4`.
- Before: rendered the exact base blob of `src/app/dashboard/goals/[id]/goal-detail-client.tsx` in this task's checkout. Its SHA256 was `31fbfd981c94b86c9596e1b4d12833b1122759c828cfaa7b8b9fcd18c0966d68`. The other task source deltas were comments and tests, not rendering or behavior changes. No browser text or DOM was substituted.
- After: restored the exact head blob of that component, SHA256 `cba50891d5e1a0f1acd3de5bd7e915eb97a62bccf277442f65c979f69bb7fbd3`, and waited for the informational-link sentence to render. The synthetic goal and data stayed the same.

## Screenshot matrix

Screenshots are raw viewport captures from the running app. Desktop is 1440 × 1100 CSS pixels; mobile is 390 × 1000. Device scale factor is 1. Themes were selected with browser color-scheme emulation and verified against the page's `light` / `dark` class before each capture.

| View | Before | After |
| --- | --- | --- |
| Desktop light | `before_goal_detail_desktop_light.png` | `after_goal_detail_desktop_light.png` |
| Desktop dark | `before_goal_detail_desktop_dark.png` | `after_goal_detail_desktop_dark.png` |
| Mobile light | `before_goal_detail_mobile_light.png` | `after_goal_detail_mobile_light.png` |
| Mobile dark | `before_goal_detail_mobile_dark.png` | `after_goal_detail_mobile_dark.png` |

Commands used the host-assigned CDP port with `agent-browser --session signals-task613-goals-evidence`, then `set viewport <width> <height> 1`, `set media light|dark`, a bounded `wait --fn` for the expected theme and source-specific sentence, and `screenshot`. The CLI saved each PNG in its temporary screenshot directory; the bytes were copied unchanged to these committed paths. Initial full-page captures had a browser scaling artifact and were replaced by these viewport captures.

The changed sentence wraps within the mobile card. Header action buttons already extend beyond the narrow viewport in the base capture; that existing layout issue is outside #613.

The blank chart at a current value of 40 is intentional evidence: manual value updates do not create historical snapshots. The guide now states this limitation.
