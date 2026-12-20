import type { SkillsManager } from "../../../services/skills/SkillsManager"
import type { EffectiveToolPolicy } from "../tools/effective-tool-policy"

type SkillsManagerLike = Pick<SkillsManager, "getSkillsForMode">

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;")
}

/**
 * Generate the skills section for the system prompt.
 * Only includes skills relevant to the current mode.
 * Format matches the modes section style.
 *
 * @param skillsManager - The SkillsManager instance
 * @param currentMode - The current mode slug (e.g., 'code', 'architect')
 */
export async function getSkillsSection(
	skillsManager: SkillsManagerLike | undefined,
	currentMode: string | undefined,
	policy: EffectiveToolPolicy,
): Promise<string> {
	// The protocol in this section mandates the `skill` tool; if it's not available
	// the section would be unhelpful/unactionable, so emit nothing.
	if (!policy.tools.has("skill")) return ""

	if (!skillsManager || !currentMode) return ""

	// Get skills filtered by current mode (with override resolution)
	const skills = skillsManager.getSkillsForMode(currentMode)
	if (skills.length === 0) return ""

	const skillsXml = skills
		.map((skill) => {
			const name = escapeXml(skill.name)
			const description = escapeXml(skill.description)
			const locationLine = `\n    <location>${escapeXml(skill.path)}</location>`
			return `  <skill>\n    <name>${name}</name>\n    <description>${description}</description>${locationLine}\n  </skill>`
		})
		.join("\n")

	return `====

AVAILABLE SKILLS

<available_skills>
${skillsXml}
</available_skills>

<mandatory_skill_check>
REQUIRED PRECONDITION

Check whether skills apply to the user's request when a reusable workflow may help.

Step 1: Skill Evaluation
- Evaluate the user's request against ALL available skill <description> entries in <available_skills>.
- Compare the scope and limits of competing skills before choosing one.
- Identify each requested stage in order, including repeated stages with different targets.
- Respect plan-only requests and explicit exclusions. Discovery does not grant authority to act.

Step 2: Branching Decision

<if_skill_applies>
- Select at most one applicable owner for each requested stage; stages can use different skills or repeat a skill.
- Prefer the most specific skill when multiple skills match the same stage. Abstain if none applies.
- Use the skill tool to load the skill by name.
- Load the skill's instructions before beginning its stage, subject to the user's instructions and existing approvals.
- Follow applicable skill instructions within the authority granted by the user.
</if_skill_applies>

<if_no_skill_applies>
- Proceed with a normal response.
- Do NOT load any SKILL.md files.
</if_no_skill_applies>

CONSTRAINTS:
- Do NOT load every skill up front.
- Load skills ONLY after a skill is selected.
- Reuse a loaded skill only if it is still applicable, available, and present in the current context, and its contents, required references, and resolved override are unchanged. Otherwise reload the skill and any required references before dependent work.
</mandatory_skill_check>

<linked_file_handling>
- When a skill is loaded, ONLY the skill instructions are present.
- Files linked from the skill are NOT loaded automatically.
- Read required references at the prescribed stage before dependent work. Read optional files only when relevant.
- Do NOT assume the contents of linked files unless they have been explicitly read.
- Prefer reading the minimum necessary linked file.
- Avoid reading multiple linked files unless required.
- Required references remain mandatory when applicable; optional examples are available on demand.
</linked_file_handling>

<context_notes>
- The skill list is already filtered for the current mode: "${currentMode}".
- Mode-specific skills may come from skills-${currentMode}/ with project-level overrides taking precedence over global skills.
</context_notes>

<internal_verification>
This section is for internal control only.
Do NOT include this section in user-facing output.

After completing the evaluation, internally confirm:
<skill_check_completed>true|false</skill_check_completed>
</internal_verification>
`
}
