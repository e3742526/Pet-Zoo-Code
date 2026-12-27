# Agent engines

Dory runs its own tools, modes, and task controls by default. A supported provider profile also lets you run Codex or Claude Agent in the Dory composer. Each native engine uses its own tool and session controls.

## Set up a native engine

Use a trusted local workspace on macOS or Linux. Install the matching CLI. Dory checks the first executable on the extension host PATH. On macOS and Linux it also searches `~/.local/bin` and `~/.local/node/bin` in that order.

| Profile       | Native engine | CLI version          | Billing route                                                                                                       |
| ------------- | ------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| OpenAI Codex  | Codex         | Codex CLI 0.180.x    | Sign in to Codex with your ChatGPT account. Usage goes to that account and workspace.                               |
| OpenAI Native | Codex         | Codex CLI 0.180.x    | Select direct OpenAI API billing. Codex uses the API key saved for this profile.                                    |
| Anthropic     | Claude Agent  | Claude Code 2.1.358+ | Sign in to Claude Code with your Claude account, or select direct Anthropic API billing and supply the profile key. |

Use stable patches in the Codex 0.180 and Claude Code 2.1 lines. Claude Code must be at least 2.1.358. The original Codex 0.159.0 and Claude Code 2.1.284 builds also remain supported. Dory records the exact version for each session. After an upgrade, use a new task or a reviewed handoff if the old session cannot resume.

