# Stop generated Antigravity turns

Work started on clean `main` at `6af04cf52`. The report came from the kept-nfc documentation task.
The 18:09 request on macOS used Dory Code 3.98.2 and agy 1.6.1.
After six failed native reads, the CLI generated a batch of Dory calls, a closing turn tag,
and simulated user messages with tool results. The request stopped at 18:14:30.
The task resumed at 18:14:32. The resumed CLI finished at 18:20:55.
The latest saved prompt at 18:25:42 asks to resume the task. The repair did not edit task files.

## Contract and baseline

`cli-subscription/prompt.ts` defines one assistant turn. Only Dory supplies tool results.
`tool-call-protocol.ts` reads tagged JSON. `base-handler.ts` sends each parsed call to the task.
The parser accepts later calls from simulated turns. This conflicts with the prompt.
`process.ts` owns cleanup when a consumer stops reading. The fix must preserve that path,
the order of parallel calls, and literal tags in arguments.

Before the change, 136 tests passed in the Antigravity, Muse Code, Mistral Vibe,
Antigravity events, prompt, tool protocol, and process suites. Five new cases failed.
The old handler waited for an open process or returned a command from a simulated turn.

## Local repair and verification

Only Antigravity enables the transcript markers. The parser stops at a closing turn,
a user turn, or a tool result outside valid arguments. The handler closes the iterator.
It uses the CLI total when available. Otherwise it allows five seconds for a local token
estimate. If the counter fails, usage remains unknown and the request can still show as pending.
The CLI also receives the configured API timeout as its print time limit for each attempt.
This limits long attempts even when the CLI sends status updates.

Independent review found cases before the first call, after malformed JSON, and with a final
result from a process that stays open. The final tests cover all three. Offline replay of the
saved response in chunks of 1, 3, 41, 4096, and 216725 characters returned only the initial
four reads, search, and directory listing. The replay executed no tools.

The final checks ran on macOS with Node 22.23.4 and pnpm 10.8.1.
The initial baseline used Node 24.22.3. The final provider diff from `6af04cf52` has SHA-256
`5bb9c5c4ddade21b2e6f1042e9ace2560922b8726fd3253140165f10ba69ccc3`.

- `pnpm --dir src exec vitest run` passed 160 tests in the seven suites above and timeout configuration.
- `pnpm --dir src run check-types` passed with TypeScript 5.9.3 and the ES2022 target.
- ESLint 9.39.5 with `--prune-suppressions --max-warnings=0`, Prettier 3.9.10, and `git diff --check` passed. Suppression counts did not change.
- The provider now enforces the one-turn contract. No new drift was found in the call format, approval path, task storage, or settings.

`pnpm --dir src exec vsce package --no-dependencies --out` built
`bin/dory-code-3.98.2-antigravity-turns.vsix` with SHA-256
`cfdf5e6fba96134969714e57f20ac5e120683b4969f31889cd86513af939342e`.
The regular VS Code profile received the package with `code --install-extension` and `--force`.
All 1728 extension files matched after excluding the installation metadata that VS Code adds to the manifest.
No window reload was requested. The previous package is `bin/dory-code-3.98.2-845bd131a.vsix`.

The reported parser defect is fixed locally. The installed CLI accepted the timeout flag in help mode.
Live inference with the new build, activation in an existing window, Ubuntu, and the full suite remain untested.
