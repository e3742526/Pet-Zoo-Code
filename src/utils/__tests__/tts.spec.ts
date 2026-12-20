import { playTts, setTtsEnabled, stopTts } from "../tts"

// This package selects a platform backend when it loads. Stub playback so all
// three input formats can be tested on every host without starting a process.
const say: typeof import("say") = require("say")
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!

describe("speech text", () => {
	afterEach(() => {
		Object.defineProperty(process, "platform", platformDescriptor)
		setTtsEnabled(false)
		stopTts()
		vi.restoreAllMocks()
	})

	const text = 'A "quoted" path C:\\notes\\\nCafé'
	it.each([
		["linux", 'A \\"quoted\\" path C:\\\\notes\\\\\nCafé'],
		["darwin", text],
		["win32", text],
	])("passes literal speech to the %s backend", async (platform, expected) => {
		const speak = vi.spyOn(say, "speak").mockImplementation((_text, _voice, _speed, callback) => callback?.(""))
		Object.defineProperty(process, "platform", { value: platform })
		setTtsEnabled(true)
		await playTts(text)
		expect(speak).toHaveBeenCalledWith(expected, undefined, 1, expect.any(Function))
	})
})
