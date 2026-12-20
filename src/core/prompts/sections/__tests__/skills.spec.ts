import { getSkillsSection } from "../skills"
import type { EffectiveToolPolicy } from "../../tools/effective-tool-policy"

/** Build a policy advertising `tools` as logically available. */
function policyFor(tools: string[]): EffectiveToolPolicy {
	return {
		tools: new Set(tools),
		hasMcpGroup: false,
		hasMcpTools: false,
		hasMcpResources: false,
	}
}

describe("getSkillsSection", () => {
	it.each([0, 6, 50, 196])("keeps every skill reachable in a catalog of %i", async (count) => {
		const skills = Array.from({ length: count }, (_, index) => ({
			name: `skill-${index}`,
			description: `Workflow for task ${index}`,
			path: `/.agents/skills/skill-${index}/SKILL.md`,
			source: "global" as const,
		}))
		const manager = { getSkillsForMode: () => skills }
		const result = await getSkillsSection(manager, "code", policyFor(["skill"]))
		expect(result).toBe(await getSkillsSection(manager, "code", policyFor(["skill"])))
		if (count === 0) {
			expect(result).toBe("")
		} else {
			for (const skill of skills) expect(result).toContain(`<name>${skill.name}</name>`)
		}
	})

	it("keeps requested stages and required references in the skill protocol", async () => {
		const result = await getSkillsSection(
			{
				getSkillsForMode: vi
					.fn()
					.mockReturnValue([{ name: "audit", description: "Audit", path: "/audit/SKILL.md" }]),
			},
			"code",
			policyFor(["skill"]),
		)

		expect(result).toContain("each requested stage")
		expect(result).toContain("required references")
		expect(result).toContain("explicit exclusions")
		expect(result).toContain("required references, and resolved override are unchanged")
		expect(result).not.toContain("Select EXACTLY ONE skill")
		expect(result).not.toContain("Do NOT reload a skill")
	})
	it("should emit <available_skills> XML with name, description, and location", async () => {
		const mockSkillsManager = {
			getSkillsForMode: vi.fn().mockReturnValue([
				{
					name: "pdf-processing",
					description: "Extracts text & tables from PDFs",
					path: "/abs/path/pdf-processing/SKILL.md",
					source: "global" as const,
				},
			]),
		}

		const result = await getSkillsSection(mockSkillsManager, "code", policyFor(["skill"]))

		expect(result).toContain("<available_skills>")
		expect(result).toContain("</available_skills>")
		expect(result).toContain("<skill>")
		expect(result).toContain("<name>pdf-processing</name>")
		// Ensure XML escaping for '&'
		expect(result).toContain("<description>Extracts text &amp; tables from PDFs</description>")
		// For filesystem-based agents, location should be the absolute path to SKILL.md
		expect(result).toContain("<location>/abs/path/pdf-processing/SKILL.md</location>")
	})

	it("should return empty string when skillsManager or currentMode is missing", async () => {
		await expect(getSkillsSection(undefined, "code", policyFor(["skill"]))).resolves.toBe("")
		await expect(getSkillsSection({ getSkillsForMode: vi.fn() }, undefined, policyFor(["skill"]))).resolves.toBe("")
	})

	it("should return empty string when the skill tool is disabled", async () => {
		const mockSkillsManager = {
			getSkillsForMode: vi.fn().mockReturnValue([
				{
					name: "pdf-processing",
					description: "Extracts text & tables from PDFs",
					path: "/abs/path/pdf-processing/SKILL.md",
					source: "global" as const,
				},
			]),
		}

		await expect(getSkillsSection(mockSkillsManager, "code", policyFor([]))).resolves.toBe("")
	})
})
