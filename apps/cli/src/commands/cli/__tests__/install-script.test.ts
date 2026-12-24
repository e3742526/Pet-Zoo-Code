// pnpm --filter @roo-code/cli test src/commands/cli/__tests__/install-script.test.ts

import { execFile, execFileSync } from "child_process"
import { createHash } from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { fileURLToPath } from "url"
import { promisify } from "util"

const execFileAsync = promisify(execFile)
const installScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../install.sh")

describe.skipIf(process.platform === "win32")("install.sh", () => {
	let root: string
	let installDir: string
	let tarball: string

	const writeCommand = (name: string, body: string) =>
		fs.writeFileSync(path.join(root, "stubs", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })

	const install = (env: Record<string, string>) =>
		execFileAsync("sh", [installScript], {
			env: {
				...process.env,
				PATH: `${path.join(root, "stubs")}:${process.env.PATH}`,
				HOME: root,
				TMPDIR: root,
				ROO_INSTALL_DIR: installDir,
				ROO_BIN_DIR: path.join(root, "bin"),
				ROO_VERSION: "2.0.0",
				...env,
			},
		})

	const installedVersion = () => fs.readFileSync(path.join(installDir, "version"), "utf8")

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "roo-install-test-"))
		installDir = path.join(root, "cli")
		fs.mkdirSync(path.join(root, "stubs"))
		writeCommand("npm", "exit 0")

		const release = path.join(root, "release")
		fs.mkdirSync(path.join(release, "bin"), { recursive: true })
		fs.writeFileSync(path.join(release, "bin", "roo"), "#!/bin/sh\n")
		fs.writeFileSync(path.join(release, "version"), "new")
		tarball = path.join(root, "release.tar.gz")
		execFileSync("tar", ["-czf", tarball, "-C", root, "release"])

		fs.mkdirSync(path.join(installDir, "bin"), { recursive: true })
		fs.writeFileSync(path.join(installDir, "bin", "roo"), "#!/bin/sh\n")
		fs.writeFileSync(path.join(installDir, "version"), "old")
	})

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true })
	})

	const leftovers = () => fs.readdirSync(root).filter((name) => name.startsWith("cli."))

	it("replaces the old version with the new one", async () => {
		await install({ ROO_LOCAL_TARBALL: tarball })

		expect(installedVersion()).toBe("new")
		expect(leftovers()).toEqual([])
	})

	it.each([
		["the archive is damaged", () => fs.writeFileSync(tarball, "not an archive")],
		["the dependencies do not install", () => writeCommand("npm", "exit 1")],
	])("keeps the old version when %s", async (_label, breakInstall) => {
		breakInstall()

		await expect(install({ ROO_LOCAL_TARBALL: tarball })).rejects.toThrow()

		expect(installedVersion()).toBe("old")
		expect(leftovers()).toEqual([])
	})

	describe("with a downloaded release", () => {
		// The stub writes the archive for "-o <file>" and prints the checksum file for a .sha256 URL.
		const stubDownload = (checksum: string | undefined) =>
			writeCommand(
				"curl",
				[
					`case "$*" in *.sha256) ${checksum ? `echo "${checksum}  roo-cli.tar.gz"; exit 0` : "exit 22"} ;; esac`,
					`while [ $# -gt 0 ]; do [ "$1" = "-o" ] && cp "${tarball}" "$2"; shift; done`,
					"printf 200",
				].join("\n"),
			)

		it("installs an archive that matches its checksum", async () => {
			stubDownload(createHash("sha256").update(fs.readFileSync(tarball)).digest("hex"))

			const { stdout } = await install({})

			expect(stdout).toContain("Verified the checksum")
			expect(installedVersion()).toBe("new")
		})

		it("keeps the old version when the checksum does not match", async () => {
			stubDownload("0".repeat(64))

			await expect(install({})).rejects.toMatchObject({ stderr: expect.stringContaining("checksum") })
			expect(installedVersion()).toBe("old")
		})

		it("warns and installs when the release has no checksum", async () => {
			stubDownload(undefined)

			const { stdout } = await install({})

			expect(stdout).toContain("was not verified")
			expect(installedVersion()).toBe("new")
		})
	})
})
