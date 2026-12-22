import * as path from "path"
import * as fsSync from "fs"
import { readFile } from "fs/promises"
import { pbkdf2Sync } from "crypto"

import NodeCache from "node-cache"
import { z } from "zod"

import type { ModelInfo, ModelRecord } from "@roo-code/types"
import { getOpencodeGoModelInfo, modelInfoSchema, providerIdentifiers, TelemetryEventName } from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { safeWriteJson } from "../../../utils/safeWriteJson"

import { ContextProxy } from "../../../core/config/ContextProxy"
import { getCacheDirectoryPath, getCustomStoragePath } from "../../../utils/storage"
import type { RouterName } from "../../../shared/api"

import { createAbortError, mergeAbortSignals, rejectOnAbort, throwIfAborted } from "../utils/abort-signal"

import { GetModelsOptions } from "../../../shared/api"

import type { ApiHandler } from "../../index"

// The cache owns its records. Full catalog readers copy the record, and model readers copy one entry.
const memoryCache = new NodeCache({ stdTTL: 5 * 60, checkperiod: 5 * 60, useClones: false })
const MISSING_DISK_CACHE_TTL_MS = 5 * 60 * 1000
const missingDiskCache = new Map<string, { path: string; until: number }>()
const inFlightDiskReads = new Map<string, { path: string; load: Promise<ModelRecord | undefined> }>()

// Zod schema for validating ModelRecord structure from disk cache
const modelRecordSchema = z.record(z.string(), modelInfoSchema)

// Track in-flight refresh requests to prevent concurrent API calls for the same provider+url.
// Keyed on the compound cache key (see getCacheKey) so that two different URL-scoped servers never
// deduplicate each other's in-flight refreshes.
const inFlightRefresh = new Map<string, FlightRecord>()

// Upper bound for any fetch started through the single-flight, so a hung endpoint can never keep
// an in-flight entry pending indefinitely. The value is the maximum of the 5–15 s bounds the
// individual fetchers it subsumes used to apply, relaxing rather than tightening endpoints that
// already had a bound.
//
// Exported so providers that call a fetcher outside getModels() (e.g. the native Ollama
// pre-warm, which bypasses the single-flight) can apply the same bound.
export const MODEL_CATALOG_FETCH_TIMEOUT_MS = 15_000

/**
 * State of one shared (single-flight) provider fetch.
 *
 * Cancellation invariants this record upholds:
 * - The internal AbortController is the only object that may cancel the flight's network
 *   request; caller signals are only ever merged into a per-waiter abort view, so one waiter
 *   aborting can never cancel the fetch out from under the others.
 * - When the last waiter detaches while the fetch is still pending, the flight is aborted and
 *   its map entry removed synchronously, so a caller arriving immediately afterwards starts a
 *   fresh fetch instead of joining a doomed one.
 * - Settlement never stores data in the map: it only removes the entry it created, guarded by
 *   flight identity so a late-settling stale flight can never evict a newer one.
 */
type FlightRecord = {
	write?: Promise<void>
	promise: Promise<ModelRecord>
	controller: AbortController
	timeoutSignal: AbortSignal
	waiters: number
	pending: boolean
}

// Cache keys (see getCacheKey) for which we've already reported an empty model response this
// session. A persistently-empty endpoint (e.g. misconfigured server) would otherwise re-fire this
// event on every cache refresh; gate it to at most once per distinct provider+server+key identity
// until a non-empty response is seen -- the same identity dimensions the model cache itself uses,
// so two different endpoints for the same provider can never suppress each other's signal.
const reportedEmptyModelResponse = new Set<string>()

function captureModelCacheEmptyResponseOnce(
	provider: RouterName,
	cacheKey: string,
	properties: Record<string, unknown>,
): void {
	if (reportedEmptyModelResponse.has(cacheKey)) {
		return
	}

	reportedEmptyModelResponse.add(cacheKey)
	TelemetryService.instance.captureEvent(TelemetryEventName.MODEL_CACHE_EMPTY_RESPONSE, { provider, ...properties })
}

// Memoize derived digests so the deliberately-structureless KDF runs at most once per
// distinct input per session (getCacheKey / cacheKeyToFilename run on every cache lookup).
const cacheDigestCache = new Map<string, string>()

