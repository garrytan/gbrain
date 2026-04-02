import { describe, it, expect } from "vitest"
import { escapeHtml } from "utils/escape_html"

describe("escapeHtml", () => {
  it("escapes angle brackets", () => {
    expect(escapeHtml("<script>alert('xss')</script>")).toBe(
      "&lt;script&gt;alert('xss')&lt;/script&gt;"
    )
  })

  it("escapes ampersands", () => {
    expect(escapeHtml("foo & bar")).toBe("foo &amp; bar")
  })

  it("preserves quotes in element content", () => {
    // textContent→innerHTML doesn't escape quotes — correct for element
    // content where quotes are safe. Only attributes need quote escaping.
    expect(escapeHtml('"hello"')).toBe('"hello"')
  })

  it("passes through plain text unchanged", () => {
    expect(escapeHtml("hello world")).toBe("hello world")
  })

  it("handles empty string", () => {
    expect(escapeHtml("")).toBe("")
  })

  it("handles string with all special characters", () => {
    const result = escapeHtml('<img src="x" onerror="alert(1)">')
    expect(result).not.toContain("<")
    expect(result).not.toContain(">")
  })
})