Both CLI executables come from the user installation. The VSIX does not include them. Dory starts Claude Code with `--input-format stream-json --output-format stream-json` and sends its requests through that connection. Dory sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`. Claude Code then runs each command in the foreground of the turn. Dory uses the Anthropic-published executable with the user's own account or key. Anthropic's terms apply to the usage and distribution. See the [Claude Code legal and compliance guidance](https://code.claude.com/docs/en/legal-and-compliance).

1. Open **Settings → Providers** and select a direct provider profile from the table.
2. Under **Native agent billing**, select the route and save. For a subscription, sign in through the native CLI on the same host. For API billing, enter the key in the provider profile.
3. Start a new Dory task. Under the prompt, select **Codex** or **Claude Agent**. Check the model, profile, and billing route before sending. A setup message and **Check setup** action are available when the runtime cannot use that connection.
4. Use **Stop** to interrupt the turn. Dory accepts one turn at a time for a native task. Unsent text stays in the prompt box. Reopen the task from history and send a new message to resume that native session.

The setting applies to new tasks for the selected profile. To disable native sessions for a profile, select **Dory** in a new task, then set **Native agent billing** to **Use Dory only** and save. Native history remains readable. To resume a native task, restore its original connection and runtime.

## Continue and review files

**Continue with Codex** and **Continue with Claude Agent** open a handoff review for a new linked task. Dory stops the old run before it prepares the handoff. Review the objective, base revision, and current checkout status. Check the recent command results. Add any details the next engine needs. Select **Start linked task** when the target model and connection are correct. You can open the source and destination tasks from their history links.

The draft changes Dory context mentions to plain text. For example, `@/src/app.ts` becomes `src/app.ts`. Do not add mentions or slash commands to the draft. Dory checks the edited text before it closes the source task.

If you select **Cancel**, Dory opens the stopped source task again, and you can continue it. Dory also opens it again if the review or the linked task cannot start. The draft stays open after a failed start. Correct the problem and select **Start linked task** again. If you open another task, Dory closes the draft.

**Continue with Dory** is unavailable. Dory cannot recheck the review at the first provider request without risking an incorrect history link. The source run continues when you select this action. Reopen the source task or choose a native engine.

Dory shows up to eight recent commands. It omits arguments and output. It labels unrecognized commands as `shell`. A tool error or an unknown exit code does not establish a test result. Check the current files before you rely on earlier results. Native task history keeps these observations with the action rows. Dory tasks keep them for the open task.

Dory compares the Git revision, status, staged changes, tracked diff, and untracked file contents when you start the linked task. Git does not include unsaved editor changes or ignored files. Review those files separately. Dory checks a symbolic link itself and skips its target. Review requires a readable Git checkout. Dory stops the handoff if it cannot read the Git data or if untracked files exceed 2,048 files or 64 MiB.

The native engine can wait after the last checkout check and before its first request. A change during that interval is not detected. Keep the checkout unchanged while the linked task starts, then review the files again.

Use **Review changes** to check the original and current checkout status and tracked Git changes. Where the checkpoint service can capture a snapshot, **Export recovery files** saves a ZIP of the pre-task files outside the checkout. Review the files and copy back only what you need. Then use a linked continuation with an updated handoff so the next agent has the corrected file state. The archive follows Dory's checkpoint exclusions. It contains file contents and does not record index staging.

If you select **Stop** while a command is running, Dory looks for the processes that the engine started. Dory releases the checkout reservation when all of them have stopped. Dory cannot find a command that detached itself from the engine before you selected **Stop**. Check for such a command yourself before you start another task.

Dory keeps the reservation if a process continues, if the engine exits before Dory can look for its commands, or if the process list is not available. Stop the remaining process and check the checkout before starting another task there. On macOS or Linux, the reservation directory is in the extension host's temporary directory under `dory-agent-writers-*`. Each reservation's `owner.json` identifies the checkout. The error message shows the path of the reservation folder. Remove a stale reservation only after you confirm the old task and its child processes have stopped.

## Native controls

| Control                       | Native behavior                                                                                                                                                                                                                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text and prompt shortcuts     | Send plain prompt text. Dory context mentions and slash commands must be removed before Send.                                                                                                                                                                                             |
| Images                        | Use supported PNG, JPEG, GIF, or WebP images. Codex checks the selected model's catalog capabilities.                                                                                                                                                                                     |
| Tools and approvals           | The native runtime runs its tools. Dory displays native actions and can answer supported approval requests. A Codex file request shows the files and the reason. **Allow once** applies to one request.                                                                                   |
| Modes and custom instructions | Native presets and native repository instructions apply. Dory mode switching, custom system instructions, and automatic approval controls apply to the Dory engine.                                                                                                                       |
| Isolation                     | Codex starts in workspace-write with network access outside its sandbox subject to native review. Claude uses its default native permissions. A permission dialog does not create a sandbox.                                                                                              |
| MCP and delegation            | Codex can use its native configuration. Claude uses strict MCP configuration. Dory disables the Claude tools for subagents, plan mode, worktrees, schedules, monitors, and remote triggers, because the process ends with each turn. Dory MCP and its task-delegation tools are separate. |
| Shell environment             | Codex commands get the basic variables, for example `PATH`, `HOME`, and the locale. They do not get other variables of the extension host, such as API keys.                                                                                                                              |
| Model changes                 | Codex can use a different model for a turn after its own safety check. The transcript then shows a notice with both model names.                                                                                                                                                          |
| Questions                     | Claude Agent can request answers through its native user-input tool. The stable Codex connection supports its command and file approval requests.                                                                                                                                         |
| Resume and checkpoints        | A task resumes its saved native thread or session. Dory's per-tool checkpoint rewind and native conversation forking are unavailable in these controls.                                                                                                                                   |
| Usage                         | The open task shows the most recent runtime token counts. Input includes cached tokens. Codex reports the total for the thread, and Claude reports the total for the last turn. Dory does not save those counts to task history or calculate a charge from them.                          |
| Other model calls             | Native tasks use a local title derived from the prompt. Prompt enhancement is unavailable. The source-control commit-message command uses its own configured provider.                                                                                                                    |

The Dory transcript keeps up to 250 rows and up to 32,000 UTF-16 code units per row. The Markdown export uses the saved rows.

## Verify and maintain

The [architecture decision record](architecture/adr/0006-native-agent-sessions.md) describes the scheduler, history, and process boundaries. Run focused host tests from `src` and composer tests from `webview-ui` before changing the integration. Use the pinned Docker renderer for the composer baseline.

For a Codex update, run `codex app-server generate-ts --out <scratch-directory>` with the proposed executable. Compare the stable types for initialization, config, account, model listing, thread start, explicit resume, turn history, turn start, interruption, and server requests with the validators in the adapter. Update the fake-process scenarios when the wire shape changes. For a Claude update, compare the `claude` arguments, the `initialize`, `can_use_tool`, and `interrupt` control messages, and the turn events with the validators in the adapter. The types in the Claude Agent SDK release that matches the CLI version are a reference for these messages. Check initialization and account metadata without sending a prompt. Update the fake-process scenarios when the wire shape changes. Check the published CLI compatibility and terms.

For a live smoke test, use a disposable trusted Git checkout and an authorized account. Send the turns through the Dory adapters. A script that reads the CLI output directly does not test the validators in the adapters. Run the workflow separately with each engine. Ask the engine to inspect a tracked file, make one simple edit, and run a local check. Deny a requested action and confirm the checkout does not contain that action's change. Start another turn, stop it, and reopen the same task from history. Confirm the displayed model, connection, and billing route before resuming. Test an image separately if the selected model supports it. Record the tool versions and results. Keep credentials and prompts out of the test record.