// Fixed, non-secret application salt. This is NOT credential storage: it derives short,
// stable cache-key components from the API key and the compound cache key so that distinct
// inputs map to distinct cache entries / filenames. PBKDF2 is used (over a plain hash) only
// to obtain a uniform, structureless mapping with no exploitable internal structure; the
// iteration count is intentionally modest because security here rests on truncation, not on
// KDF slowness. Using a KDF rather than a plain digest also keeps API-key-derived values off
// CodeQL's js/insufficient-password-hash sink, which flags any password-tainted value flowing
// into a non-password hashing operation -- and that taint propagates to anything derived from
// the key, including the compound cache key hashed for the on-disk filename.
const CACHE_DIGEST_SALT = "zoo-model-cache-key-v1"
const CACHE_DIGEST_ITERATIONS = 10_000

/**
 * Derive a short, irreversible, truncated digest of a cache input.
 *
 * The output is deliberately far smaller than the entropy of a real API key: collisions
 * across the handful of keys/servers a single user configures are negligible (birthday bound
 * ~ n^2 / 2^(8*bytes)), while the truncated output is small enough that any preimage search
 * yields an astronomically large set of candidate inputs -- so a value written to an on-disk
 * cache filename cannot be reversed to identify the API key it was derived from.
 */
function deriveCacheDigest(value: string, bytes: number): string {
	const memoKey = `${bytes}:${value}`
	const cached = cacheDigestCache.get(memoKey)
	if (cached) return cached
	const digest = pbkdf2Sync(value, CACHE_DIGEST_SALT, CACHE_DIGEST_ITERATIONS, bytes, "sha256").toString("hex")
	cacheDigestCache.set(memoKey, digest)
	return digest
}

// 4 bytes (8 hex chars) = 32 bits for the per-API-key discriminator embedded in the cache key.
const API_KEY_DISCRIMINATOR_BYTES = 4
// 8 bytes (16 hex chars) = 64 bits for the filename digest, preserving the prior filename width.
const FILENAME_DIGEST_BYTES = 8

/**
 * Derive a short, irreversible, non-identifying cache-key discriminator from an API key.
 */
function deriveApiKeyDiscriminator(apiKey: string): string {
	return deriveCacheDigest(apiKey, API_KEY_DISCRIMINATOR_BYTES)
}

/**
 * Build a cache key that is unique per provider+server+key combination.
 *
 * - URL-scoped providers include the normalized baseUrl so that two different servers
 *   of the same provider type never share a cache entry.
 * - Key-scoped providers additionally fold in a short, irreversible discriminator derived
 *   from the API key so that two different API keys on the same server never share a cache
 *   entry (relevant when the server enforces per-key model allowlists, e.g. LiteLLM, Poe,
 *   Requesty). See deriveApiKeyDiscriminator for why the value cannot be reversed to the key.
 */
function getCacheKey(options: GetModelsOptions, handler: ApiHandler): string {
	const { provider } = options
	const scope = handler.getModelCacheScope()
	const isUrlScoped = scope.urlScoped
	const isKeyScoped = scope.keyScoped

	const urlPart = isUrlScoped && options.baseUrl ? options.baseUrl.replace(/\/+$/, "") : undefined
	const keyPart = isKeyScoped && options.apiKey ? deriveApiKeyDiscriminator(options.apiKey) : undefined

	if (urlPart && keyPart) return `${provider}:${urlPart}:${keyPart}`
	if (urlPart) return `${provider}:${urlPart}`
	if (keyPart) return `${provider}:${keyPart}`
	return provider
}

/**
 * Convert a cache key to a filesystem-safe filename component.
 * Hashes the full key to guarantee uniqueness while preserving a readable
 * provider prefix at the start of the filename.
 */
function cacheKeyToFilename(cacheKey: string): string {
	const prefix = cacheKey.split(":")[0] // provider name -- always filesystem-safe
	// The compound cache key embeds the API-key discriminator, so it is treated as
	// password-tainted by static analysis; deriveCacheDigest keeps the filename derivation
	// off the weak-hash sink while still producing a collision-free, irreversible component.
	const hash = deriveCacheDigest(cacheKey, FILENAME_DIGEST_BYTES)
	return `${prefix}_${hash}`
}

async function writeModels(cacheKey: string, data: ModelRecord) {
	const filename = `${cacheKeyToFilename(cacheKey)}_models.json`
	const cacheDir = await getCacheDirectoryPath(ContextProxy.instance.globalStorageUri.fsPath)
	await safeWriteJson(path.join(cacheDir, filename), data)
}

