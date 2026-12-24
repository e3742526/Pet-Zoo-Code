// npx vitest run utils/__tests__/git.large-output.spec.ts

import { execFileSync } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { getCommitInfo, getWorkingState } from "../git"

vi.mock("vscode", () => ({
	workspace: { isTrusted: true, getConfiguration: () => ({ inspect: () => undefined }) },
}))

// The other git suite replaces child_process. The buffer limit needs a real process.
describe("git output above the buffer limit", () => {
	let repository: string
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
			cwd: repository,
			stdio: "ignore",
		})
	const writeLargeFile = (word: string) =>
		fs.writeFile(path.join(repository, "large.txt"), `${word} ${"x".repeat(70)}\n`.repeat(20_000))

	beforeEach(async () => {
		repository = await fs.mkdtemp(path.join(os.tmpdir(), "git-large-"))
		git("init")
		await writeLargeFile("first")
		git("add", ".")
		git("commit", "--no-gpg-sign", "-m", "Add the large file")
	})

	afterEach(async () => {
		await fs.rm(repository, { recursive: true, force: true })
	})

	it("shows the first part of a large commit", async () => {
		const result = await getCommitInfo("HEAD", repository)

		expect(result).toContain("Message: Add the large file")
		expect(result).toContain("+first xxx")
		expect(result).toContain("The git output was too large")
	})

	it("shows the first part of a large working tree diff", async () => {
		await writeLargeFile("second")

		const result = await getWorkingState(repository)

		expect(result).toContain("M large.txt")
		expect(result).toContain("-first xxx")
		expect(result).toContain("The git output was too large")
	})
})
