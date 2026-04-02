import { describe, test, expect } from "vitest"
import { findSurroundingTag } from "controllers/section_image_controller"

describe("findSurroundingTag", () => {
  test("returns tag when cursor is inside {{media_suggestion_prompt:...}}", () => {
    const text = "before {{media_suggestion_prompt:A sunset scene}} after"
    const result = findSurroundingTag(text, 35) // inside "A sunset scene"
    expect(result).toEqual({
      start: 7,
      end: 49,
      prompt: "A sunset scene",
      fullTag: "{{media_suggestion_prompt:A sunset scene}}"
    })
  })

  test("returns null when cursor is outside any tag", () => {
    const text = "before {{media_suggestion_prompt:A scene}} after"
    expect(findSurroundingTag(text, 3)).toBeNull()  // in "before"
    expect(findSurroundingTag(text, 45)).toBeNull()  // in "after"
  })

  test("handles cursor at tag boundary (start)", () => {
    const text = "{{media_suggestion_prompt:test}}"
    const result = findSurroundingTag(text, 0)
    expect(result).not.toBeNull()
    expect(result.prompt).toBe("test")
  })

  test("handles cursor at tag boundary (end)", () => {
    const text = "{{media_suggestion_prompt:test}}"
    const result = findSurroundingTag(text, 31)
    expect(result).not.toBeNull()
    expect(result.prompt).toBe("test")
  })

  test("finds correct tag when multiple tags exist", () => {
    const text = "{{media_suggestion_prompt:first}} middle {{media_suggestion_prompt:second}}"
    // second tag starts at index 41, "second" starts at 67
    const result = findSurroundingTag(text, 68) // inside "second"
    expect(result.prompt).toBe("second")
    expect(result.start).toBe(41)
  })

  test("finds first tag when cursor is in first of multiple", () => {
    const text = "{{media_suggestion_prompt:first}} middle {{media_suggestion_prompt:second}}"
    const result = findSurroundingTag(text, 10) // inside first tag
    expect(result.prompt).toBe("first")
    expect(result.start).toBe(0)
  })

  test("returns null for malformed tags (missing closing braces)", () => {
    const text = "{{media_suggestion_prompt:no close"
    expect(findSurroundingTag(text, 10)).toBeNull()
  })

  test("returns empty prompt for empty tag content", () => {
    const text = "{{media_suggestion_prompt:}}"
    const result = findSurroundingTag(text, 10)
    expect(result).not.toBeNull()
    expect(result.prompt).toBe("")
  })

  test("handles prompt with special characters", () => {
    const text = '{{media_suggestion_prompt:A scene with "quotes" and (parens)}}'
    const result = findSurroundingTag(text, 30)
    expect(result.prompt).toBe('A scene with "quotes" and (parens)')
  })

  test("returns null for completely empty text", () => {
    expect(findSurroundingTag("", 0)).toBeNull()
  })

  test("returns null when cursor position is beyond text length", () => {
    const text = "short"
    expect(findSurroundingTag(text, 100)).toBeNull()
  })

  test("returns correct start/end/fullTag structure", () => {
    const text = "prefix {{media_suggestion_prompt:my concept}} suffix"
    const result = findSurroundingTag(text, 30)
    expect(result).toEqual({
      start: 7,
      end: 45,
      prompt: "my concept",
      fullTag: "{{media_suggestion_prompt:my concept}}"
    })
    // Verify fullTag matches the actual substring
    expect(text.substring(result.start, result.end)).toBe(result.fullTag)
  })
})