async function cacheFetchedModels(cacheKey: string, models: ModelRecord): Promise<void> {
	missingDiskCache.delete(cacheKey)
	memoryCache.set(cacheKey, structuredClone(models))
	await writeModels(cacheKey, models).catch((err) =>
		console.error(`[MODEL_CACHE] Error writing ${cacheKeyToFilename(cacheKey)} models to file cache:`, err),
	)
}

/**
 * Fetch models from the provider API.
 * Extracted to avoid duplication between getModels() and refreshModels().
 *
 * @param options - Provider options for fetching models
 * @param handler - The provider handler that owns the catalog fetch.
 * @param signal - Cancellation signal forwarded to the dispatched fetcher. The single-flight
 * (dedupedFetch) passes its internal controller's signal; the auth-scoped direct path passes
 * none, so those fetchers keep their own bounds.
 * @returns Fresh models from the provider API
 */
async function fetchModelsFromProvider(
	options: GetModelsOptions,
	handler: ApiHandler,
	signal?: AbortSignal,
): Promise<ModelRecord> {
	const { provider } = options
	if (!handler.fetchModels) {
		throw new Error(`Provider ${provider} does not expose a dynamic model catalog`)
	}
	return handler.fetchModels(options, signal)
}

/**
 * Get models from the cache or fetch them from the provider and cache them.
 * There are two caches:
 * 1. Memory cache - This is a simple in-memory cache that is used to store models for a short period of time.
 * 2. File cache - This is a file-based cache that is used to store models for a longer period of time.
 *
 * With a selected model ID, return a record containing only that model, if present.
 * The cache still loads and stores the complete catalog.
 */
export const getModels = (
	options: GetModelsOptions,
	handler: ApiHandler,
	selectedModelId?: string,
): Promise<ModelRecord> =>
	loadCatalog(options, handler, (models, shared) => selectModels(models, selectedModelId, shared))

/** Return one model and indicate whether the catalog had any entries. */
export const getCatalogModel = (options: GetModelsOptions, handler: ApiHandler, id: string) =>
	loadCatalog(options, handler, (models) => {
		const model = copyModel(models, id)
		return { model, hasModels: model !== undefined || Object.keys(models).length > 0 }
	})

async function loadCatalog<T>(
	options: GetModelsOptions,
	handler: ApiHandler,
	select: (models: ModelRecord, shared: boolean) => T,
): Promise<T> {
	const { provider } = options
	const cacheKey = getCacheKey(options, handler)

	const shouldSkipCache = handler.getModelCacheScope().authScoped

	const cached = shouldSkipCache ? undefined : readCachedModels(cacheKey, options.signal)
	const models =
		cached instanceof Promise
			? await (options.signal ? rejectOnAbort(cached, options.signal, "model catalog") : cached)
			: cached

	if (models) {
		return select(models, true)
	}

	// Route the cache-miss fetch through dedupedFetch(), the same single-flight coordinator
	// refreshModels() uses, keyed on the same compound cacheKey. Without this, concurrent
	// getModels() calls for the same key each independently miss the cache and fire their own
	// redundant provider fetch, and a getModels() fetch racing a refreshModels() fetch for the
	// same key has no ordering guarantee -- whichever call's memoryCache.set() lands last wins,
	// even if it started (and thus reflects) an earlier, staler request. Sharing dedupedFetch()
	// means every caller for a given key -- get or refresh -- converges on one underlying
	// provider fetch. Each entry point still applies its own success/failure contract on top
	// (see below) rather than returning the shared promise directly, so a fetch failure that
	// refreshModels() degrades to cached data doesn't surface as a silent stale result to
	// getModels(), and a fetch failure joined from refreshModels() still re-throws for
	// getModels() callers.
	try {
		// The auth-scoped fetch bypasses the single-flight entirely, so options.signal is
		// deliberately not forwarded there: there is no shared entry to release on abort, and
		// these fetchers bound their own requests.
		const sharedFetch = shouldSkipCache
			? fetchModelsFromProvider(options, handler)
			: dedupedFetch(cacheKey, options, handler)

		const fetched = await sharedFetch
		const modelCount = Object.keys(fetched).length

		// Only cache non-empty results so a failed API response doesn't get persisted
		// as if the provider had no models. Auth-scoped providers skip caching entirely.
		if (modelCount > 0) {
			// Clear the empty-response throttle for any non-empty response, including from
			// auth-scoped providers that skip caching, so a later empty response is reported again.
			reportedEmptyModelResponse.delete(cacheKey)
		} else {
			captureModelCacheEmptyResponseOnce(provider, cacheKey, {
				context: "getModels",
				hasExistingCache: false,
			})
		}

		return select(fetched, !shouldSkipCache)
	} catch (error) {
		// Log the error and re-throw it so the caller can handle it (e.g., show a UI message).
		console.error(`[getModels] Failed to fetch models in modelCache for ${provider}:`, error)

		throw error // Re-throw the original error to be handled by the caller.
	}
}

