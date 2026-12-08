# Goal template links: visual evidence for #613

Captured on 2026-12-07 in the guarded **Signals Dev · task-613** Local App, with an empty profile and the synthetic goal **Generate 100 leads** at **40 / 100 leads**, status **active**. The built-in **Contact Web Research** template is actually linked to this goal as **primary** in every before and after screenshot; the linked row and contribution badge are visible.

## Fixture and separate no-snapshot assertion

- Goal ID: `5bwOUs2n5eFyumNQwska2`; template ID: `hK_8KQYjd0KbdJdt7TgA9`.
- The goal started at zero. Entering `40` in the real number field and clicking **Add Progress** changed the current value to 40. No workflow was executed.
- `GET /api/goals/5bwOUs2n5eFyumNQwska2` confirmed one linked template, currentValue 40, targetValue 100 and status active before and after each capture.
- Separately, `GET /api/goals/5bwOUs2n5eFyumNQwska2/progress` returned `{"data":[]}` after the Add Progress action and after every screenshot. No progress snapshot was inserted. The blank chart at a non-zero current value is intentional evidence of this limitation.
- Health identified `kind: dev`, `externalEffects: denied`, `scheduler: disabled`, Node v24.22.2 / ABI 137, data directory `/Users/realtimex/.signals-dev/task-613`, and port 3366. The launcher created this disposable empty fixture; no customer data or `~/.signals` was used. No permission was requested.
- The task-owned browser session `signals-task613-goals-evidence` used its throwaway profile and only the local app origin `http://127.0.0.1:3366`.

## Source provenance

- Before: rendered the exact `src/app/dashboard/goals/[id]/goal-detail-client.tsx` blob from brief base `0059380087412b903d84c0f60531bc45bb411ba1`, SHA256 `31fbfd981c94b86c9596e1b4d12833b1122759c828cfaa7b8b9fcd18c0966d68`, in this guarded checkout. This is a comparison of the base and task component, not a claim that the whole app ran at the base revision.
- After: rendered the exact component blob from text-fix commit `4254e7d6214f57886a99524e78fb4c42a5010ec0`, SHA256 `090db274a265dacf09601a4c8eebfa21b94e3b3a89d49afeb7a3af2578cb5467`.
- The app, goal, linked template, current value and zero snapshots stayed the same. The script restored the committed task component in a `finally` block; a byte comparison against Git passed after capture. No browser text or DOM content was substituted.

## Screenshot matrix

All eight PNGs are raw viewport screenshots, without pixel editing, cropping or annotations. Desktop is **1440 × 1100** CSS pixels and mobile is **390 × 1100**, device scale factor **1**. The matched mobile height includes the complete linked-template row in both versions. Browser color-scheme emulation selected light/dark, and the page class, viewport, scale, visible row and empty chart were asserted before each screenshot.

| View | Before | After |
| --- | --- | --- |
| Desktop light | `before_goal_detail_desktop_light.png` | `after_goal_detail_desktop_light.png` |
| Desktop dark | `before_goal_detail_desktop_dark.png` | `after_goal_detail_desktop_dark.png` |
| Mobile light | `before_goal_detail_mobile_light.png` | `after_goal_detail_mobile_light.png` |
| Mobile dark | `before_goal_detail_mobile_dark.png` | `after_goal_detail_mobile_dark.png` |

Commands attached `agent-browser --session signals-task613-goals-evidence` to the host-assigned CDP port 9386, matched the goal content tab, and focused it through RealTimeX. Captures used `set viewport <width> <height> 1`, `set media light|dark`, a bounded source/theme/font wait, scroll to the top and `screenshot <path>`. Fresh served HTML and a reload were checked after the component swap. PNG dimensions were read from their IHDR headers and matched the requested viewport.

The new instruction wraps inside the mobile card and names the real number field and **Add Progress** button. The linked template name and primary badge remain visible. Mobile header clipping and horizontal scrolling already occur in the before view and remain outside #613.

## PNG SHA256s

| File | SHA256 |
| --- | --- |
| `before_goal_detail_desktop_light.png` | `b4351ee19180f7f10aa9b09af46209bd0a560a3c73f190e9221f1f857ea5e4fd` |
| `before_goal_detail_desktop_dark.png` | `a38e7e53ccf53440a2ff9144e4d083ea2b83ac0d514a28a182a0eb8483ebef47` |
| `before_goal_detail_mobile_light.png` | `a4e860d556ea68d2ea090c3b378fac59019a4645a7d9ec1a753ecd6fcb673a13` |
| `before_goal_detail_mobile_dark.png` | `91ce2a39d827b126acc6e5d52125e9e6e7f5c37a93c8a20d0e313cffc44d3cad` |
| `after_goal_detail_desktop_light.png` | `437c2222c764f2938c655ad0b8519b7bceca44d8d2b48e7d8c018483b13dd2d1` |
| `after_goal_detail_desktop_dark.png` | `f8f3a2c86dd58dc226e4357c9aa982e6869c8d47b3e301d60942d238fddc7896` |
| `after_goal_detail_mobile_light.png` | `c0f937314a41a903390d64b50c332407b8b261d0b2581848d1ae9137388ac7d7` |
| `after_goal_detail_mobile_dark.png` | `5bc4c6aaa080f3ea48046ecfa471990cb41cb897da892c208a3b9c3ab70b0117` |
