import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"

export interface FakeCliRecord {
	argv: string[]
	cwd: string
	stdin: string
	/** Names of provider API-key environment variables present in the child process. */
	presentApiEnvVars: string[]
	/** Contents of the file passed with --prompt-file, read while the CLI ran. */
	promptFile?: { path: string; content: string }
	/** Contents of the file passed with --system-prompt-file, read while the CLI ran. */
	systemPromptFile?: { path: string; content: string }
	/** The Vibe home that the CLI saw, read while it ran. Set only when VIBE_HOME is set. */
	vibe?: { home: string; variableNames: string[]; config?: string; envFileContent?: string }
}

export interface FakeCliRun {
	lines: unknown[]
	/** Wait for the consumer to stop the process instead of exiting after the last line. */
	keepOpen?: boolean
	/** Keep sending a status event without completing the turn. */
	heartbeat?: boolean
	/** Written to `export.json` in the folder passed with --output-dir. */
	exportFile?: unknown
	stderr?: string
	exitCode?: number
}

export interface FakeCli {
	executable: string
	/**
	 * Sets the JSONL output, stderr, and exit code. Pass an array to script consecutive runs; the
	 * last entry repeats.
	 */
	script(output: FakeCliRun | FakeCliRun[]): Promise<void>
	/** Record of the most recent run. */
	record(): Promise<FakeCliRecord>
	/** Records of every run, oldest first. */
	records(): Promise<FakeCliRecord[]>
	/**
	 * Arguments of each `conversations ...` call, oldest first. These calls print nothing and do
	 * not count as runs, so they do not use a scripted output.
	 */
	conversationCalls(): Promise<string[][]>
	dispose(): Promise<void>
}

/**
 * Creates an executable Node.js script that acts as a CLI: it records its arguments, working
 * directory, stdin, and prompt file, then prints scripted JSONL. POSIX only (uses a shebang).
 */
export async function createFakeCli(): Promise<FakeCli> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-fake-cli-"))
	const executable = path.join(directory, "fake-cli")
	const outputFile = path.join(directory, "output.json")
	const recordFile = path.join(directory, "records.jsonl")
	const conversationFile = path.join(directory, "conversations.jsonl")

	const source = `#!${process.execPath}
const fs = require("fs")
const argv = process.argv.slice(2)
if (argv[0] === "conversations") {
	fs.appendFileSync(${JSON.stringify(conversationFile)}, JSON.stringify(argv) + "\\n")
	process.exit(0)
}
let stdin = ""
process.stdin.on("data", (chunk) => (stdin += chunk))
process.stdin.on("end", () => {
	const readArgFile = (flag) => {
		const index = argv.indexOf(flag)
		return index >= 0 ? { path: argv[index + 1], content: fs.readFileSync(argv[index + 1], "utf8") } : undefined
	}
	const promptFile = readArgFile("--prompt-file")
	const systemPromptFile = readArgFile("--system-prompt-file")
	const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined)
	const presentApiEnvVars = ["META_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "MISTRAL_API_KEY"].filter((name) =>
		Object.keys(process.env).some((key) => key.toUpperCase() === name),
	)
	const home = process.env.VIBE_HOME
	const vibe = home
		? { home, variableNames: Object.keys(process.env).filter((name) => name.startsWith("VIBE_")), config: read(home + "/config.toml"), envFileContent: read(home + "/.env") }
		: undefined
	fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv, cwd: process.cwd(), stdin, presentApiEnvVars, promptFile, systemPromptFile, vibe }) + "\\n")
	const runIndex = fs.readFileSync(${JSON.stringify(recordFile)}, "utf8").trim().split("\\n").length - 1
	const scripted = JSON.parse(fs.readFileSync(${JSON.stringify(outputFile)}, "utf8"))
	const output = Array.isArray(scripted) ? scripted[Math.min(runIndex, scripted.length - 1)] : scripted
	for (const line of output.lines) process.stdout.write(JSON.stringify(line) + "\\n")
	const outputIndex = argv.indexOf("--output-dir")
	if (outputIndex >= 0 && output.exportFile) {
		fs.mkdirSync(argv[outputIndex + 1], { recursive: true })
		fs.writeFileSync(argv[outputIndex + 1] + "/export.json", JSON.stringify(output.exportFile))
	}
	if (output.stderr) process.stderr.write(output.stderr)
	if (output.heartbeat) setInterval(() => console.log(JSON.stringify({ event: "status" })), 50)
	if (output.keepOpen) setInterval(() => {}, 1000)
	process.exitCode = output.exitCode ?? 0
})
`
	await fs.writeFile(executable, source, { mode: 0o755 })

	const records = async (): Promise<FakeCliRecord[]> =>
		(await fs.readFile(recordFile, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as FakeCliRecord)

	return {
		executable,
		script: (output) => fs.writeFile(outputFile, JSON.stringify(output)),
		records,
		conversationCalls: async () =>
			(await fs.readFile(conversationFile, "utf8").catch(() => ""))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as string[]),
		record: async () => {
			const all = await records()
			return all[all.length - 1]
		},
		dispose: () => fs.rm(directory, { recursive: true, force: true }),
	}
}