/**
 * Share the provider fetch and cache write across lookups and refreshes.
 * Each caller handles failures and empty responses independently.
 */
function dedupedFetch(cacheKey: string, options: GetModelsOptions, handler: ApiHandler): Promise<ModelRecord> {
	// A pre-aborted caller fails fast before any flight is created or joined: an aborted call
	// must never start (or extend) a shared fetch.
	throwIfAborted(options.signal)

	const existingRecord = inFlightRefresh.get(cacheKey)
	if (existingRecord) {
		return joinFlight(cacheKey, existingRecord, options.signal)
	}

	const controller = new AbortController()
	const timeoutSignal = AbortSignal.timeout(MODEL_CATALOG_FETCH_TIMEOUT_MS)
	const onTimeout = () => controller.abort(timeoutSignal.reason)
	timeoutSignal.addEventListener("abort", onTimeout, { once: true })
	const removeTimeoutListener = () => timeoutSignal.removeEventListener("abort", onTimeout)

	// Settlement and a last-waiter abort may happen in either order; both paths are idempotent,
	// and the identity guard makes the two interleavings equivalent.
	let settled = false
	const guardedDelete = () => {
		// Identity guard: only remove this flight's own entry. A late-settling flight that lost
		// its slot must never evict the fresh flight that replaced it.
		if (inFlightRefresh.get(cacheKey) === record) {
			inFlightRefresh.delete(cacheKey)
		}
	}

	const promise: Promise<ModelRecord> = fetchModelsFromProvider(options, handler, controller.signal)
		.then((models) => {
			// Settlement never writes data into the map -- fetched data reaches callers only
			// through the promise they awaited -- it only removes this flight's entry.
			settled = true
			removeTimeoutListener()
			guardedDelete()
			return models
		})
		.catch((error: unknown) => {
			settled = true
			removeTimeoutListener()
			guardedDelete()
			// Re-throw so every still-joined waiter's awaited chain rejects. Waiters attach
			// handlers to this promise at join time (and a settling flight detaches them), so a
			// rejection here always has an observer and can never surface unhandled.
			throw error
		})

	// A released flight (all waiters gone) can still reject later when its fetch observes the
	// cancellation. This terminal observer keeps that rejection from surfacing as an unhandled
	// rejection; joined waiters observe the identical rejection through their own race.
	void promise.catch(() => {})

	const record: FlightRecord = {
		promise,
		controller,
		timeoutSignal,
		waiters: 0,
		get pending() {
			return !settled
		},
	}

	// The settle reactions above can only run after this function's current synchronous run --
	// including the set() below -- completes, since that's the earliest a promise reaction can
	// fire. So the entry is always registered before any settle handler can delete it, even if
	// fetchModelsFromProvider() settles immediately.
	inFlightRefresh.set(cacheKey, record)

	return joinFlight(cacheKey, record, options.signal)
}

/**
 * Attach one waiter to an existing flight. Each waiter counts itself in record.waiters and
 * carries a view signal that fires at the earlier of the flight's bound or its own caller's
 * abort -- the view governs only this waiter's wait, never the network. When the last waiter
 * detaches while the fetch is still pending, the flight is aborted and released synchronously,
 * so a caller arriving afterwards provably starts a fresh flight.
 */
