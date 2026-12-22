import type { Anthropic } from "@anthropic-ai/sdk"

/**
 * Error thrown when a provider ends a response because the model declined it.
 *
 * The same request usually gets the same result, so the task loop must not
 * auto-retry it. The user has to change the request or select another model.
 */
export class ModelRefusalError extends Error {
	constructor(details?: Anthropic.Messages.RefusalStopDetails | null) {
		const category = details?.category ? ` (category: ${details.category})` : ""
		const explanation = details?.explanation ? ` ${details.explanation}` : ""
		super(
			`The model declined this request${category}.${explanation} Change the request or select a different model.`,
		)
		this.name = "ModelRefusalError"
		// Maintains proper prototype chain for instanceof checks
		Object.setPrototypeOf(this, ModelRefusalError.prototype)
	}
}
