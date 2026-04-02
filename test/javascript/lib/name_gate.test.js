import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { validateName, renderNameWarning, clearNameWarning } from "lib/name_gate"

const mockFetch = vi.fn()
global.fetch = mockFetch

describe("validateName", () => {
  beforeEach(() => {
    mockFetch.mockReset()
    // Set up CSRF meta tag
    document.head.innerHTML = '<meta name="csrf-token" content="test-token">'
  })

  it("calls fetch with correct URL, method, and CSRF header", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ valid: true, reason: "valid", message: "" }),
    })

    await validateName("Jane Smith")

    expect(mockFetch).toHaveBeenCalledWith("/validate_name", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({
        "X-CSRF-Token": "test-token",
      }),
    }))
  })

  it("returns server response on 200", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ valid: false, reason: "single_name", message: "Use full name" }),
    })

    const result = await validateName("Bob")
    expect(result).toEqual({ valid: false, reason: "single_name", message: "Use full name" })
  })

  it("returns valid on network error", async () => {
    mockFetch.mockRejectedValue(new TypeError("Network error"))

    const result = await validateName("Jane Smith")
    expect(result.valid).toBe(true)
  })

  it("returns valid on non-200 response", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500 })

    const result = await validateName("Jane Smith")
    expect(result.valid).toBe(true)
  })

  it("returns valid on JSON parse error", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.reject(new SyntaxError("Unexpected token")),
    })

    const result = await validateName("Jane Smith")
    expect(result.valid).toBe(true)
  })

  it("aborts prior inflight request", async () => {
    let abortCount = 0
    const originalAbortController = global.AbortController
    global.AbortController = class extends originalAbortController {
      abort() {
        abortCount++
        super.abort()
      }
    }

    // First call will hang
    mockFetch.mockImplementationOnce(() => new Promise(() => {}))
    // Second call resolves
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ valid: true, reason: "valid", message: "" }),
    })

    // Fire first call (don't await)
    const first = validateName("Bob Smith")
    // Fire second call (aborts first)
    const second = await validateName("Jane Smith")

    expect(abortCount).toBe(1)
    expect(second.valid).toBe(true)

    global.AbortController = originalAbortController
  })

  it("handles missing CSRF meta tag", async () => {
    document.head.innerHTML = ""
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ valid: true, reason: "valid", message: "" }),
    })

    const result = await validateName("Jane Smith")
    expect(result.valid).toBe(true)
    expect(mockFetch).toHaveBeenCalledWith("/validate_name", expect.objectContaining({
      headers: expect.objectContaining({
        "X-CSRF-Token": "",
      }),
    }))
  })
})

describe("renderNameWarning", () => {
  let container

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
  })

  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("creates warning DOM element with checkbox", () => {
    renderNameWarning(container, { message: "Is this your real name?" })

    const warning = container.querySelector("[data-name-gate-warning]")
    expect(warning).toBeTruthy()
    expect(warning.textContent).toContain("Is this your real name?")

    const checkbox = warning.querySelector(".name-gate-confirm")
    expect(checkbox).toBeTruthy()
    expect(checkbox.type).toBe("checkbox")
  })

  it("replaces existing warning (no stacking)", () => {
    renderNameWarning(container, { message: "First warning" })
    renderNameWarning(container, { message: "Second warning" })

    const warnings = container.querySelectorAll("[data-name-gate-warning]")
    expect(warnings.length).toBe(1)
    expect(warnings[0].textContent).toContain("Second warning")
  })

  it("calls onConfirm callback on checkbox toggle", () => {
    const onConfirm = vi.fn()
    renderNameWarning(container, { message: "Confirm?" }, { onConfirm })

    const checkbox = container.querySelector(".name-gate-confirm")
    checkbox.checked = true
    checkbox.dispatchEvent(new Event("change"))

    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it("escapes HTML in message", () => {
    renderNameWarning(container, { message: "<script>alert('xss')</script>" })

    const warning = container.querySelector("[data-name-gate-warning]")
    expect(warning.innerHTML).not.toContain("<script>")
    expect(warning.textContent).toContain("<script>alert('xss')</script>")
  })
})

describe("clearNameWarning", () => {
  let container

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
  })

  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("removes warning", () => {
    renderNameWarning(container, { message: "Test" })
    expect(container.querySelector("[data-name-gate-warning]")).toBeTruthy()

    clearNameWarning(container)
    expect(container.querySelector("[data-name-gate-warning]")).toBeNull()
  })

  it("no-ops when no warning exists", () => {
    expect(() => clearNameWarning(container)).not.toThrow()
  })

  it("no-ops with null container", () => {
    expect(() => clearNameWarning(null)).not.toThrow()
  })
})
