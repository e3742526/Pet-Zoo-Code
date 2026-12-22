# Command output and summary audit

On 2026-12-13, Codex reviewed the changes from `43fafa731` to `ba3d63b6d` on a clean `main` branch.
The source review preceded the comparison with [the optimization review](../archive/optimization-review-2026-12-13.md).
The review described normal operation. The tests below cover failures and event order.

## Findings and fixes

| ID  | Risk   | Failure                                                                                                                | Correction in this patch                                                                                                     |
| --- | ------ | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| R1  | High   | A failed chat or API history write let rewind delete output files.                                                     | Task returns the write result. MessageManager stops before cleanup if a write fails.                                         |
| R2  | Medium | Cleanup could remove a file during a write. The tool could also publish a file ID after removal.                       | Cleanup skips active writers. The tool checks access after pruning. If storage fails, it returns the preview.                |
| T1  | High   | A registry lookup could remove a closed terminal before the close event. The command could wait or appear to have run. | Each removal path releases the waiter. A command that never started stays out of command history.                            |
| S2  | High   | Cancellation could leave a token count pending or start another request after context recovery.                        | The caller stops waiting, keeps the original history and skips the retry.                                                    |
| S1  | Medium | Five size checks could examine the same oversized history.                                                             | The first limit accounts for the longest text block. The last check uses the minimum excerpt size. Instructions stay intact. |

## Verification

The baseline passed 736 tests. The patch adds 20 cases. Of these, 17 reproduced failures and three checked normal behavior or rejection of oversized instructions.
The combined run passed 756 tests in 16 files. The extension type check and ESLint passed. Suppression counts did not change.

The tests cover real temporary output files, simulated write errors, terminal event order, provider request counts and retained history.
The changes preserve the output retention limits, task ownership and stored message format.
Chat and API history still use separate writes. A cancelled token counter can continue in the provider if it does not support cancellation.

Checks ran on macOS with Node 24.22.3 and pnpm 10.8.1. The repository specifies Node 22.23.4.
The checks exclude the full suite, a live VS Code host, live providers and other operating systems.
