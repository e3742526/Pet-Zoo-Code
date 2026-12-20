import { readStorageFile, writeStorageFile } from "./storageFile.js"
import type { Memento } from "../types.js"

/**
 * File-based implementation of VSCode's Memento interface
 *
 * Provides persistent key-value storage backed by a JSON file.
 * This implementation automatically loads from and saves to disk.
 *
 * @example
 * ```typescript
 * const memento = new FileMemento('/path/to/state.json')
 *
 * // Store a value
 * await memento.update('lastOpenFile', '/path/to/file.txt')
 *
 * // Retrieve a value
 * const file = memento.get<string>('lastOpenFile')
 *
 * // With default value
 * const count = memento.get<number>('count', 0)
 * ```
 */
export class FileMemento implements Memento {
	private data: Record<string, unknown>

	constructor(private readonly filePath: string) {
		this.data = readStorageFile(filePath)
	}

	private saveToFile(data: Record<string, unknown>): void {
		writeStorageFile(this.filePath, data)
		this.data = data
	}

	/**
	 * Get a value from storage
	 *
	 * @param key - The key to retrieve
	 * @param defaultValue - Optional default value if key doesn't exist
	 * @returns The stored value or default value
	 */
	get<T>(key: string): T | undefined
	get<T>(key: string, defaultValue: T): T
	get<T>(key: string, defaultValue?: T): T | undefined {
		const value = Object.hasOwn(this.data, key) ? this.data[key] : undefined
		return value !== undefined && value !== null ? (value as T) : defaultValue
	}

	/**
	 * Update a value in storage
	 *
	 * @param key - The key to update
	 * @param value - The value to store (undefined to delete)
	 * @returns A promise that resolves when the update is complete
	 */
	async update(key: string, value: unknown): Promise<void> {
		const data = readStorageFile(this.filePath)
		if (value === undefined) {
			delete data[key]
			this.saveToFile(data)
		} else {
			this.saveToFile({ ...data, [key]: value })
		}
	}

	/**
	 * Get all keys in storage
	 *
	 * @returns An array of all keys
	 */
	keys(): readonly string[] {
		return Object.keys(this.data)
	}

	/**
	 * Clear all data from storage
	 */
	clear(): void {
		readStorageFile(this.filePath)
		this.saveToFile({})
	}
}
