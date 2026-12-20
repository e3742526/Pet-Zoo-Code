import path from "node:path"
import { realpath, stat, readFile } from "node:fs/promises"
import * as vscode from "vscode"
import type { RooIgnoreController } from "../../core/ignore/RooIgnoreController"
import { searchMatchingLines } from "../ripgrep"
import { sourceDefinitionRanges } from "../tree-sitter"
import type { VectorStoreSearchResult } from "./interfaces"

type Scope = {
	cwd: string
	directory?: string
	ignore?: Pick<RooIgnoreController, "validateAccess">
}

type Candidate = {
	filePath: string
	startLine: number
	endLine: number
	codeChunk: string
	matchedText?: string[]
	source: "index" | "text"
	rank: number
}

type Location = {
	filePath: string
	startLine: number
	endLine: number
	sources: Set<Candidate["source"]>
	definition: boolean
	hasError: boolean
	rank: number
}

function inside(root: string, file: string) {
	const relative = path.relative(root, file)
	return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
}

// A directory passed to ripgrep must itself be in scope. Never follow a directory
// alias to a different part of the workspace, even if the target is readable.
async function searchDirectory({ cwd, directory, ignore }: Scope) {
	const root = await realpath(cwd)
	const requested = path.resolve(cwd, directory || ".")
	const expected = path.resolve(root, path.relative(cwd, requested))
	if (
		!inside(cwd, requested) ||
		(requested !== cwd && ignore && !ignore.validateAccess(requested)) ||
		(await realpath(requested)) !== expected
	) {
		throw new Error("Choose a search directory inside the workspace.")
	}
	return { requested, expected }
}

// A local ranking score for the existing result list. Agreement outweighs a
// declaration, an IDE error and backend order combined.
function score(hit: Location) {
	return (hit.sources.size * 4 + Number(hit.definition) * 2 + Number(hit.hasError) + 1 / (1 + hit.rank)) / 12
}

function errorLines(file: string) {
	try {
		return vscode.languages
			.getDiagnostics(vscode.Uri.file(file))
			.filter((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error)
			.map((diagnostic) => diagnostic.range.start.line + 1)
	} catch {
		// Diagnostics are optional on hosts without language services.
		return []
	}
}

async function rankLocations(
	scope: Scope,
	directory: Awaited<ReturnType<typeof searchDirectory>>,
	candidates: Candidate[],
) {
	const groups = new Map<string, Candidate[]>()
	const dirty = new Set(
		(vscode.workspace.textDocuments ?? [])
			.filter((doc) => doc.isDirty && doc.uri.scheme === "file")
			.map((doc) => doc.uri.fsPath),
	)
	for (const hit of candidates) {
		if (
			!hit.filePath ||
			typeof hit.filePath !== "string" ||
			typeof hit.codeChunk !== "string" ||
			!Number.isSafeInteger(hit.startLine) ||
			!Number.isSafeInteger(hit.endLine) ||
			hit.startLine < 1 ||
			hit.startLine > hit.endLine
		)
			continue
		if (hit.filePath.length > 3000 || hit.codeChunk.length > 512 * 1024) continue
		const file = path.resolve(scope.cwd, hit.filePath)
		if (
			!inside(directory.requested, file) ||
			dirty.has(file) ||
			(scope.ignore && !scope.ignore.validateAccess(file))
		)
			continue
		if (!groups.has(file) && groups.size >= 24) continue
		const hits = groups.get(file) ?? []
		hits.push(hit)
		groups.set(file, hits)
	}

	const locations = new Map<string, Location>()
	for (const [file, hits] of groups) {
		const expected = path.resolve(directory.expected, path.relative(directory.requested, file))
		try {
			if ((await realpath(file)) !== expected || dirty.has(expected)) continue
			const info = await stat(expected)
			if (!info.isFile() || info.size > 512 * 1024) continue
			const source = await readFile(expected, "utf8")
			if (source.includes("\0")) continue
			const lines = source.split(/\r?\n/)
			const current = hits.filter((hit) => {
				if (hit.endLine > lines.length) return false
				if (hit.source === "text") return lines[hit.startLine - 1] === hit.codeChunk
				const chunk = hit.codeChunk.replaceAll("\r\n", "\n").trim()
				return (
					chunk.length > 0 &&
					lines
						.slice(hit.startLine - 1, hit.endLine)
						.join("\n")
						.trim() === chunk
				)
			})
			if (!current.length) continue
			const ranges = await sourceDefinitionRanges(expected, source).catch(() => [])
			const errors = errorLines(file)
			const filePath = path.relative(scope.cwd, file).split(path.sep).join("/")
			for (const hit of current) {
				const range = ranges
					.filter((r) => r.startLine <= hit.startLine && r.endLine >= hit.endLine)
					.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0]
				const { startLine, endLine } = range ?? hit
				const key = JSON.stringify([filePath, startLine, endLine])
				const location = locations.get(key) ?? {
					filePath,
					startLine,
					endLine,
					sources: new Set<Candidate["source"]>(),
					definition: false,
					hasError: errors.some((line) => line >= startLine && line <= endLine),
					rank: hit.rank,
				}
				location.sources.add(hit.source)
				location.definition ||=
					!!range?.symbol &&
					range.startLine === hit.startLine &&
					(hit.source === "index" || hit.matchedText?.includes(range.symbol) === true)
				location.rank = Math.min(location.rank, hit.rank)
				locations.set(key, location)
			}
		} catch {
			// Search and indexing race with file moves, deletions and access changes.
		}
	}

	return [...locations.values()].sort(
		(a, b) => score(b) - score(a) || a.filePath.localeCompare(b.filePath) || a.startLine - b.startLine,
	)
}

