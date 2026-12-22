# Dory Code optimization review for 13 December 2026

## Scope and evidence

This P3 review covers the Dory Code work in sections 4 and 5 of the supplied draft. It implements the Dory parts of phases 1 through 4 that can be checked locally. The initial checkout was clean on `main` at `84dabafd3`. The research report suggests tests to run. Its benchmark results do not predict savings for Dory. The checkout had no performance baseline or invariant registry for this work.

[ADR 0006](../architecture/adr/0006-native-agent-sessions.md) assigns tool execution to each native runtime. Dory owns the review of a linked task. In the proposed toolset, Gosling owns its own agent loop. Cuttlefish owns independent validation and model comparisons. Dory can report what a runtime observed. A command exit does not certify a patch. No change requires a companion service, a shared database, a model call, or access to another repository.

## Plan and acceptance checks

The following independent changes share one goal. Give the next request useful facts with a clear source and a size limit. The implementation order follows the risk of stale or misleading evidence. Each step can be removed separately. Keep old transcripts readable and default tool output available.

1. **Handoffs** (medium). The controller uses a placeholder for checks. Its Git comparison misses changes within untracked files. Use typed events from the Codex and Claude adapters. Keep a short list of historical results in the editable review. Detect changes to Git-visible content between review and start. Test replay, unknown results, denied commands, credentials, and same-name edits in a temporary checkout.
2. **Search** (medium). The effective tool policy hides `codebase_search` without an initialized index. Keep that gate. Add a compact choice to existing search calls. Combine local matches, structural ranges, and available index evidence. Check current files before returning locations. Test scope, ignored files, stale results, ranking, and output limits. Keep full results available for callers that omit the choice.
3. **Context** (medium). Folded definitions currently use the same tag as active workflow instructions. Separate source data from directives. Keep recent Dory command results and local artifact references when condensing. Test malformed source markers, strict size limits, missing exits, and history isolation.
4. **Instructions** (medium). Recursive discovery combines rules from unrelated directories. Offer an opt-in task scope. Use the current task's files to select ancestor rules. Keep root and all-directory behavior. Test unrelated directories, changed guidance, and disabled rules.

## Design checks

- Runtime adapters can report incomplete events. Treat a missing exit as unknown. Do not infer success from prose. Reject stale checkout reviews. Test against real Git and fake native processes.
- Search providers can return old snippets. Local lookup has an I/O cost. Bound candidates and use current file data. Preserve approvals and tool exclusions. Do not add an always-visible tool.
- A file name, a source line, or command text can resemble an instruction. Keep these data separate from workflow directives. Keep explicit user policies in force.
- Leave the editor overlay, dashboards, automatic policy judgments, cross-product transport, and component reuse for separate evaluation. Their value depends on workload measurements or an agreed interface. Measure location accuracy, input size, and incorrect results separately before changing defaults.

## Decisions and controls

The report identifies three risks for a coding agent. Large search responses take space from the next decision. Instructions outside the current directory can conflict with local rules. A summary can lose a failure or turn a model claim into a fact. These risks led to the following changes.

### Search

Use `mode: "locations"` in `search_files` for a regular expression and optional glob. It works without an index. Use the same mode in `codebase_search` for an English query when the index is ready. It adds local matches only when the current request permits `search_files`. Dory can use a single working source if the other search fails. The output identifies the unavailable source. The tool descriptions no longer require a semantic search before every exploration. The strict schemas ask for the mode. Older calls that omit it still get full output. Choose `full` to read snippets.

The new mode returns up to 10 ranges within 3,200 characters. Dory checks candidate lines against the saved file. It skips unsaved files, ignored paths, aliases, and stale chunks. The local pass considers up to 120 matches. The index contributes up to 12 results. The parser checks up to 24 files of at most 512 KiB each. A name match in a declaration raises its rank. Agreement between sources counts most. An editor error in a range adds a small weight. The output omits diagnostic messages. A result is a starting point for a read. A missing result cannot establish that a symbol is absent.

### Instructions

Set `pet-zoo-code.scopeAgentRulesToTask` to `true` in VS Code User Settings. The default is `false`. Keep `pet-zoo-code.useAgentRules` on. These VS Code preferences use the same reader for prompt preview and live requests. VS Code owns persistence and validation.

In a trusted workspace, Dory reads the root rules and ancestor rules for the last 12 active files that Dory read or edited or that the user mentioned. This overrides recursive discovery only for agent rules. The existing `.roo` behavior stays in effect. Before a file enters task history, its child rules can be absent. Read the intended file before editing. Without eligible files, Dory uses the root rules.

Dory checks exact references such as `npm run check` in a local `package.json` and `./index.ts` in the rule directory. The checks cover up to eight references of each type in backticks. They run again with the next prompt. A missing entry can be a requirement to create something. Dory keeps the original instructions. It does not try to resolve policy conflicts.

### Handoffs and summaries