function joinFlight(cacheKey: string, record: FlightRecord, callerSignal?: AbortSignal): Promise<ModelRecord> {
	throwIfAborted(callerSignal)

	record.waiters++
	let detached = false
	let removeViewListener: (() => void) | undefined

	const detach = () => {
		if (detached) {
			return
		}
		detached = true
		removeViewListener?.()
		record.waiters--
		if (record.waiters === 0 && record.pending) {
			// Synchronous release: abort the shared fetch and drop the entry before any further
			// await point runs, so a late joiner never sees a doomed flight.
			record.controller.abort()
			if (inFlightRefresh.get(cacheKey) === record) {
				inFlightRefresh.delete(cacheKey)
			}
		}
	}

	// Per-waiter abort view: fires at the earlier of the flight's timeout bound and this
	// caller's own signal. It governs only this waiter's detach — never the network — so one
	// waiter aborting cannot cancel the shared fetch or its siblings' waits.
	const view = mergeAbortSignals(record.timeoutSignal, callerSignal)

	const cancelled = new Promise<never>((_resolve, reject) => {
		const rejectAbort = () => {
			// Detach inside the abort event itself, not in a later microtask: the last waiter's
			// abort must release the entry synchronously, so a caller issuing a new fetch right
			// after abort() provably observes a fresh flight, not the doomed one.
			detach()
			reject(createAbortError("model catalog"))
		}
		if (view.aborted) {
			rejectAbort()
			return
		}
		view.addEventListener("abort", rejectAbort, { once: true })
		removeViewListener = () => view.removeEventListener("abort", rejectAbort)
	})

	// The settle hook detaches this waiter once the flight settles, so an abort arriving after
	// settlement is inert and no listener survives the flight.
	void record.promise.then(detach, detach)

	return Promise.race([record.promise, cancelled])
		.finally(detach)
		.then(async (models) => {
			// Only a successful waiter can start the write. A late response after all
			// callers have cancelled must never overwrite a newer catalog.
			if (Object.keys(models).length > 0) {
				record.write ??= cacheFetchedModels(cacheKey, models)
				await record.write
			}
			return models
		})
}

/**
 * Force-refresh models from API, bypassing cache.
 * Uses atomic writes so cache remains available during refresh.
 * This function also prevents concurrent API calls for the same provider using
 * in-flight request tracking to avoid race conditions.
 *
 * With a selected model ID, return only that entry from the fresh or retained catalog.
 */
export const refreshModels = async (
	options: GetModelsOptions,
	handler: ApiHandler,
	selectedModelId?: string,
): Promise<ModelRecord> => (await refreshModelsWithStatus(options, handler, selectedModelId)).models

export type ModelRefreshResult =
	{ refreshed: true; models: ModelRecord } | { refreshed: false; models: ModelRecord; error?: unknown }

/** A manual refresh needs to distinguish retained rows from a successful fetch. */
export const refreshModelsWithStatus = async (
	options: GetModelsOptions,
	handler: ApiHandler,
	selectedModelId?: string,
): Promise<ModelRefreshResult> => {
	const { provider } = options
	const cacheKey = getCacheKey(options, handler)

	const shouldSkipCache = handler.getModelCacheScope().authScoped

	// De-duplication is skipped for auth-scoped providers because two concurrent calls may
	// carry different tokens (e.g., after a sign-out/sign-in within the same session) and we
	// must not return the first caller's results to the second caller.
	//
	// Shares the same underlying fetch getModels() uses (see dedupedFetch) so a refreshModels()
	// call racing a getModels() cache-miss for the same key converges on one provider fetch --
	// but each function still applies its own success/failure contract on the result below
	// rather than sharing that promise's resolution/rejection wholesale.
	// The fetch call is created inside the try: a pre-aborted caller signal makes dedupedFetch()
	// throw synchronously, and refreshModels() must still degrade to cache/{} rather than reject.
	try {
		// The auth-scoped fetch bypasses the single-flight entirely, so options.signal is
		// deliberately not forwarded there: there is no shared entry to release on abort, and
		// these fetchers bound their own requests.
		const sharedFetch = shouldSkipCache
			? fetchModelsFromProvider(options, handler)
			: dedupedFetch(cacheKey, options, handler)

		const models = await sharedFetch

		if (Object.keys(models).length === 0) {
			const existingCache = shouldSkipCache ? undefined : await readCachedModels(cacheKey)
			const existingCount = existingCache ? Object.keys(existingCache).length : 0
			captureModelCacheEmptyResponseOnce(provider, cacheKey, {
				context: "refreshModels",
				hasExistingCache: existingCount > 0,
				existingCacheSize: existingCount,
			})
			return { refreshed: false, models: existingCache ? selectModels(existingCache, selectedModelId, true) : {} }
		}

		reportedEmptyModelResponse.delete(cacheKey)

		return { refreshed: true, models: selectModels(models, selectedModelId, !shouldSkipCache) }
	} catch (error) {
		// Log the error for debugging, then return existing cache if available (graceful degradation).
		// For auth-scoped providers we MUST NOT return cached models from a prior
		// session, since they could belong to a different user -- return empty instead.
		console.error(`[refreshModels] Failed to refresh ${cacheKeyToFilename(cacheKey)} models:`, error)
		const cached = shouldSkipCache ? undefined : await readCachedModels(cacheKey)
		return { refreshed: false, models: cached ? selectModels(cached, selectedModelId, true) : {}, error }
	}
}

