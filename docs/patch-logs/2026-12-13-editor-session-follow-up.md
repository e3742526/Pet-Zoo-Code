# Editor session follow-up

Work began from `77e021030caef25478f78282dab70069377eb104` on a clean `main` checkout. The requested finishing prompt is the source of the findings. The earlier [command output and summary record](../archive/patch-logs/2026-12-13-command-output-and-summaries.md) remains historical.

## Open reliability findings

- Rewind still writes chat and API histories separately. A temporary-store regression reproduced a shortened chat with the original API history after the second write failed. A proposed journal was withdrawn because a queued older merge could restore discarded rows. Recovery needs a branch generation checked by every history writer and a coordinated in-memory transition.
- Dory command observations remain task-memory state. A later passing result can survive rewind and observations do not survive task reopen. Do not use them as proof of the current patch.
- Context replacement has partial failed-save handling. Cancellation or a newer turn during a delayed save can still leave a stale replacement on disk. The failure path does not establish restart consistency.
- The large skill catalog is still delivered in full. The prompt now allows ordered stages and bounded missing-name errors, but no bounded discovery candidate or selection-quality evaluation was delivered.

## Verification in progress

Node 22.23.4 was downloaded into temporary storage and checked against the published SHA-256 list. pnpm is 10.8.1. Further results and the final diff disposition will be added here after integration checks.

## Changes and limits

Failed context-history writes now stop the tested automatic and emergency request loops without another provider dispatch. A failed replacement restores the previous in-memory array only when the replacement has not changed. Manual condensation stops if pending tool results cannot be saved. The progress response is sent on failure, and the automatic and emergency indicators start after their setup completes. A queued message was consumed once in a test that explicitly opened a later ask; automatic delivery after failure is not established.

Summary generation checks whether a task-scoped command artifact exists, has data, and has not expired before suggesting `read_command_output`. Compact search states its material limits and warns that no returned location does not prove absence. Skill instructions allow ordered stages, abstention, and required references. Missing-skill errors list at most ten names. The full catalog remains in the prompt.

The handoff draft includes bounded retained user messages and marks truncation. Native targets recheck profile and policy after acquiring the scheduler permit. Native-to-Dory continuation is held before the native source stops. A native adapter can still wait between checkout review and its first request; the guide records that limitation. The native transcript limit can remove older user corrections without a separate omission marker.

## Validation

On macOS, Node 22.23.4 and pnpm 10.8.1:

- The final `pnpm test` run passed 13 of 13 workspace tasks. The extension suite passed 16,309 tests with 42 skips; the webview suite passed 2,741 tests. The first run failed eight task tests while their fixtures were being edited; the final run supersedes it for the final behavior.
- Extension and webview type checks, changed-file ESLint with suppression pruning, `git diff --check`, `pnpm lifecycle:model-check`, and `pnpm webview-recovery:model-check` passed. Suppression counts did not increase.
- Focused runs passed 228 condensation, context, artifact, and output-reader tests; 256 task tests; and 20 skill prompt and tool tests. These overlap the full run.
- A fresh forced `pnpm vsix` built `bin/pet-zoo-code-3.98.2.vsix` with SHA-256 `281b2021b6e113be7ddc86352d7375e9d84e419b491bbb6a0f695014cfd4243f`. It installed in a temporary VS Code profile. The isolated extension-host log reports activation. Sidebar rendering, settings, reopen, and linked-continuation smoke tests were not verified because the isolated window was not accessible through the available UI control.

The short synthetic skill catalog fixture measured 0, 3,079, 10,019, and 33,375 characters before the changes at 0, 6, 50, and 196 skills; after the changes it measured 0, 3,591, 10,531, and 33,887. The fixture uses short synthetic descriptions and is not comparable to the separate 113,689-character research example. No full-prompt or model-selection quality claim is supported.

Six fresh small search fixtures ranked the desired declaration first in five languages and second in one. Their full outputs totaled 678 characters and compact outputs 1,962 characters. These small fixtures do not establish general search quality or savings. Preview and runtime ancestor-rule parity was inspected in source but not tested end to end.

A separate agent reviewed the diff with prior findings in context. The review was not blind and did not run independent tests. No live provider, paid inference, Ubuntu runtime, or live vector service was used. Provider-specific behavior outside the tested mocks remains unqualified. The checkout remains local and uncommitted.
