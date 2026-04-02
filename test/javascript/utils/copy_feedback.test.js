import { describe, it, expect, vi } from "vitest"
import { copyWithFeedback } from "utils/copy_feedback"

describe("copyWithFeedback", () => {
  it("copies text to clipboard and shows feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })

    const btn = document.createElement("button")
    btn.textContent = "Copy"

    copyWithFeedback("test text", btn)
    expect(writeText).toHaveBeenCalledWith("test text")

    await vi.waitFor(() => {
      expect(btn.textContent).toBe("Copied!")
    })
  })

  it("handles null button without crashing", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })

    expect(() => copyWithFeedback("text", null)).not.toThrow()
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled())
  })

  it("logs warning on clipboard rejection", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"))
    Object.assign(navigator, { clipboard: { writeText } })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

    copyWithFeedback("text", document.createElement("button"))

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalled()
    })
    warn.mockRestore()
  })
})