/**
 * Flush models memory cache for a specific router.
 *
 * @param options - The options for fetching models, including provider, apiKey, and baseUrl
 * @param refresh - If true, immediately fetch fresh data from API
 */
export const flushModels = async (
	options: GetModelsOptions,
	handler: ApiHandler,
	refresh: boolean = false,
): Promise<void> => {
	if (refresh) {
		// Don't delete memory cache - let refreshModels atomically replace it
		// This prevents a race condition where getModels() might be called
		// before refresh completes, avoiding a gap in cache availability
		// Await the refresh to ensure the cache is updated before returning
		await refreshModels(options, handler)
	} else {
		// Only delete memory cache when not refreshing. Use the compound cache key so that
		// URL-scoped providers (litellm, poe, etc.) actually evict the per-server entry rather
		// than a bare provider-name entry that was never written.
		const key = getCacheKey(options, handler)
		memoryCache.del(key)
		missingDiskCache.delete(key)
		inFlightDiskReads.delete(key)
	}
}

function diskCachePaths(cacheKey: string): [primary: string, fallback?: string] | undefined {
	const cacheDir = getDefaultCacheDirectory()
	if (!cacheDir) return undefined

	const fileName = `${cacheKeyToFilename(cacheKey)}_models.json`
	const defaultPath = path.join(cacheDir, fileName)
	const customStorage = getCustomStoragePath()
	const primary = customStorage ? path.join(customStorage, "cache", fileName) : defaultPath
	const miss = missingDiskCache.get(cacheKey)
	if (miss) {
		if (miss.path === primary && Date.now() < miss.until) return undefined
		missingDiskCache.delete(cacheKey)
	}
	return [primary, primary === defaultPath ? undefined : defaultPath]
}

function rememberDiskMiss(cacheKey: string, path: string): void {
	missingDiskCache.set(cacheKey, { path, until: Date.now() + MISSING_DISK_CACHE_TTL_MS })
}

function isDiskCacheMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")
}

