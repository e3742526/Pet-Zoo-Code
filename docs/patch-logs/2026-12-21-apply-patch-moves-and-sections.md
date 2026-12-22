# Keep files safe in apply_patch moves and repeated sections

Work started on clean `main` at `25a8c0f62`. An audit of the December hardening surface found the defects.
The surface is the CLI subscription providers, the Claude agent engine, the changed tools, and provider allowances.
The repair changes only `apply_patch`.

## Defects

1. A move to the source file deleted the file. The tool wrote the destination and then removed the source.
   When both names reach one file, the removal deleted the only copy. This occurs for `Move to` with the same path,
   for a name that differs only in letter case on a case-insensitive file system (the macOS default), and for a link
   to the source. A scratch test on macOS showed that the folder was empty after the two steps.
2. Two sections for one file lost the first change. `processAllHunks` computed every section from the file on disk.
   The second write therefore replaced the first section's result, and the tool reported success for both.
3. A move to another existing file replaced that file without a warning. The approval shows only the source diff.
   `Add File` already refuses an existing file.
4. When the tool could not remove the source after a move, it only wrote a console log. The result reported success.

## Repair

- `processAllHunks` keeps the result of each section. A later section reads that result instead of the disk.
  A section for a path that an earlier section deleted or moved away fails before any change is applied.
- A move to the source file renames the file and writes the new content. It removes nothing.
- A move to another existing entry, including a broken link, is refused before approval and again after approval.
  The message tells the model to delete the file in an earlier section or to update it instead.
- A failed source removal is shown as an error and is added to the tool result.

## Verification

The ten new tests failed before the change: three in `apply.spec.ts` and six in `applyPatchTool.execute.spec.ts`.
The same-path and letter-case tests failed with a missing file. The checks ran on macOS with Node 24.22.3
(the repository pins Node 22.23.4).

- `pnpm --dir src exec vitest run core/tools` passed 769 tests in 32 files.
- `pnpm --dir src run check-types` passed.
- ESLint with `--prune-suppressions --max-warnings=0`, Prettier, and `git diff --check` passed.
  Suppression counts did not change.

## Not repaired

- CLI turns run in their own process group. If the extension host is killed, nothing stops a turn that is still running.
- A killed extension host leaves the per-turn scratch folders, which contain the prompt, in the temporary folder.
- On Windows without permission to create links, the link to `~/.vibe/.env` fails, and every Mistral Vibe turn fails.
  Windows has a lower priority.
- The allowance control disappears when a refresh fails. This is a user interface change, so it was not repaired.
- A patch that names one file with two different spellings still reads the disk for the second section.
