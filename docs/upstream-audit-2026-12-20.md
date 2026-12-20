# Zoo Code upstream audit for Dory Code

20 December 2026

## Follow-up after integration

The follow-up in [commit 845bd131a](https://github.com/e3742526/Pet-Zoo-Code/commit/845bd131a80d222ba8f335e15a1601c6dec925c6) repaired the CLI storage, startup, MiMo profile, and Requesty refresh cases found after the first integration. The CLI keeps unreadable or invalid storage files for recovery and reports a failed settings write before it starts a task. MiMo profile changes clear an omitted key and preserve the previous endpoint if the key change fails. Requesty keeps the last available model list and reports a failed manual refresh.

The follow-up passed 1,434 selected source tests and 46 distribution tests. VS Code 1.151.1 activated the rebuilt extension and completed the sidebar launch in a temporary profile. The rebuilt VSIX was then installed in the regular VS Code profile and its 1,728 files were checked against the package. Reload an open VS Code window to activate the update.

The follow-up package is `bin/dory-code-3.98.2-845bd131a.vsix`. Its SHA-256 is `38d134abaf7555899a4e25d7e0bc21441444a63eea309b3e40e861d1b918cbc6`. It is a local package. The earlier package listed below records the first integration build.

The file-store tests cover sequential edits by separate instances. Simultaneous writes remain unverified. Profile changes span separate stores and can remain partial after a later write fails. Ubuntu, Windows, real provider accounts, and the full workspace test suite were not tested in this follow-up.

## Decision

Keep Dory Code independent. Keep the GitHub fork link for comparisons and attribution. Select fixes by behavior. A full merge would remove the CLI and bring back services that Dory removed.

This update uses work from **28 merged changes and 7 open pull requests**. It keeps the Dory extension ID, version, profile format, local CLI, and native agent engines. The update does not change Git history, remotes, release jobs, or GitHub ownership.

The [inventory](upstream-inventory-2026-12-20.csv) records the source revisions, patch checks, decisions, and reasons. Filter `source` by `main` or `open` and `decision` by `backport` to see the 35 sources. One source can supply part of a fix or its tests. These counts do not represent merged commits in this repository.

| Scope                                              | Backport | Covered locally | Review next | Defer | Exclude | Total |
| -------------------------------------------------- | -------: | --------------: | ----------: | ----: | ------: | ----: |
| Changes on upstream main since the common ancestor |       28 |               8 |          14 |    17 |      16 |    83 |
| Open upstream pull requests                        |        7 |              21 |          69 |   234 |       8 |   339 |

## What the comparison showed

| Revision                                                                                              | Role                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [d672d7961](https://github.com/Zoo-Code-Org/Zoo-Code/commit/d672d7961a3c553f28f0436364a50481009850e1) | Common ancestor from 24 November, after the sliding-window fix                                                         |
| [8bb89f0f4](https://github.com/e3742526/Pet-Zoo-Code/commit/8bb89f0f4572067456147cdaa89523011d945677) | Dory baseline, including the latest command history and context changes                                                |
| [c34de5984](https://github.com/Zoo-Code-Org/Zoo-Code/commit/c34de598478d499451d278c0357c25bce5395cff) | Zoo Code main at the final check                                                                                       |
| [v3.104.0](https://github.com/Zoo-Code-Org/Zoo-Code/releases/tag/v3.104.0)                            | Published release at `3a3d47597`. The [release PR](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3153) was still open. |

Dory has 131 commits after the common ancestor. Zoo Code has 83. The two tips differ on 2,426 paths. Dory changed 1,088 paths. Zoo Code changed 1,734. Both changed 383 of the same paths.

A trial merge with `git merge-tree` found **243 conflicting paths**, including 28 under `apps/cli`. The trial left the checkout and index intact. The release branch has four extra commits for version data, announcements, visuals, and the changelog. Main has one extra commit for Zoo Pass. Neither tip is a suitable replacement for Dory.

The main product differences are deliberate.

- Zoo Code [removed the CLI](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3059). Dory uses it for local workflows and subscription providers.
- Zoo Code [added Zoo Pass](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3130). Dory retains old Gateway profiles for recovery. It has no hosted sign-in, billing, or PostHog client. This also excludes the remote-control series in PRs 3148, 3149, 3152, and 2014.
- Zoo Code [retired Gemini CLI](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2673). Keep the Dory provider. Review the usage and cost changes in that PR separately.
- Dory has a separate extension ID, native Claude Code and Codex engines, provider allowances, backup profiles, and its own task recovery code. A clean break would lose the convenient upstream comparison while the shared code still supplies useful fixes.

## What changed in this update

### Startup, files, and command handling

| Upstream PRs                                                                                                           | Dory behavior                                                                                                                                         | Evidence or limit                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [2711](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2711)                                                             | Load settings and install the message listener before assigning the webview HTML.                                                                     | A launch message sent immediately now reaches the host. A replaced view gets no document.                                                                                                                                          |
| [3040](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3040), 3128, 3038                                                 | Bound command discovery and the work on long Markdown and indentation lines.                                                                          | Each command source can scan 4,096 entries. A command beyond that limit can be absent.                                                                                                                                             |
| 3037, 3045                                                                                                             | Replace variables once in string values. Escape Festival text on Linux.                                                                               | Preserve object keys and literal replacement symbols. The speech tests use doubles.                                                                                                                                                |
| [2988](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2988), [3046](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3046) | Reject linked worktree destinations. Check the resolved deletion parent and access rules. Verify the parent and file identity after approval.         | Delete a final link without reading its target. Check all deletion entries before the first change. These checks cannot make a multi-file patch atomic or eliminate every concurrent filesystem race.                              |
| 2730                                                                                                                   | Retain interleaved command and MCP output.                                                                                                            | Exercise repeated timestamps and the local history consumer.                                                                                                                                                                       |
| 2989, 2995, 3036, 3047                                                                                                 | Read the import path and development proxy from user settings only. Ignore workspace and folder values.                                               | The fork keeps both features. Without scope information they remain inactive. Move intentional workspace settings to user settings.                                                                                                |
| [3004](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3004), [2872](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2872) | Reject CLI options after the prompt. Require `--enable-custom-tools` and manual approval for CLI custom tools. Use the approved shell list at launch. | An unlisted inline shell falls back to the platform default. The [CLI guide](../apps/cli/README.md#usage) explains the new flag. Use custom tools only in trusted projects. Loading their code can run it before an action prompt. |
| [2991](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2991), 2901                                                       | Publish CLI secrets through a private temporary file. Report failed writes. Register the MiMo key and move a legacy value to secret storage.          | A current secret takes precedence. A failed migration retains the legacy copy. The CLI still stores plain JSON. Unix permissions restrict access to the owner.                                                                     |

### Providers and settings

- **OpenAI Compatible** (`openai`) now passes request deadlines and cancellation through the SDK. Tests cover chat, Responses, and single completions. Databricks routes omit `parallel_tool_calls`. The [upstream implementation](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2697) keeps `tool_choice` despite the PR title. The [non-streaming fix](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2983) shows text before tool calls on both the standard and o-series paths. Empty text produces no extra chunk. PRs 2748 and 2791 also cover deadlines and the editable context window. Clearing this field does not overwrite the settings cache.
- **Requesty** now rejects invalid destinations and credentials embedded in URLs. Only the official HTTPS router can map to another service host. Balance requests require the saved key and URL. Draft edits still use the settings buffer. An invalid configuration replaces the old handler and requires user action before retry. This adapts [PR 3041](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3041) and retains the fork's deep-link confirmation. The change in `Task.ts` classifies this provider error. It does not add a lifecycle transition.
- **Ollama** gets validated image bytes. An invalid image cannot reach the SDK as a file path. See [PR 3001](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3001).
- **Model catalogs** now include Gemini Helium for Gemini and Vertex, Claude Fable and Mythos 5.2, Grok 4.6 and 4.7, GPT-6.3 Astra for native OpenAI and Codex, MiniMax M4, GLM-5.4, DeepSeek V4.1 Flash 1214, and Qwen4 Max on OpenCode Go. PRs 3131, 2937, 3133, 3063, 2935, 2936, 2775, 3062, and 2759 cover the catalog, capability, cost, and VS Code LM budget changes. The fork keeps its age filter for known dates. A catalog entry does not guarantee account access or a live price.
- **Moonshot** now defaults to `kimi-k3.1-pro` when no model is set. The previous default was `kimi-k2-0905-preview`. Existing K2 IDs remain in the catalog as deprecated entries. Unknown IDs keep their name and get conservative text-only limits without a price estimate. Review the model choice before paid use. See [PR 3133](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3133) and the [Kimi catalog](https://platform.kimi.ai/docs/models).

### Dependencies

The fork keeps its workspace overrides. The lockfile was regenerated with pnpm 10.8.1. A fresh install and an offline frozen install both succeeded with install scripts disabled.

| Open PR                                                    | Resolved change            | Why it applies                                                                                                                                                                 |
| ---------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [3061](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3061) | Vite 8.3.5 to 8.3.7        | Keep local development reload with the [development server fix](https://github.com/advisories/GHSA-p4f5-76q4-ffq7).                                                            |
| [2869](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2869) | glob 11.1.0 to 14.0.6      | Update the workspace override and VS Code test harness. Check test file selection and exclusions. See the [glob advisory](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g).  |
| [2666](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2666) | i18next 25.10.10 to 26.7.2 | Update the extension and webview together. Check locale bundles, plurals, and loading failures. See the [i18next advisory](https://github.com/advisories/GHSA-6jcc-5g8w-32mx). |

## What to keep from Dory

The fork already covers eight merged changes. Reapplying them would risk replacing local behavior.

- **OpenRouter** uses catalog capabilities and a stable hashed session ID (`dd6c33004` and `f82dc3fa9`). The fork also cancels requests and reuses endpoint discovery. Keep the local implementation of PR 2909. PRs 2664 and 1545 cover similar behavior.
- **Provider and webview fixes** include the Bedrock reasoning repair (`dcddd40f4`), default OpenAI Compatible output limits (`2b47551ec`), and the import boundary and profile-local headers (`6ea7cf58c`). These cover PRs 2796, 2684, 2790, and the primary issue in draft 2772.
- **Host utilities** already pass Git search arguments to the configured executable, substitute declared marketplace values after parsing, and release parse trees. See [Git](../src/utils/git.ts), [the installer](../src/services/marketplace/SimpleInstaller.ts), [the index parser](../src/services/code-index/processors/parser.ts), and [Tree-sitter](../src/services/tree-sitter/index.ts). Keep shared parsers alive. These cover the main risks in PRs 3039, 2487, and 2732.
- **Tool arguments** already have the streamed parsing fix in PR 2726. Its full reverse patch applies to Dory.

## Recommended follow-up

The priority comes from potential loss of credentials, data, or task state. A clean patch check alone does not establish safety.

| Priority | Candidate                                                                                                                                                                              | Decision and acceptance check                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First    | [Active profile migration](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3090), PRs 3091–3096 and 3112                                                                                 | The first PR carries an upgrade warning. Evaluate the series as a unit. Load older profiles, preserve unknown credentials, simulate a failed secret read, and race two windows against reset. Verify that the key and destination always come from the same profile. Include [Vertex credentials](https://github.com/Zoo-Code-Org/Zoo-Code/issues/3139), PRs 3003, 3050, 3051, 2990, and Poe discovery in 3016. The MiMo change here only covers the legacy key. |
| First    | [Workspace command lists](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2056), [cross-mode delegation](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2919), PRs 2692, 3011, 2997, 3049 | Retain the shell checks in `f0bd374f4`. Test approval with multiple roots, changes of working directory, import, queued feedback, and manual mode. Verify a denied handoff keeps the parent active.                                                                                                                                                                                                                                                              |
| First    | [File approvals](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3052), PRs 3002, 3008, 3019–3021, 3027 and 3030–3031                                                                    | Reuse the deletion tests for reads, preview files, moves, and writes. Test links and replaced targets during an approval. Verify a rejected action leaves no file behind.                                                                                                                                                                                                                                                                                        |
| First    | [Durable history](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2954), PRs 2979, 2980, 2916 and 2927                                                                                   | The [local follow-up](patch-logs/2026-12-13-editor-session-follow-up.md) records split rewind writes and stale context saves. Inject failure between writes. Reopen in a second window and after restart. Preserve command history and native turns. Compare PRs 2722 and 2728 with `snapshotMessages` and `43fafa731` before changing persistence.                                                                                                              |
| Next     | [Index integrity](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3126)                                                                                                                  | Saving scan hashes in `43fafa731` does not prove chunk retention. Compare a full rescan with watcher updates on a large changed file. Plan recovery for existing Qdrant point IDs before migration.                                                                                                                                                                                                                                                              |
| Next     | [Abort listener cleanup](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2755), PRs 2701, 3115, 2856, 2660 and 2643                                                                      | Count listeners after success, failure, and cancellation. Verify one result per tool after retry. Test skipped handoffs, refreshed instructions, and Gemini signatures across a saved conversation. Do not replace the fork's request cancellation or task reducers as a side effect.                                                                                                                                                                            |
| Next     | [MCP OAuth](https://github.com/Zoo-Code-Org/Zoo-Code/pull/2762), PRs 3044, 2323, 2763, 2777 and 2779                                                                                   | Test ownership, callback expiry and reconnect first. Evaluate dynamic loading separately as a feature. Check the long-name aliases from `1b1cc086c`, saved history and permissions.                                                                                                                                                                                                                                                                              |
| Next     | [OpenAI Compatible without a key](https://github.com/Zoo-Code-Org/Zoo-Code/pull/3058), PRs 2841, 2879, 2836 and 2981                                                                   | Test header-only authentication, local endpoints, CLI profile precedence, bounded summaries, and truncated Google streams. Avoid interpreting partial tool data as a successful request. Preserve provider-specific model availability.                                                                                                                                                                                                                          |

Keep native deployment settings, Bedrock routing, Poe cancellation, Windows ZIP extraction, and visual baselines in separate changes. The inventory also lists tests and tooling that need their own cases. Together AI has no dedicated provider identifier here. The compatibility checks exercise the shared OpenAI Compatible path. No vendor-specific Together AI behavior was verified.

## Verification

All **6,430 tests in 118 selected files** passed on macOS with Node 22.23.4 and pnpm 10.8.1. The counts use the final runs only.

| Package or check | Files | Passed |
| ---------------- | ----: | -----: |
| Extension source |    82 |  5,339 |
| Webview          |    14 |    545 |
| Shared types     |    10 |    249 |
| CLI              |     5 |    149 |
| Core             |     4 |     63 |
| VS Code shim     |     2 |     39 |
| Distribution     |     1 |     46 |

New tests reproduced the lost webview launch, interleaved MCP output loss, unsafe linked destinations, missing SDK deadlines, and incorrect non-streaming output order. Other tests reproduced premature Requesty balance queries, ignored CLI flags, and secret storage errors that reported success. The corresponding cases pass with the changes.

Controls cover OpenRouter routing, Anthropic, Gemini and Vertex, Antigravity, Muse, xAI, Mistral and Vibe, native engines, retired Gateway profiles, model age, settings, and the chat view. Tests used fixtures, mocks, and a loopback server. The extension tests ran from an isolated source copy to keep test logs and temporary data out of the checkout.

- Type checks passed for the six source packages and `apps/vscode-e2e`. Changed TypeScript files passed ESLint. The extension suppression count fell from 2,640 to 2,630. No rule count increased.
- `pnpm lifecycle:model-check` and `pnpm webview-recovery:model-check` passed. The recovery check rejected all 15 regression examples. These are bounded checks.
- The CLI built successfully. The built command rejected a misplaced approval option with exit code 1. The glob check included the selected test and excluded the restart suite as intended.
- The VSIX passed the archive check. All 556 webview scripts and four host scripts matched the current build byte for byte. The distribution tests checked the fork identity and the absence of retired service URLs.
- VS Code 1.151.1 installed `e3742526.pet-zoo-code@3.98.2` with temporary user data and extension directories. The extension activated in a disposable trusted test workspace. It ignored workspace import and debug proxy values. The sidebar completed its launch handshake. No task started.

The check did not use live provider credentials, paid inference, or real user profiles. It did not run on Ubuntu or Windows. It did not include a full workspace test run, a full visual comparison, or a restart with existing task data. The install reported peer warnings for TypeScript ESLint and the LM Studio Zod dependency. Vite warned about large chunks, future configuration loading, and Tailwind source map accuracy. The build completed. Source maps can give imprecise locations when debugging styles. Run the targeted startup, shell, file, and storage tests on Ubuntu before a wider release.

The local package is `bin/dory-code-3.98.2-upstream-20261220.vsix`. Its SHA-256 is `1f2880f18076486e689100919c03219a462d595cec82011e23b52d3a33b13080`. The previous VSIX files remain in `bin`. The package version stays at 3.98.2. Identify this build by its file name and checksum.

## Audit method and maintenance

The [inventory](upstream-inventory-2026-12-20.csv) has 671 records. The scopes overlap. Do not add the branch and PR counts to estimate unique changes.

1. Compare the two main revisions from their merge base. Review each main commit against its first parent. `git cherry` found no exact patch ID match for the 83 commits. Reuse can still occur in a different commit or through a different implementation.
2. Compare each of the 339 open PR heads with the merge base of its actual target branch. This includes 68 drafts. Of the 339 requests, 327 target main and 12 target other branches. Recheck moved heads before finishing. The last refresh updated four remote-control PRs.
3. Compare all 172 branch tips with upstream main. Of these, 100 match open PR tips, 10 have no unique commits, and 62 have separate history. A matching tip links to the PR decision. Some separate branches contain old or superseded work.
4. Check the complete binary diff in a temporary Git index at the Dory baseline. `clean` means the patch applies. `present` means the reverse applies. `diverged` means neither applies. `empty` means no net file change. The merged changes yielded 18 clean, one present, and 64 diverged patches. Open PRs yielded 94 clean and 245 diverged patches.
5. Inspect relevant implementations and tests. Give local behavior, privacy, priority providers, macOS and Ubuntu precedence over patch size. The open PR and branch review used titles, paths, overlaps and patch checks for screening. Selected candidates received code review. The inventory does not claim line-by-line review of every open diff.
6. Use the 77 unmerged PRs closed since 24 November as references only. Screen open issue titles for regressions and linked work. No closed PR was imported as a release change.

The following commands repeat the main comparison when both revisions are available locally. A conflict gives the final command exit code 1.

```sh
fork=8bb89f0f4572067456147cdaa89523011d945677
parent=c34de598478d499451d278c0357c25bce5395cff
base=$(git merge-base "$fork" "$parent")
git rev-list --left-right --count "$fork...$parent"
git diff --shortstat "$base" "$fork"
git diff --shortstat "$base" "$parent"
git cherry "$fork" "$parent" "$base"
git merge-tree --write-tree --name-only --no-messages "$fork" "$parent"
```

For the next review, start the upstream range at `c34de5984`. A selective port does not advance the Git merge base. Match old candidates by PR number and head SHA. Recheck a changed head and any new prerequisites. Keep an upstream reference in each follow-up. Keep setting edits in `SettingsView.cachedState` until Save.

For rollback, preserve a copy of the current profile and task data. Use the previous local VSIX for a binary rollback. Verify MiMo credentials after a downgrade. An older package can still look for the old plaintext key. Do not copy credentials back into plaintext. Restore source groups with their tests and keep the dependency manifests and lockfile together.