type Search =
	| { regex: string; glob?: string }
	| {
			query: string
			allowLocal: boolean
			searchIndex: () => Promise<VectorStoreSearchResult[]>
	  }

// Send only plain identifiers to ripgrep. Prefer specific terms over common short words.
function queryTerms(query: string) {
	const terms = query.slice(0, 1024).match(/[\p{L}\p{N}_]{3,}/gu) ?? []
	return [...new Set(terms)]
		.sort((a, b) => b.length - a.length)
		.slice(0, 4)
		.join("|")
}

export async function compactSearch(scope: Scope, search: Search) {
	const directory = await searchDirectory(scope)
	const hybrid = "query" in search
	const regex = hybrid ? search.allowLocal && queryTerms(search.query) : search.regex
	const [local, indexed] = await Promise.allSettled([
		regex
			? searchMatchingLines(
					directory.requested,
					hybrid ? "(?i)" + regex : regex,
					hybrid ? undefined : search.glob,
				)
			: [],
		hybrid ? search.searchIndex() : [],
	])
	if (local.status === "rejected" && (!hybrid || indexed.status === "rejected")) throw local.reason
	if (indexed.status === "rejected" && !regex) throw indexed.reason
	const candidates: Candidate[] = []
	if (indexed.status === "fulfilled") {
		for (const [rank, hit] of indexed.value.slice(0, 12).entries()) {
			if (hit.payload) candidates.push({ ...hit.payload, source: "index", rank })
		}
	}
	if (local.status === "fulfilled") {
		for (const [rank, hit] of local.value.entries()) candidates.push({ ...hit, source: "text", rank })
	}
	const ranked = await rankLocations(scope, directory, candidates)
	const results = []
	let output =
		"Candidate locations in saved files. This search is bounded to 10 ranges from at most 24 files; candidate sources are also limited. Unsaved files and stale or inaccessible results can be omitted. A missing location does not prove absence. Read current lines before editing."
	if (hybrid && !regex) {
		output += search.allowLocal
			? " Local search was not used because the query has no usable terms."
			: " Local search was not used because it is not allowed."
	}
	if (local.status === "rejected") output += " Local search unavailable."
	if (indexed.status === "rejected") output += " Index search unavailable."
	for (const hit of ranked) {
		const { filePath, startLine, endLine } = hit
		const label = [
			...hit.sources,
			...(hit.definition ? ["definition"] : []),
			...(hit.hasError ? ["IDE error"] : []),
		].join(", ")
		const file = JSON.stringify(filePath).replaceAll("<", "\\u003c")
		const line = "\n" + file + ":" + startLine + "-" + endLine + " (" + label + ")"
		if (output.length + line.length > 3200) continue
		output += line
		results.push({ filePath, startLine, endLine, codeChunk: label, score: score(hit) })
		if (results.length === 10) break
	}
	if (!results.length) output += "\nNo current locations found."
	return { results, output }
}
