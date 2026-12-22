# Model selection verification, 2026-12-22

At `a64f12b14`, running `node_modules/.bin/vitest run` with the changed test paths in each package passed all 13 files.

| Package | Passed | Scope |
| --- | ---: | --- |
| packages/types | 179 | Model lists, selection age and defaults |
| src | 551 | Provider adapters and API selection |
| webview-ui | 249 | Model selector and selected model hook |

These checks did not exercise live providers or an installed editor.
