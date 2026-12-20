import * as path from "path"
import { readStorageFile, writeStorageFile } from "./storageFile.js"
import { EventEmitter } from "../classes/EventEmitter.js"
import type { SecretStorage, SecretStorageChangeEvent } from "../types.js"

/**
 * File-based implementation of VSCode's SecretStorage interface
 *
 * Stores secrets in a JSON file on disk. While not encrypted like VSCode's
 * native keychain integration, this provides a simple, cross-platform solution
 * suitable for CLI applications.
 *
 * **Security Notes:**
 * - Secrets are stored as plain JSON (not encrypted)
 * - File permissions should be set restrictive (0600)
 * - For production, consider using environment variables instead
 * - Suitable for development and non-critical secrets
 *
 * @example
 * ```typescript
 * const storage = new FileSecretStorage('/path/to/storage')
 *
 * // Store a secret
 * await storage.store('apiKey', 'sk-...')
 *
 * // Retrieve a secret
 * const key = await storage.get('apiKey')
 *
 * // Listen for changes
 * storage.onDidChange((e) => {
 *   console.log(`Secret ${e.key} changed`)
 * })
 * ```
 */
export class FileSecretStorage implements SecretStorage {
	private secrets: Record<string, string>
	private _onDidChange = new EventEmitter<SecretStorageChangeEvent>()
	private readonly filePath: string

	/**
	 * Create a new FileSecretStorage
	 *
	 * @param storagePath - Directory path where secrets.json will be stored
	 */
	constructor(storagePath: string) {
		this.filePath = path.join(storagePath, "secrets.json")
		this.secrets = this.readSecrets()
	}

	private readSecrets(): Record<string, string> {
		const values = readStorageFile(this.filePath)
		if (!isSecretMap(values)) throw new Error(`Expected string values in ${this.filePath}`)
		return values
	}

	private saveToFile(secrets: Record<string, string>): void {
		writeStorageFile(this.filePath, secrets)
		this.secrets = secrets
	}

	/**
	 * Retrieve a secret by key
	 *
	 * @param key - The secret key
	 * @returns The secret value or undefined if not found
	 */
	async get(key: string): Promise<string | undefined> {
		return Object.hasOwn(this.secrets, key) ? this.secrets[key] : undefined
	}

	/**
	 * Store a secret
	 *
	 * @param key - The secret key
	 * @param value - The secret value
	 */
	async store(key: string, value: string): Promise<void> {
		if (typeof value !== "string") throw new TypeError("Expected a string secret")
		// A different CLI instance may have saved other keys since this one opened.
		this.saveToFile({ ...this.readSecrets(), [key]: value })
		this._onDidChange.fire({ key })
	}

	/**
	 * Delete a secret
	 *
	 * @param key - The secret key to delete
	 */
	async delete(key: string): Promise<void> {
		const secrets = this.readSecrets()
		delete secrets[key]
		this.saveToFile(secrets)
		this._onDidChange.fire({ key })
	}

	/**
	 * Event fired when a secret changes
	 */
	get onDidChange() {
		return this._onDidChange.event
	}

	/**
	 * Clear all secrets (useful for testing)
	 */
	clearAll(): void {
		this.readSecrets()
		this.saveToFile({})
	}
}

function isSecretMap(values: Record<string, unknown>): values is Record<string, string> {
	return Object.values(values).every((value) => typeof value === "string")
}
