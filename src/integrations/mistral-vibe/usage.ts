import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { z } from "zod"
import { MISTRAL_VIBE_DEFAULT_EXECUTABLE, mistralVibeDefaultModelId, type MistralVibeUsage } from "@roo-code/types"

import { buildVibeEnvironment, createVibeHome } from "../../api/providers/mistral-vibe"
import { resolveCliExecutable } from "../../api/providers/cli-subscription/executable"
import { runJsonlProcess } from "../../api/providers/cli-subscription/process"

const APP_SERVER = "vibe-app-server"
const replySchema = z.object({ id: z.number(), result: z.unknown() })
const sessionSchema = z.object({ state: z.object({ session: z.object({ id: z.string().min(1) }) }) })
const accountSchema = z.object({
	account: z.object({
		budget: z
			.object({
				usagePercentage: z.number().finite().nonnegative(),
				resetAt: z.string().nullish(),
				paygEnabled: z.boolean().default(false),
			})
			.nullish(),
	}),
})

/** Ask the app server shipped with the selected CLI to read its account without sending a model prompt. */
export async function fetchMistralVibeUsage(executablePath?: string): Promise<MistralVibeUsage | undefined> {
	const cli = await resolveCliExecutable(executablePath, MISTRAL_VIBE_DEFAULT_EXECUTABLE, "Mistral Vibe")
	const installedCli = await fs.realpath(cli)
	const executable = await resolveCliExecutable(
		path.join(path.dirname(installedCli), APP_SERVER),
		APP_SERVER,
		APP_SERVER,
	)
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-vibe-usage-"))
	try {
		const home = path.join(directory, "home")
		await createVibeHome(home, mistralVibeDefaultModelId, undefined, 1)
		return await readAccountUsage(executable, directory, home)
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
}

async function readAccountUsage(executable: string, cwd: string, home: string): Promise<MistralVibeUsage | undefined> {
	let write: (text: string) => void = () => {}
	const send = (method: string, params: object, id?: number) =>
		write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
	let expectedId = 1

	for await (const item of runJsonlProcess({
		executable,
		args: [],
		cwd,
		env: buildVibeEnvironment(home),
		stdin: (input) => {
			write = input
			send("initialize", { clientInfo: { name: "dory-code-usage", version: "1" } }, 1)
		},
		signal: AbortSignal.timeout(12_000),
		inactivityTimeoutMs: 0,
		label: "Mistral Vibe usage",
		// The app server writes into its home while it stops, after the caller removes that folder.
		waitForExit: true,
	})) {
		if (item.type !== "event") break
		const reply = replySchema.safeParse(item.value)
		if (!reply.success || reply.data.id !== expectedId) continue
		if (reply.data.result === undefined) return undefined
		switch (expectedId++) {
			case 1:
				send("initialized", {})
				send("session/start", { kind: "ephemeral", agentConfig: { cwd } }, 2)
				break
			case 2: {
				const session = sessionSchema.parse(reply.data.result).state.session
				send("account/read", { sessionId: session.id }, 3)
				break
			}
			case 3: {
				const budget = accountSchema.parse(reply.data.result).account.budget
				if (!budget) return undefined
				const reset = budget.resetAt ? Date.parse(budget.resetAt) : NaN
				return {
					usedPercent: budget.usagePercentage,
					resetsAt: Number.isFinite(reset) ? reset : undefined,
					payAsYouGo: budget.paygEnabled,
				}
			}
		}
	}
	return undefined
}
