export type InjectableConfigType =
	| string
	| {
			[key: string]:
				| undefined
				| null
				| boolean
				| number
				| InjectableConfigType
				| Array<undefined | null | boolean | number | InjectableConfigType>
	  }

/**
 * Deeply injects environment variables into a configuration object/string/json
 *
 * Uses VSCode env:name pattern: https://code.visualstudio.com/docs/reference/variables-reference#_environment-variables
 *
 * Does not mutate original object
 *
 * @internal
 */
export async function injectEnv<C extends InjectableConfigType>(config: C, notFoundValue = "") {
	return injectVariables(config, { env: process.env }, notFoundValue)
}

/**
 * Deeply injects variables into a configuration object/string/json
 *
 * Uses VSCode's variables reference pattern: https://code.visualstudio.com/docs/reference/variables-reference#_environment-variables
 *
 * Substitutes only in string values. Object keys are left unchanged.
 * Does not mutate original object.
 *
 * There is a special handling for a nested (record-type) variables, where it is replaced by `propNotFoundValue` (if available) if the root key exists but the nested key does not.
 *
 * Matched keys that have `null` | `undefined` values are treated as not found.
 */
export async function injectVariables<C extends InjectableConfigType>(
	config: C,
	variables: Record<string, undefined | null | string | Record<string, undefined | null | string>>,
	propNotFoundValue?: string,
) {
	function substitute(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(substitute)
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry)]))
		}
		if (typeof value !== "string") return value

		// Replace in one pass. Literal text from the environment can itself
		// contain a placeholder or a replacement pattern such as "$&".
		return value.replace(/\$\{([^{}:]+)(?::(\w+))?\}/g, (match, key: string, name?: string) => {
			const variable = Object.hasOwn(variables, key) ? variables[key] : undefined
			if (variable == null) return match
			if (typeof variable === "string") return name === undefined ? variable.toPosix() : match
			if (name === undefined) return match
			const nested = Object.hasOwn(variable, name) ? variable[name] : undefined
			if (nested != null) return nested.toPosix()
			console.warn(`[injectVariables] variable "${name}" referenced but not found in "${key}"`)
			return propNotFoundValue ?? match
		})
	}

	return substitute(config) as C extends string ? string : C
}
