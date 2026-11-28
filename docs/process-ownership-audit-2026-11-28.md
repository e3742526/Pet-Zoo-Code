# Process ownership and saved data audit

**Revision** `246a61830` on `main`, November 28, 2026. The worktree was clean at baseline. The review traced the VS Code webview, extension host, CLI, IPC package, terminal adapters, native agents, task history, and legacy import. It followed the paths below across package boundaries. It sampled provider-independent execution paths and the two native adapters.

## Results

The review found **8 high, 5 medium, and 1 low** findings. Address the operations with effects outside their apparent scope first. An IPC caller can ask for a task tab and trigger an editor revert. A command-row Stop can abort multiple commands. A background transition can cancel the user's deadline while the process continues. Two other ordinary actions, switching tasks and resuming Claude, can remove data from Dory's record.

**Local checks.** a real shell produced 6,011 bytes and Dory's artifact contained 6,001. An IPC client reported ready before its second acknowledgment. Edits to a previously listed untracked file left all three Git handoff inputs unchanged. A point-in-time host process scan found **zero defunct processes**. An orphaned worker can still be alive and absent from that count. The Execa process-tree finding below is a source trace.

| Finding                                                                                                 | Severity | Confidence | Path and evidence               | First repair                         |
| ------------------------------------------------------------------------------------------------------- | -------- | ---------- | ------------------------------- | ------------------------------------ |
| [IOP-IPC-001](#iop-ipc-001) · Task commands can affect the whole editor window                          | High     | Confirmed  | IPC workbench commands, traced¹ | Explicit task scope                  |
| [REL-TERM-001](#rel-term-001) · A background command loses its user timeout                             | High     | Confirmed  | Background timeout, traced      | Process-owned deadline               |
| [DAT-CLAUDE-001](#dat-claude-001) · A resumed Claude turn can replace the previous answer               | High     | Confirmed  | Claude resume, traced           | Stable message identity              |
| [DAT-OUTPUT-001](#dat-output-001) · Switching tasks removes command output still referenced by history  | High     | Confirmed  | Reopen saved output, traced     | Reference-based retention            |
| [CON-START-001](#con-start-001) · Checkout contention can leave a successful start with no running task | High     | Confirmed  | Checkout admission, traced      | Admission acknowledgment             |
| [CON-TERM-001](#con-term-001) · A command row can stop another command                                  | High     | Confirmed  | Row Stop, traced                | Scoped command dispatch              |
| [REL-EXECA-001](#rel-execa-001) · Execa cancellation can leave a child process running                  | High     | Likely     | Execa tree, traced              | Verified process-group shutdown      |
| [CON-NATIVE-001](#con-native-001) · An older native view can overwrite a newer saved transcript         | High     | Likely     | Two native views, traced        | Generation-checked transcript commit |
| [IOP-OUTPUT-002](#iop-output-002) · The output file can omit the final line                             | Medium   | Confirmed  | EOF during spill, executed²     | Lossless stream capture              |
| [CON-CLI-001](#con-cli-001) · A signal can let the CLI exit before cleanup finishes                     | Medium   | Likely     | CLI shutdown, traced            | Shared shutdown promise              |
| [DAT-HANDOFF-001](#dat-handoff-001) · Handoff review misses edits within an untracked file              | Medium   | Confirmed  | Handoff review, executed²       | Content-based review                 |
| [STT-IPC-001](#stt-ipc-001) · Reconnect reports ready before the new client ID arrives                  | Medium   | Confirmed  | IPC reconnect, executed²        | Connection-scoped acknowledgment     |
| [DAT-USAGE-001](#dat-usage-001) · Native token usage has no durable scope                               | Medium   | Confirmed  | Native usage, traced            | Explicit usage scope                 |
| [REL-IMPORT-001](#rel-import-001) · An interrupted import can leave an invisible staging directory      | Low      | Likely     | Import staging, traced          | Owned staging recovery               |

¹ The routing test executed the new-tab command sequence against a mock workbench. Window effects and cancellation scope were traced.  
² Runtime observations cover the boundary described in the finding. The handoff check used real Git commands in a temporary checkout. Its controller comparison was traced.

## Findings

### IOP-IPC-001

**Task commands can affect the whole editor window.** Opening an editor task issues Revert File and Close All Editors before creating the new tab. CloseTask requests Save Files and Close Window. CancelTask acts on the current sidebar task. The wire names describe task actions. The handlers send window commands. Neither CancelTask nor CloseTask accepts a target ID.

The tab factory can fail after the workbench commands have run. A focus change can also change which task receives CancelTask. Unsaved edits and unrelated work can be affected before a new task exists. The mocked routing test requires the workbench calls. No live editor was changed during this audit.

**Boundary and repair.** A task operation should identify its task and keep unrelated editors under the user's control. Open the provider tab directly. Give window shutdown its own explicit operation. Define task-scoped close and cancel while preserving a documented migration path for existing clients.

**Regression check.** Use a dirty editor and two tasks in a disposable VS Code window. A failed task-tab open must preserve both editors. A scoped close must affect only its task.

**Evidence.** `await vscode.commands.executeCommand("workbench.action.files.revert")`. api.ts [L134](../src/extension/api.ts#L134), [L139](../src/extension/api.ts#L139), [L231](../src/extension/api.ts#L231), [L232](../src/extension/api.ts#L232) · ipc.ts [L72](../packages/types/src/ipc.ts#L72)

### REL-TERM-001

**A background command loses its user timeout.** A model timeout calls continue(). The tool returns a background result and clears the user's timer while the child can still run. The timer and process-map entry belong to the foreground wait. That wait ends before the process does.

Set an agent timeout shorter than the operator's nonzero timeout on a command outside the timeout allowlist. The process can keep consuming resources or changing files beyond the configured limit. A task-scoped terminal control can also lose its handle.

**Boundary and repair.** The command owner must enforce a configured execution deadline through exit or confirmed termination. Keep the hard deadline and command handle with the live process. Release both on exit. Keep the foreground response independent.

**Regression check.** Use fake timers. Detach at two seconds, advance through a ten-second user limit, assert exactly one abort, and check a naturally completed command clears its timer.

**Evidence.** `clearTimeout(userTimeoutId)`. ExecuteCommandTool.ts [L632](../src/core/tools/ExecuteCommandTool.ts#L632), [L646](../src/core/tools/ExecuteCommandTool.ts#L646), [L653](../src/core/tools/ExecuteCommandTool.ts#L653), [L668](../src/core/tools/ExecuteCommandTool.ts#L668), [L670](../src/core/tools/ExecuteCommandTool.ts#L670)

### DAT-CLAUDE-001

**A resumed Claude turn can replace the previous answer.** Each Claude run resets its message counter to zero. Streaming restarts at the same session-based row ID on later turns. The controller appends streaming text to the old row, then replaces that row with the new final text. It saves the resulting array.

Send two turns in the same session. Let both emit message_start and a final assistant message while their rows are within the 250-row limit. Dory can show the second answer beside the first prompt and omit the original answer from its export. The native provider's own history is separate.

**Boundary and repair.** Each distinct assistant message needs a distinct ID across resumed turns. Partial and final events for one message must share that ID. Use the SDK message ID when it is stable across partial and final events, or allocate an ID per message and map final events to it.

**Regression check.** Feed two streaming turns through the adapter and controller. Reopen the saved transcript and export it. Assert both answers occur once and in order.

**Evidence.** `` if (event.event.type === "message_start") partialId = `${id}-${++messageNumber}` ``. claude.ts [L83](../src/core/agent-engines/claude.ts#L83), [L223](../src/core/agent-engines/claude.ts#L223), [L248](../src/core/agent-engines/claude.ts#L248), [L288](../src/core/agent-engines/claude.ts#L288) · NativeAgentController.ts [L110](../src/core/agent-engines/NativeAgentController.ts#L110), [L260](../src/core/agent-engines/NativeAgentController.ts#L260), [L263](../src/core/agent-engines/NativeAgentController.ts#L263)

### DAT-OUTPUT-001

**Switching tasks removes command output still referenced by history.** A large command result gives the model a file ID. Switching tasks aborts the old task, disposes it, and unlinks its command files. Cleanup keys on disposal of the in-memory task instance. The saved conversation survives that event.

Switch away after a spill to disk, reopen the original task, and request the ID from its recorded tool result. The preview can survive while the only full copy saved by Dory is gone. Repeating a command can produce different output or additional side effects.

**Boundary and repair.** An artifact referenced by a retained conversation needs the same retention rule as that reference. Keep referenced output until history deletion or explicit pruning. Coordinate cleanup with writers and other instances of the same task.

**Regression check.** Spill output to a temporary task directory. Switch, reopen, and read the original bytes. Then delete the task and check that the artifact is removed.

**Evidence.** `return OutputInterceptor.cleanup(outputDir)`. ExecuteCommandTool.ts [L769](../src/core/tools/ExecuteCommandTool.ts#L769) · ClineProvider.ts [L805](../src/core/webview/ClineProvider.ts#L805) · Task.ts [L3679](../src/core/task/Task.ts#L3679), [L3793](../src/core/task/Task.ts#L3793) · OutputInterceptor.ts [L393](../src/integrations/terminal/OutputInterceptor.ts#L393) · ReadCommandOutputTool.ts [L142](../src/core/tools/ReadCommandOutputTool.ts#L142)

### CON-START-001

**Checkout contention can leave a successful start with no running task.** A regular Dory task is registered before it tries to reserve the checkout. The scheduling call runs separately. A correlated API start can return a task ID and success. A checkout reservation error rejects the scheduled callback. A fresh task supplies no error handler. The wrapper logs the failure after the caller has obtained its task.

Open a second window on the same checkout while the first owns the reservation. A stale reservation after a crash follows the same path. The task can remain selected without running or publishing a start failure. Retrying against the same reservation repeats the problem.

**Boundary and repair.** A caller needs an actionable failure if the task cannot begin work. Acknowledge the checkout claim separately from task completion. On failure, settle the registered task and publish the cause to the initiating UI or IPC client.

**Regression check.** Use two providers with one disposable checkout. While A holds the reservation, B must receive a bounded failure. After A releases it, B must start once.

**Evidence.** `scheduleTask(this.taskScheduler, task, "createTask")`. ClineProvider.ts [L223](../src/core/webview/ClineProvider.ts#L223), [L230](../src/core/webview/ClineProvider.ts#L230), [L4418](../src/core/webview/ClineProvider.ts#L4418), [L4420](../src/core/webview/ClineProvider.ts#L4420) · checkoutWriter.ts [L20](../src/core/agent-engines/checkoutWriter.ts#L20) · api.ts [L119](../src/extension/api.ts#L119)

### CON-TERM-001

**A command row can stop another command.** A row displays one execution ID, but its Stop message carries only the verb. The host looks up the current task and aborts every process in its map. The host drops the row identity at the webview boundary. It cannot distinguish different commands or a stale click.

With two entries, one click aborts both. A click delivered after navigation can act on the newly selected task. An empty map makes the operation a silent no-op. The wrong process can stop. This is separate from the correctly scoped automatic timeout in the focused command test.

**Boundary and repair.** A row-level control must keep its task and execution identity from click to dispatch. Send task and execution IDs. Map the displayed execution to its live handle and reject stale clicks. Keep any deliberate task-wide action distinct.

**Regression check.** With two commands, click Stop on A and observe only A. Repeat after switching tasks. A late click must not act on B.

**Evidence.** `for (const process of this.terminalProcesses.values()) process.abort()`. CommandExecution.tsx [L234](../webview-ui/src/components/chat/CommandExecution.tsx#L234) · webviewMessageHandler.ts [L987](../src/core/webview/webviewMessageHandler.ts#L987) · Task.ts [L2660](../src/core/task/Task.ts#L2660) · ExecuteCommandTool.ts [L612](../src/core/tools/ExecuteCommandTool.ts#L612), [L670](../src/core/tools/ExecuteCommandTool.ts#L670)

### REL-EXECA-001

**Execa cancellation can leave a child process running.** Execa replaces the shell PID with the first detected child. Abort signals the shell and that PID, then enumerates descendants of the stored PID. For a shell with sibling children, the first child's subtree excludes its siblings. Terminating the parent can also change the tree before enumeration finishes.

Cancel a pipeline or a shell with two long-lived child workers after the PID update. Shell optimizations and timing affect the outcome. A surviving child could keep an output pipe open or keep writing after its task relinquishes ownership. This is a possible live orphan. The process scan found zero defunct processes.

**Boundary and repair.** Cancellation should retain a stable handle for all processes the command owns until shutdown is verified. Keep the spawned handle separate from a display PID. On macOS and Linux, use an owned process group where appropriate and wait for verified exit.

**Regression check.** In an isolated checkout, cancel a benign two-worker fixture. Check the shell and both workers have exited before releasing ownership. Repeat before and after PID discovery.

**Evidence.** `this.pid = actualPid`. ExecaTerminalProcess.ts [L65](../src/integrations/terminal/ExecaTerminalProcess.ts#L65), [L70](../src/integrations/terminal/ExecaTerminalProcess.ts#L70), [L174](../src/integrations/terminal/ExecaTerminalProcess.ts#L174), [L185](../src/integrations/terminal/ExecaTerminalProcess.ts#L185), [L204](../src/integrations/terminal/ExecaTerminalProcess.ts#L204) · TerminalRegistry.ts [L377](../src/integrations/terminal/TerminalRegistry.ts#L377)

### CON-NATIVE-001

**An older native view can overwrite a newer saved transcript.** Each window loads its own row array. A later send reuses that array and persists the entire snapshot. Final persistence also occurs after the writer reservation is released. Atomic file replacement serializes writes. The native rows writer supplies neither a merge nor an attempt check. A turn-state check protects a different file.

Open the same session in A and B. Let A add a turn, then send from B's already-open view. Even sequential checkout ownership leaves B with old rows. A peer's user or assistant rows can disappear from the Dory transcript and export. The likelihood depends on window order and engine replay.

**Boundary and repair.** A writer must establish the latest saved rows after gaining ownership and keep ownership through the final commit. Reload or merge the latest projection under ownership, reject stale generations, and finish the final write before releasing the reservation.

**Regression check.** Hold two views open. Delay A's final save and send from B. A fresh reader must find both turns in order regardless of which write completes first.

**Evidence.** `await safeWriteJson(await this.rowsFile(view.taskId), [...view.rows])`. NativeAgentController.ts [L110](../src/core/agent-engines/NativeAgentController.ts#L110), [L286](../src/core/agent-engines/NativeAgentController.ts#L286), [L321](../src/core/agent-engines/NativeAgentController.ts#L321), [L463](../src/core/agent-engines/NativeAgentController.ts#L463), [L486](../src/core/agent-engines/NativeAgentController.ts#L486), [L496](../src/core/agent-engines/NativeAgentController.ts#L496), [L558](../src/core/agent-engines/NativeAgentController.ts#L558)

### IOP-OUTPUT-002

**The output file can omit the final line.** A real shell returned 6,011 bytes. Its saved command file contained 6,001. The missing ten bytes were the final text AUDIT_TAIL. Execa publishes only complete lines to the interceptor. The completion callback compresses the full string for display but finalizes the file from line callbacks alone.

A long line and newline triggered the 5 KiB spill. A final line ended at EOF without a newline. The advertised full file can omit a final result or error. Continuing in the background also removes the Execa line listener that feeds the file.

**Boundary and repair.** The byte count and the retrievable file must match the complete output passed to the completion callback. Feed storage directly from the output stream. Keep UI line buffering independent. Flush the final fragment exactly once at EOF.

**Regression check.** Assert byte-for-byte equality for output above the spill threshold with and without a trailing newline. Repeat with output after the foreground wait ends.

**Evidence.** `let index = output.lastIndexOf("\n")`. ExecaTerminalProcess.ts [L95](../src/integrations/terminal/ExecaTerminalProcess.ts#L95), [L153](../src/integrations/terminal/ExecaTerminalProcess.ts#L153), [L232](../src/integrations/terminal/ExecaTerminalProcess.ts#L232), [L235](../src/integrations/terminal/ExecaTerminalProcess.ts#L235) · ExecuteCommandTool.ts [L539](../src/core/tools/ExecuteCommandTool.ts#L539), [L557](../src/core/tools/ExecuteCommandTool.ts#L557), [L697](../src/core/tools/ExecuteCommandTool.ts#L697)

### CON-CLI-001

**A signal can let the CLI exit before cleanup finishes.** Normal completion, the error path, and the signal handler await disposeHost(). Its boolean becomes true before host.dispose() completes. A second caller sees the flag and returns immediately. It can flush output and call process.exit() while the first caller is still disposing the extension.

Deliver SIGTERM while normal completion is awaiting extension deactivation or temporary directory removal. The CLI could leave temporary files or stop before its host releases resources. Intentional signal-only waiting is a separate feature.

**Boundary and repair.** Every exit path must await the same pending shutdown operation. Memoize the disposal promise and join it from every exit path. Have one owner select the exit code.

**Regression check.** Hold host.dispose() open with a deferred promise. Deliver a signal after normal shutdown starts. Assert no exit before release and exactly one disposal.

**Evidence.** `hostDisposed = true`. run.ts [L433](../apps/cli/src/commands/cli/run.ts#L433), [L437](../apps/cli/src/commands/cli/run.ts#L437), [L439](../apps/cli/src/commands/cli/run.ts#L439), [L518](../apps/cli/src/commands/cli/run.ts#L518), [L523](../apps/cli/src/commands/cli/run.ts#L523), [L562](../apps/cli/src/commands/cli/run.ts#L562) · extension-host.ts [L583](../apps/cli/src/agent/extension-host.ts#L583), [L604](../apps/cli/src/agent/extension-host.ts#L604)

### DAT-HANDOFF-001

**Handoff review misses edits within an untracked file.** In a disposable Git repository, changing new.txt from draft A to draft B changed its bytes. All three inputs to the review fingerprint stayed identical. Git status supplies untracked names. The HEAD diff supplies tracked changes. Each failed Git read also maps to the same literal Unavailable.

Edit the contents of an already listed untracked file without renaming it. Repeated diff failures can also compare equal, including at the configured output limit. The next engine can receive a checkout with content that changed after review. The test exercised Git inputs. The final comparison was source-traced.

**Boundary and repair.** A reviewed handoff must define which changes invalidate it and identify an incomplete comparison. Include content identity for untracked files covered by review. Represent a failed comparison separately and request a fresh review.

**Regression check.** Test changes to tracked and untracked contents, an unchanged checkout, and an unavailable diff. Start a linked task only for a valid reviewed state.

**Evidence.** `return { base, changes, reviewedState: fingerprint(base, changes, tracked) }`. NativeAgentController.ts [L583](../src/core/agent-engines/NativeAgentController.ts#L583), [L584](../src/core/agent-engines/NativeAgentController.ts#L584), [L586](../src/core/agent-engines/NativeAgentController.ts#L586), [L676](../src/core/agent-engines/NativeAgentController.ts#L676) · process.ts [L95](../src/core/agent-engines/process.ts#L95)

### STT-IPC-001

**Reconnect reports ready before the new client ID arrives.** With a real local socket, isReady was false on the first Connect and true on the second Connect. The second Ack then assigned a different client ID. Disconnect clears only the connection flag. Reconnect reuses the old client ID until Ack arrives. sendCommand also accepts calls before the first acknowledgment.

A consumer checks isReady from its reconnect listener and sends immediately. On a first connection the same call can lack a required client ID. Early commands can be rejected or carry an expired reply address. The probe sent a benign command only after Ack and verified its delivery.

**Boundary and repair.** Readiness must refer to the current connection and its acknowledgment. Clear the ID on disconnect. Accept commands only after the current acknowledgment or queue them explicitly. Define what pending sends do on disconnect.

**Regression check.** Exercise first connect, disconnect, reconnect, and second Ack. Assert readiness and the outgoing ID at each boundary.

**Evidence.** `return this._isConnected && this._clientId !== undefined`. ipc-client.ts [L55](../packages/ipc/src/ipc-client.ts#L55), [L79](../packages/ipc/src/ipc-client.ts#L79), [L97](../packages/ipc/src/ipc-client.ts#L97), [L145](../packages/ipc/src/ipc-client.ts#L145) · ipc.ts [L118](../packages/types/src/ipc.ts#L118)

### DAT-USAGE-001

**Native token usage has no durable scope.** Codex supplies thread totals. Claude supplies counts from its result event. Both overwrite the same live input/output pair. History starts at zero and never receives the pair. The shared view has no scope field. The history writer settles only the turn state, and reopening reconstructs the view without usage.

Complete a native turn that reports tokens, then reopen it or sort History by Most Tokens. A live count disappears and history sorts that native task as zero usage. The zero cost field also cannot establish that a run was free.

**Boundary and repair.** Users need to distinguish turn, session, and unavailable counts when viewing or sorting history. Define the unit and scope for each adapter. Store known usage with its scope, preserve unknown values on older rows, and keep cost independent.

**Regression check.** Use two turns per engine. Assert live and reopened values, correct history sorting, and no double counting for cumulative updates.

**Evidence.** `task.usage = { input, output }`. codex.ts [L280](../src/core/agent-engines/codex.ts#L280) · claude.ts [L291](../src/core/agent-engines/claude.ts#L291) · NativeAgentController.ts [L391](../src/core/agent-engines/NativeAgentController.ts#L391), [L444](../src/core/agent-engines/NativeAgentController.ts#L444), [L560](../src/core/agent-engines/NativeAgentController.ts#L560) · useTaskSearch.ts [L71](../webview-ui/src/components/history/useTaskSearch.ts#L71)

### REL-IMPORT-001

**An interrupted import can leave an invisible staging directory.** Each import creates a uniquely named staging directory. Normal unwinding removes it. Task discovery excludes names starting with an underscore. A retry allocates a different staging directory. The importer and history scanner have no reclamation path for the previous directory.

A host terminates after copying a transcript and before rename. Another host may still be importing a different task, so unconditional sweeping is unsafe. Retry can publish the correct task while the abandoned copy continues to consume storage outside the history UI.

**Boundary and repair.** Recovery should account for temporary files after the host exits before its finally block can run. Track staging ownership and reclaim only directories proven abandoned. Keep the existing atomic promotion and concurrent-import protection.

**Regression check.** Restart with a partial old stage and a second active importer. Confirm recovery removes only the abandoned files and exposes one complete task.

**Evidence.** `const taskDirNames = dirEntries.filter((name) => !name.startsWith("_") && !name.startsWith("."))`. importLegacyTaskHistory.ts [L346](../src/core/task-persistence/importLegacyTaskHistory.ts#L346), [L394](../src/core/task-persistence/importLegacyTaskHistory.ts#L394), [L409](../src/core/task-persistence/importLegacyTaskHistory.ts#L409) · TaskHistoryStore.ts [L434](../src/core/task-persistence/TaskHistoryStore.ts#L434)

## Work to combine or remove

| Priority                       | Current cost or ambiguity                                                                                                                                                                                                                                 | Change to evaluate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consolidate                    | API startup evicts the current task. Top-level task creation then clears the native controller and evicts again. Eviction itself clears the controller. Navigation can interleave across those awaits.                                                    | Give one operation ownership of replacement, with the expected task ID. Preserve error reporting for uncertain native shutdown. Test both API and webview starts with an intervening navigation. [API start](../src/extension/api.ts#L246) · [Task creation](../src/core/webview/ClineProvider.ts#L4385) · [Eviction](../src/core/webview/ClineProvider.ts#L858)                                                                                                                                                                                                          |
| Clarify                        | IPC exposes `GetModels`, but both branches send the same empty object. The handler performs no model lookup. An IPC client cannot distinguish this placeholder from an empty catalog.                                                                     | Document the placeholder for current clients. Decide whether this public command needs an implemented catalog or an explicit unsupported response before removing the redundant branches. [Contract](../packages/types/src/ipc.ts#L95) · [Handler](../src/extension/api.ts#L183)                                                                                                                                                                                                                                                                                          |
| Ready                          | A foreground command can load the full provider state three times. Each default call loads custom modes, reads repository prompt shortcuts, and copies the history list. The third call reads only the output preview size.                               | Keep the policy checks on both sides of approval. Read the preview setting directly, or pass it from the fresh post-approval snapshot. Request history only where a caller uses it. Measure state loads and history copies per command. [Command path](../src/core/tools/ExecuteCommandTool.ts#L200) · [Post-approval read](../src/core/tools/ExecuteCommandTool.ts#L233) · [Preview read](../src/core/tools/ExecuteCommandTool.ts#L456) · [Provider](../src/core/webview/ClineProvider.ts#L3533) · [History list](../src/core/task-persistence/TaskHistoryStore.ts#L204) |
| Measure                        | Execa retains the full string while the interceptor spills the same output to disk. Completion compresses that string again. The 100,000-character cap applies only to the separate UI buffer.                                                            | Use one lossless output stream for disk and a bounded preview for display. Measure peak heap and bytes written with large output and after exit. Keep unread background output accessible. [Execa](../src/integrations/terminal/ExecaTerminalProcess.ts#L95) · [UI buffer](../src/core/tools/ExecuteCommandTool.ts#L469) · [Completion](../src/core/tools/ExecuteCommandTool.ts#L563)                                                                                                                                                                                     |
| Measure                        | Each native streaming refresh can rebuild and send the whole native view, including the retained rows, every 100 ms. Sending without task history still includes the native transcript.                                                                   | Measure serialized bytes and state rebuilds on a long answer. Send changed rows on the fast path and a full view on navigation or recovery. [Refresh timer](../src/core/agent-engines/NativeAgentController.ts#L411) · [State publication](../src/core/webview/ClineProvider.ts#L3085) · [Native view](../src/core/webview/ClineProvider.ts#L3376)                                                                                                                                                                                                                        |
| Ready for caller review        | The interceptor requires `taskId` and `command` but reads only `previewSize`, `storageDir`, and `executionId`. The tool already places files in a task-specific directory. Three interceptor methods have only test or example callers in this checkout.  | Simplify the internal options and reassess `getBufferForUI`, `getArtifactPath`, and `hasSpilledToDisk` after the output fix. Preserve the task directory and the external artifact ID contract. [Options](../src/integrations/terminal/OutputInterceptor.ts#L9) · [Constructor](../src/integrations/terminal/OutputInterceptor.ts#L92) · [Caller](../src/core/tools/ExecuteCommandTool.ts#L454)                                                                                                                                                                           |
| Ready for compatibility review | `mcpHubInstanceId` receives a timestamp on startup and is cleared at shutdown. The repository has no reader. The singleton and its pending promise control hub reuse. A failed timestamp write can reject a caller after the hub exists.                  | Confirm whether an external diagnostic reads this key. If none does, remove both writes. Keep the singleton and initialization promise. [Startup](../src/services/mcp/McpServerManager.ts#L35) · [Write](../src/services/mcp/McpServerManager.ts#L51) · [Cleanup](../src/services/mcp/McpServerManager.ts#L99)                                                                                                                                                                                                                                                            |
| Clarify                        | After the real shell fixture exited, Execa reported `busy=false` and `running=true`. Its completion listener clears only `busy`. The generic terminal completion method clears both flags. The examined reader of `running` handles VS Code shell events. | Define which state represents child liveness before sharing either flag with another adapter. Clear the Execa state on exit without emitting a duplicate completion. [Execa completion](../src/integrations/terminal/ExecaTerminalProcess.ts#L23) · [Shared state](../src/integrations/terminal/BaseTerminal.ts#L74) · [Reader](../src/integrations/terminal/TerminalRegistry.ts#L155)                                                                                                                                                                                    |
| Clarify                        | Import progress calls a task “imported” after staging its history header. The final result counts only successful renames. A losing concurrent importer can report one task in progress and finish with zero imports.                                     | Give staged and committed tasks separate names or count only commits in `importedTaskCount`. [Progress](../src/core/task-persistence/importLegacyTaskHistory.ts#L322) · [Promotion](../src/core/task-persistence/importLegacyTaskHistory.ts#L393) · [Result](../src/core/task-persistence/importLegacyTaskHistory.ts#L413)                                                                                                                                                                                                                                                |

<details>
<summary>Repair scope and operational impact for the 14 findings</summary>

S indicates a local change, M spans several components, and L spans multiple writers and persisted data. These are relative engineering estimates.

| Finding         | Review area       | Detection  | Recovery      | Repair scope                                                                                    |
| --------------- | ----------------- | ---------- | ------------- | ----------------------------------------------------------------------------------------------- |
| IOP-IPC-001     | Input-Output-Path | UI-visible | compensatable | M · Includes the public wire contract and a real editor boundary.                               |
| REL-TERM-001    | Reliability       | silent     | compensatable | M · The tool, terminal event, and task cleanup share ownership.                                 |
| DAT-CLAUDE-001  | Data-Integrity    | silent     | compensatable | M · The adapter, transcript writer, and export share the row identity.                          |
| DAT-OUTPUT-001  | Data-Integrity    | silent     | irreversible  | M · The disk lifetime crosses task switches, deletion, and history edits.                       |
| CON-START-001   | Concurrency       | log-only   | compensatable | M · Scheduler admission, UI registration, and the start response must agree.                    |
| CON-TERM-001    | Concurrency       | UI-visible | compensatable | M · The message schema, UI row, and process registry use different identifiers.                 |
| REL-EXECA-001   | Reliability       | silent     | compensatable | M · OS process-tree behavior needs verification on both priority platforms.                     |
| CON-NATIVE-001  | Concurrency       | silent     | compensatable | L · Multiple extension hosts share the file, and existing transcript arrays need compatibility. |
| IOP-OUTPUT-002  | Input-Output-Path | silent     | compensatable | M · Storage and display currently share the same line callback.                                 |
| CON-CLI-001     | Concurrency       | silent     | compensatable | S · One promise joins two callers. The order needs a controlled CLI test.                       |
| DAT-HANDOFF-001 | Data-Integrity    | silent     | compensatable | M · The change needs a clear file scope and bounded work for large workspaces.                  |
| STT-IPC-001     | State-Transition  | silent     | reversible    | S · The client state machine and README share this contract.                                    |
| DAT-USAGE-001   | Data-Integrity    | UI-visible | compensatable | M · The adapters return different units of aggregation. Existing rows have no scope.            |
| REL-IMPORT-001  | Reliability       | silent     | reversible    | M · Cleanup needs to distinguish old staging files from a live peer's work.                     |

</details>

## Workflow and branch coverage

The following paths connect an initiating action to its visible or durable result. The highest-risk boundaries were writes under an old owner, cancellation after work moved to another owner, and success reported before work began.

| Entry and decision                                                                                               | Execution and durable effect                                                                                                                                                                                                                                      | Terminal result or interrupted branch                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [IPC start](../src/extension/api.ts#L93) chooses sidebar or editor                                               | [Provider creation](../src/extension/api.ts#L228) → [task registration](../src/core/webview/ClineProvider.ts#L4418) → [scheduler permit](../src/core/task/TaskScheduler.ts#L35) → [checkout reservation](../src/core/agent-engines/checkoutWriter.ts#L15)         | [Correlated reply](../src/extension/api.ts#L119). Setup failure and checkout contention have different visibility.                                                                                                                                                                                       |
| [Command approval](../src/core/tools/ExecuteCommandTool.ts#L215) selects terminal and timeouts                   | [Start and record handle](../src/core/tools/ExecuteCommandTool.ts#L600) → [Execa output](../src/integrations/terminal/ExecaTerminalProcess.ts#L90) → [disk spill](../src/integrations/terminal/OutputInterceptor.ts#L267)                                         | [Tool result](../src/core/tools/ExecuteCommandTool.ts#L693) → [artifact reader](../src/core/tools/ReadCommandOutputTool.ts#L134). Timeout, Stop, missing newline, and later disposal have separate outcomes.                                                                                             |
| [Native command](../src/core/webview/webviewMessageHandler.ts#L709) validates connection and current task        | [Claim checkout](../src/core/agent-engines/NativeAgentController.ts#L320) → [bind session and begin attempt](../src/core/agent-engines/NativeAgentController.ts#L448) → stream rows → [write projection](../src/core/agent-engines/NativeAgentController.ts#L109) | [Close runtime and settle](../src/core/agent-engines/NativeAgentController.ts#L479) → [reopen](../src/core/agent-engines/NativeAgentController.ts#L551) or [export](../src/core/agent-engines/NativeAgentController.ts#L728). The native thread, saved Dory rows, and history item have distinct owners. |
| [Handoff preparation](../src/core/agent-engines/NativeAgentController.ts#L589) checks source task and profile    | Stop source → [capture Git state](../src/core/agent-engines/NativeAgentController.ts#L629) → present draft → compare reviewed state                                                                                                                               | [Start linked task](../src/core/agent-engines/NativeAgentController.ts#L676) or return a stale-review error.                                                                                                                                                                                             |
| [Legacy import](../src/core/webview/handleLegacyHistoryImport.ts#L30) selects source and destination             | [Stage and validate](../src/core/task-persistence/importLegacyTaskHistory.ts#L346) → copy available files → [rename](../src/core/task-persistence/importLegacyTaskHistory.ts#L394)                                                                                | [Reconcile and publish](../src/core/webview/handleLegacyHistoryImport.ts#L55). Existing destinations survive retries. A hard interruption can strand the stage.                                                                                                                                          |
| [CLI completion](../apps/cli/src/commands/cli/run.ts#L562) or [signal](../apps/cli/src/commands/cli/run.ts#L502) | Detach emitter → [deactivate extension](../apps/cli/src/agent/extension-host.ts#L580) → [remove ephemeral storage](../apps/cli/src/agent/extension-host.ts#L601)                                                                                                  | Flush and exit, or park in explicit signal-only mode. Overlapping exit paths can skip the pending cleanup.                                                                                                                                                                                               |
| [IPC client connect](../packages/ipc/src/ipc-client.ts#L39)                                                      | [Server sends fresh ID](../packages/ipc/src/ipc-server.ts#L64) → [client receives Ack](../packages/ipc/src/ipc-client.ts#L78)                                                                                                                                     | Send command and receive reply. A reconnect opens an interval where the client still has its former ID.                                                                                                                                                                                                  |

### Selected paths and outcomes

| Selected path                                               | State    | Observation                                                                                                                                                                                                        |
| ----------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A · import a valid legacy task                              | Executed | The importer copied task files into the active destination store.                                                                                                                                                  |
| B · import with one missing source root                     | Executed | Available tasks still reached the destination.                                                                                                                                                                     |
| C · import a mismatched history ID                          | Executed | A mismatch between the directory name and the history record prevented publication.                                                                                                                                |
| D1 · interrupt the same import after staging the first file | Traced   | The destination has no partial published task. A hard exit can leave its reserved staging name. A retry creates a fresh stage.                                                                                     |
| D2 · repeat the same import                                 | Executed | An existing destination survived re-import. The separate host-crash path was traced.                                                                                                                               |
| D3 · overlap two imports for the same task                  | Executed | Both imports ran against a temporary directory. One complete task won the rename and no stage remained. The case used normal process exit.                                                                         |
| Normal, rejected, and background commands                   | Executed | Zero exit returned successfully. A missing working directory prevented launch. The explicit model timeout returned “still running”. The independent user deadline after that result was traced.                    |
| Interrupt a native turn                                     | Executed | A fake Codex subprocess acknowledged interruption without sending a final notice. Stop settled. Stale approval and invalid selection failed in the controller fixture. A pending approval was denied exactly once. |
| Additional lifecycle checks                                 | Executed | Local IPC shutdown closed established sockets and honored close during startup. A CLI mock removed ephemeral storage on ordinary disposal.                                                                         |

The command timeout test distinguishes two tool-call IDs when the timer fires. It exercises a different entry point from the webview row button. The single-turn Claude fixture emits a final assistant event. The collision requires streaming events on two turns. The test for editor routing explicitly expects Revert File and Close All Editors.

### Sample selection and replay

Five supplemental cases were drawn without replacement from 12 existing fixtures. Python `random.Random(10827485513488699199).choices` selected indices 0, 6, 1, 4, and 8. The weights in candidate order were `5,5,3,3,3,8,5,5,3,8,8,5`. Each selected weight became zero before the next draw. There are 792 distinct five-case sets. The case inputs come from the checked-in fixtures. The seed selects the cases. Each fixture supplies its own inputs.

Candidate order was nonzero exit, signal exit, non-directory ancestor, missing directory, fallback before submission, fallback after submission, early shell-end event, task-scoped release, failed unlink, duplicate source roots with the same task ID, two Zoo storage roots, and a missing history header.

| Draw | Executed fixture                                                                                                  | SHA-256 of the fixture case source, including its input            |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1    | [Nonzero command exit](../src/core/tools/__tests__/executeCommand.spec.ts#L491)                                   | `9d130b1ffcf870da7b8093e86e0b939918c4143f0ad954e31cc9d2183484ceef` |
| 2    | [Shell end arrives before the running flag](../src/integrations/terminal/__tests__/TerminalRegistry.spec.ts#L250) | `8575d3ae4cef7728fb150de54dbb5df3a0eed2b5d57a0c60715a79ce39121dea` |
| 3    | [Command ends on a signal](../src/core/tools/__tests__/executeCommand.spec.ts#L518)                               | `c116b7df2c3623aa47a3e5f896597f14b7261e9377b2271917c564ad61a927df` |
| 4    | [Fallback before command submission](../src/core/tools/__tests__/executeCommandTool.spec.ts#L999)                 | `37a79f814d227f04251a280ca2eb8af0a0a20c28c2a09ae194f06058b4f3e4de` |
| 5    | [Unlink error during artifact cleanup](../src/integrations/terminal/__tests__/OutputInterceptor.test.ts#L401)     | `cf20fba9443307460407580bd606d951a99f5ab06d83f9909f34ddd44a00f19d` |

Replay the five cases from the repository root at the reviewed revision.

```sh
pnpm --dir src exec vitest run \
  core/tools/__tests__/executeCommand.spec.ts \
  core/tools/__tests__/executeCommandTool.spec.ts \
  integrations/terminal/__tests__/TerminalRegistry.spec.ts \
  integrations/terminal/__tests__/OutputInterceptor.test.ts \
  -t 'non-zero exit code|when end event fires before running is set|command terminated by signal|allows Execa retry when shell integration fails before command submission|should handle unlink errors gracefully'
```

## Verification and remaining coverage

**29 focused tests passed** across 11 files on macOS with Node 24.22.3 and pnpm 10.8.1. The project pins Node 22.23.4. The extension contributed 24 tests, IPC contributed three, and the CLI contributed two. Vitest name filters excluded unrelated cases. No live model turns ran.

Three additional local observations used disposable inputs.

- The shell probe used the repository's Execa adapter and output interceptor with the small preview size. It ran `printf "%06000d\n%s" 0 AUDIT_TAIL` under `/bin/sh`. Its completion callback and artifact were compared after exit. The probe used the installed Execa ES module and supplied an empty VS Code module outside the extension host.
- The IPC probe used a temporary Unix socket, the package's server and client, one acknowledged GetModes command, and a server restart. It observed readiness from both Connect callbacks and compared acknowledgments.
- The Git probe changed the bytes of the same untracked file in a temporary repository. It compared revision, porcelain status, and tracked diff before and after the change.

**Static checks.** ESLint passed for all three source files with comment edits. Suppression counts matched the baseline for every file. The 14 finding records passed the catalog schema check.

**Documentation.** The IPC guide now states the scope of window actions and the connection acknowledgment requirement. The native-engine guide states what handoff review compares, how the transcript is bounded, and which usage data survives reopening. Source comments describe foreground timer ownership, asynchronous output finalization, and the history store's disposal behavior. The earlier workflow report links to this revision. Runtime fixes remain open.

**Earlier findings rechecked.** The host now reads and posts the terminal preview setting. The MCP singleton now drops a disposed hub. The IPC server has a close path that passed local socket tests. [Preview setting](../src/core/webview/ClineProvider.ts#L3404) · [MCP reuse](../src/services/mcp/McpServerManager.ts#L25) · [IPC close](../packages/ipc/src/ipc-server.ts#L149)

**Deferred checks.** Highest priority is a disposable two-window VS Code test for checkout contention, a two-turn streamed Claude fixture, and a benign process-tree cancellation test on macOS and Ubuntu. Next, interrupt a staged import and signal the CLI while disposal is pending. Native provider accounts, all other provider adapters, Windows signals, broad end-to-end tests, and full-suite performance profiling were outside this pass. Timing-dependent findings retain their “Likely” rating until their exact schedule runs.