function canFallBackToDefaultCache(error: unknown): boolean {
	return (
		isDiskCacheMissing(error) ||
		(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM"))
	)
}

function readCatalogFile(primary: string, fallback: string | undefined): Promise<string> {
	const load = readFile(primary, "utf8")
	if (!fallback) return load
	return load.catch((error: unknown) => {
		if (canFallBackToDefaultCache(error)) {
			return readFile(fallback, "utf8")
		}
		throw error
	})
}

function copyModel(models: ModelRecord | undefined, id: string): ModelInfo | undefined {
	return models && Object.hasOwn(models, id) ? structuredClone(models[id]) : undefined
}

function selectModels(models: ModelRecord, selectedModelId: string | undefined, shared: boolean): ModelRecord {
	if (selectedModelId === undefined) return shared ? structuredClone(models) : models

	const selected = copyModel(models, selectedModelId)
	return selected ? { [selectedModelId]: selected } : {}
}

function validateAndCacheModels(cacheKey: string, data: string): ModelRecord | undefined {
	const validation = modelRecordSchema.safeParse(JSON.parse(data))
	if (!validation.success) {
		console.error(
			`[MODEL_CACHE] Invalid disk cache data structure for ${cacheKeyToFilename(cacheKey)}:`,
			validation.error.format(),
		)
		return undefined
	}

	// An empty disk catalog must allow the provider fetch, just like a missing file.
	if (Object.keys(validation.data).length === 0) return undefined

	// Older Go catalogs may have replaced registry context windows with live limits.
	if (cacheKey === providerIdentifiers.opencodeGo) {
		for (const [id, info] of Object.entries(validation.data)) {
			const curatedWindow = getOpencodeGoModelInfo(id)?.contextWindow
			if (curatedWindow !== undefined) {
				info.contextWindow = curatedWindow
			}
		}
	}

	missingDiskCache.delete(cacheKey)
	memoryCache.set(cacheKey, validation.data)
	return validation.data
}

// Return cache-owned records. Callers copy the requested data before returning it.
// Return memory hits and known misses immediately. Share only the cold disk read.
function readCachedModels(
	cacheKey: string,
	signal?: AbortSignal,
): ModelRecord | Promise<ModelRecord | undefined> | undefined {
	const cached = memoryCache.get<ModelRecord>(cacheKey)
	if (cached || signal?.aborted) return cached

	const paths = diskCachePaths(cacheKey)
	if (!paths) return undefined
	const [primary, fallback] = paths

	const pending = inFlightDiskReads.get(cacheKey)
	if (pending?.path === primary) return pending.load

	const load: Promise<ModelRecord | undefined> = readCatalogFile(primary, fallback)
		.then((data) => {
			// A provider refresh or synchronous read can populate memory while this read is pending.
			const current = memoryCache.get<ModelRecord>(cacheKey)
			const latest = inFlightDiskReads.get(cacheKey)?.load
			if (current) return current
			if (latest !== load) return latest
			return validateAndCacheModels(cacheKey, data)
		})
		.catch((error: unknown) => {
			const current = memoryCache.get<ModelRecord>(cacheKey)
			const latest = inFlightDiskReads.get(cacheKey)?.load
			if (current) return current
			if (latest !== load) return latest
			if (isDiskCacheMissing(error)) {
				rememberDiskMiss(cacheKey, primary)
			} else {
				console.error(`[MODEL_CACHE] Error loading ${cacheKeyToFilename(cacheKey)} models from disk:`, error)
			}
			return undefined
		})
		.finally(() => {
			if (inFlightDiskReads.get(cacheKey)?.load === load) inFlightDiskReads.delete(cacheKey)
		})
	inFlightDiskReads.set(cacheKey, { path: primary, load })
	return load
}

/** Read the cache-owned catalog. Copy the returned data before exposing it to callers. */
function readModelsFromCache(options: GetModelsOptions, handler: ApiHandler): ModelRecord | undefined {
	// Auth-scoped providers must never be served from cache --
	// their model lists are user-specific and a stale file left over from a previous
	// session could leak another user's list. Mirror the guards in getModels/refreshModels.
	if (handler.getModelCacheScope().authScoped) {
		return undefined
	}

	const cacheKey = getCacheKey(options, handler)
	// Check memory cache first (fast)
	const memoryModels = memoryCache.get<ModelRecord>(cacheKey)
	if (memoryModels) {
		return memoryModels
	}

	const paths = diskCachePaths(cacheKey)
	if (!paths) return undefined
	const [primary, fallback] = paths

	for (const filePath of paths) {
		if (!filePath || !fsSync.existsSync(filePath)) continue
		try {
			return validateAndCacheModels(cacheKey, fsSync.readFileSync(filePath, "utf8"))
		} catch (error) {
			if (filePath === primary && fallback && canFallBackToDefaultCache(error)) continue
			console.error(`[MODEL_CACHE] Error loading ${cacheKeyToFilename(cacheKey)} models from disk:`, error)
			return undefined
		}
	}

	rememberDiskMiss(cacheKey, primary)
	return undefined
}

/** Return a copy of one cached model without copying the rest of the catalog. */
export function getModelFromCache(options: GetModelsOptions, handler: ApiHandler, id: string): ModelInfo | undefined {
	return copyModel(readModelsFromCache(options, handler), id)
}

/**
 * Resolve the default cache directory for reads without creating it.
 */
function getDefaultCacheDirectory(): string | undefined {
	try {
		const globalStoragePath = ContextProxy.instance?.globalStorageUri?.fsPath
		if (!globalStoragePath) {
			return undefined
		}
		const cachePath = path.join(globalStoragePath, "cache")
		return cachePath
	} catch (error) {
		console.error(`[MODEL_CACHE] Error getting cache directory path:`, error)
		return undefined
	}
}
