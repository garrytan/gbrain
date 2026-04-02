import { describe, it, expect, vi } from "vitest"
import { insertAtPosition, insertAtCursor } from "utils/textarea_insert"

function createTextarea(value = "", selectionStart = 0, selectionEnd = 0) {
  const textarea = document.createElement("textarea")
  textarea.value = value
  textarea.selectionStart = selectionStart
  textarea.selectionEnd = selectionEnd
  // jsdom doesn't implement focus — stub it
  textarea.focus = vi.fn()
  document.body.appendChild(textarea)
  return textarea
}

describe("insertAtPosition", () => {
  it("inserts text at the beginning", () => {
    const textarea = createTextarea("hello world")
    insertAtPosition(textarea, "start ", 0)
    expect(textarea.value).toBe("start hello world")
    expect(textarea.selectionStart).toBe(6)
    expect(textarea.selectionEnd).toBe(6)
  })

  it("inserts text in the middle", () => {
    const textarea = createTextarea("hello world")
    insertAtPosition(textarea, " beautiful", 5)
    expect(textarea.value).toBe("hello beautiful world")
  })

  it("inserts text at the end", () => {
    const textarea = createTextarea("hello")
    insertAtPosition(textarea, " world", 5)
    expect(textarea.value).toBe("hello world")
  })

  it("dispatches input event", () => {
    const textarea = createTextarea("hello")
    const handler = vi.fn()
    textarea.addEventListener("input", handler)
    insertAtPosition(textarea, " world", 5)
    expect(handler).toHaveBeenCalledOnce()
  })

  it("calls focus on the textarea", () => {
    const textarea = createTextarea("hello")
    insertAtPosition(textarea, "x", 0)
    expect(textarea.focus).toHaveBeenCalled()
  })

  it("returns the new cursor position", () => {
    const textarea = createTextarea("hello")
    const pos = insertAtPosition(textarea, " world", 5)
    expect(pos).toBe(11)
  })
})

describe("insertAtCursor", () => {
  it("inserts at cursor when no selection", () => {
    const textarea = createTextarea("hello world", 5, 5)
    insertAtCursor(textarea, " beautiful")
    expect(textarea.value).toBe("hello beautiful world")
  })

  it("replaces selected text", () => {
    const textarea = createTextarea("hello world", 6, 11)
    insertAtCursor(textarea, "universe")
    expect(textarea.value).toBe("hello universe")
  })

  it("dispatches input event", () => {
    const textarea = createTextarea("hello", 5, 5)
    const handler = vi.fn()
    textarea.addEventListener("input", handler)
    insertAtCursor(textarea, " world")
    expect(handler).toHaveBeenCalledOnce()
  })

  it("returns the new cursor position", () => {
    const textarea = createTextarea("hello", 5, 5)
    const pos = insertAtCursor(textarea, " world")
    expect(pos).toBe(11)
  })
})