The [native engine guide](native-agent-engines.md#continue-and-review-files) describes the review procedure. A versioned record stores a command family and the observed outcome. Codex can supply a numeric exit. A Claude tool error identifies a tool failure. A missing exit stays unknown. Dory uses terminal callbacks. Only the most recent eight records enter the review. Shell arguments, output, and task-local artifact references stay out of that list. The user can edit the handoff before sending.

Dory checks the Git working tree before stopping the source. It collects the snapshot after the source stops. It checks again on confirmation and after a native target acquires the checkout. Untracked file names, modes, and bytes enter the digest. Symbolic links contribute their link text. A snapshot requires readable Git data. Git commands have a five-second limit and a 1 MiB output limit per command. The untracked file limits are 2,048 files and 64 MiB. Ignored files and unsaved editor buffers are outside the snapshot. This check cannot prevent concurrent edits.

A Dory summary keeps the recent results and available `read_command_output` identifiers for that task. The token estimate includes them. Folded signatures and paths use escaped `<source-evidence>` blocks. Active workflows retain `<system-reminder>`. The new block identifies data for the model. It cannot guarantee that a model will ignore an instruction in source text.

## Local search check

Six exact TypeScript symbol searches used VS Code's bundled ripgrep, the real TypeScript grammar, and saved files in this checkout. Each query used the symbol as its regular expression with the `*.ts` glob, including tests. The starting directory was `src`. No diagnostics or semantic index were supplied. Rank means the result with the correct file and declaration start line. The first version of compact search placed one of six declarations first. It mislabeled test descriptions as declarations and dropped one target before parsing. Dory now gives likely declarations a place in the candidate set and compares the match with the parsed name.

| Symbol                              | Directory under `src`  | First compact rank | Final compact rank | Full characters | Compact characters |
| ----------------------------------- | ---------------------- | -----------------: | -----------------: | --------------: | -----------------: |
| `executeCommandInTerminal`          | `core/tools`           |                  1 |                  1 |           5,198 |                671 |
| `resolveEffectiveToolPolicy`        | `core/prompts/tools`   |                  8 |                  1 |           7,283 |                848 |
| `summarizeConversation`             | `core/condense`        |                  4 |                  1 |           4,854 |                646 |
| `generateFoldedFileContext`         | `core/condense`        |                  2 |                  1 |           3,411 |                723 |
| `getBinPath`                        | `services/ripgrep`     |                  4 |                  1 |           4,757 |                692 |
| `parseSourceCodeDefinitionsForFile` | `services/tree-sitter` |     Outside top 10 |                  1 |           3,463 |                817 |
| **Total**                           |                        |                    |                    |      **28,966** |          **4,397** |

The final compact responses contained 84.8% fewer characters. The same six queries informed the ranking change. This is a development sample. It excludes later reads and does not measure tokens, speed, cost, or completed repairs. The regression suite includes a separate case with 26 earlier test files that mention one symbol.

## Verification record

- The baseline passed 82 focused tests before implementation. The final runs passed 623 tests in 28 files on macOS. The counts below exclude the baseline and intermediate reruns.
- The native suite passed 22 tests across five files with `pnpm --dir src exec vitest run core/agent-engines/__tests__ --no-file-parallelism`. The first sandbox run could not confirm shutdown of a fake Claude process. The serial run used normal process permissions. Real Git fixtures check binary changes, an unusual file name, a symbolic link, stale reviews, recovery during native startup, and user edits to a handoff.
- The remaining 601 tests covered 23 files for search, parser and tool policy, command execution, condensation, task context, instructions, and prompt preview. The two bundled ripgrep cases ran with `VSCODE_APP_ROOT` set to the installed VS Code application. Index results used test doubles.
- `pnpm --dir src run check-types`, changed-file ESLint with suppression pruning, and the extension-host esbuild and Node syntax checks passed. The count for `no-explicit-any` fell by 11. No suppression count increased. Checks used Node 24.22.3 and pnpm 10.8.1. This checkout specifies Node 22.23.4.
- The checks exclude live paid models, a live vector store, a packaged extension in an editor, Ubuntu, and the full test suite. They do not establish a provider-specific quality gain.

## Follow-up after the Zoo Code review

The first implementation at `b1d1f38df` introduced an extension import in the browser bundle. The production build succeeded, but the sidebar failed before it could send its first message. The follow-up moves instruction loading into the extension and checks the import boundary. The OpenAI Compatible header editor now updates the settings cache on each edit. Save still controls persistence.

- Large tool arguments produce fewer partial previews. Dory parses the complete argument at the end. Snapshot matching handles timestamp collisions and preserves published delegation results. Large message batches no longer become function argument lists.
- A terminal close without an exit code records an unknown outcome. The CLI receives the final output before the disk write finishes. The task directory keeps up to 64 completed command output files and 64 MiB in total. A single larger output has a preview only. The files can contain sensitive command output. Dory prunes them on output finalization and task disposal. Reads reject files older than seven days. An inactive task can retain expired files on disk until the next cleanup. Rewind removes orphaned files. Task deletion removes the directory.
- The chat keeps full MCP text. The model gets a marked excerpt when text exceeds the remaining context allowance or 100,000 characters. Use the full chat response or request a narrower range to inspect the middle. Summary requests keep the instructions and check the estimated input size before dispatch. Cancellation stops a pending summary from replacing history.
- Both index scans flush the hash cache before watcher startup. CLI search can resolve ripgrep from its installation when the direct path probes fail.

The follow-up passed 1,027 focused tests across 35 files on macOS. The two compact search cases also passed with the CLI root. A fresh VSIX was extracted and run in a separate VS Code profile. The sidebar reported ready and responded to a message after the settings command. This supersedes the packaged startup exclusion in the earlier record. Live model and vector services, other platforms and the full suite remain outside this check.

## Deferred work

- The editor overlay and context inspector need a separate user interface review. First measure declaration accuracy and follow-up reads on new tasks and languages. Keep full search available for negative results.
- A command exit alone cannot prove the state of the patch at execution. Dory does not infer a failure signature from arbitrary output, copy whole command transcripts, or attach the handoff digest to earlier tests. A future verification record should bind the result to the files that a validator actually checked.
- The shared format in the draft is a proposal. The local schema does not create a cross-product contract. Defer transport, automatic routing, and reusable component selection until the owning tools agree on evidence, access, and evaluation.
