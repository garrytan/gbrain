import { describe, it, expect } from "vitest"
import { shortModelName } from "utils/model_name"

describe("shortModelName", () => {
  it("shortens claude model names", () => {
    expect(shortModelName("claude-haiku-4-5-20251001")).toBe("Haiku 4.5")
    expect(shortModelName("claude-sonnet-4-6")).toBe("Sonnet 4.6")
    expect(shortModelName("claude-opus-4-6")).toBe("Opus 4.6")
  })

  it("returns original for non-matching models", () => {
    expect(shortModelName("gpt-4")).toBe("gpt-4")
  })

  it("handles empty/null", () => {
    expect(shortModelName("")).toBe("")
    expect(shortModelName(null)).toBe("")
  })
})
