import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { Application } from "@hotwired/stimulus"
import AutoSavePostController from "controllers/auto_save_post_controller"

const STORAGE_KEY = "admin_new_post_draft"

// Mock localStorage
const store = {}
const localStorageMock = {
  getItem: vi.fn(key => store[key] ?? null),
  setItem: vi.fn((key, value) => { store[key] = String(value) }),
  removeItem: vi.fn(key => { delete store[key] }),
  clear: vi.fn(() => { for (const k of Object.keys(store)) delete store[k] })
}
Object.defineProperty(globalThis, "localStorage", { value: localStorageMock, writable: true })

function resetStore() {
  for (const k of Object.keys(store)) delete store[k]
  localStorageMock.getItem.mockClear()
  localStorageMock.setItem.mockClear()
  localStorageMock.removeItem.mockClear()
}

function buildHTML({ postId = 0 } = {}) {
  return `
    <meta name="csrf-token" content="test-token">
    <div data-controller="auto-save-post"
         data-auto-save-post-create-url-value="/admin/posts.json"
         data-auto-save-post-post-id-value="${postId}">
      <form data-auto-save-post-target="form" action="/admin/posts" method="post"
            data-action="submit->auto-save-post#formSubmit">
        <input data-auto-save-post-target="title" value="">
        <textarea data-auto-save-post-target="subtitle"></textarea>
        <div data-auto-save-post-target="imageUpload"
             data-controller="image-upload"
             data-image-upload-url-value=""
             data-image-upload-post-id-value=""
             data-image-upload-status-url-value="">
        </div>
        <button type="submit" data-auto-save-post-target="submit">Create Post</button>
      </form>
    </div>
  `
}

describe("AutoSavePostController", () => {
  let application

  beforeEach(() => {
    resetStore()
    vi.useFakeTimers()
    document.body.innerHTML = buildHTML()
    application = Application.start()
    application.register("auto-save-post", AutoSavePostController)
  })

  afterEach(() => {
    application.stop()
    document.body.innerHTML = ""
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("starts in unsaved state when postId is 0", () => {
    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector("[data-controller='auto-save-post']"),
      "auto-save-post"
    )
    expect(controller.state).toBe("unsaved")
  })

  it("starts in saved state when postId is set", async () => {
    vi.useRealTimers()
    application.stop()
    document.body.innerHTML = buildHTML({ postId: 42 })
    application = Application.start()
    application.register("auto-save-post", AutoSavePostController)

    // Wait for Stimulus to connect the controller
    await new Promise(r => setTimeout(r, 50))

    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector("[data-controller='auto-save-post']"),
      "auto-save-post"
    )
    expect(controller).not.toBeNull()
    expect(controller.state).toBe("saved")
  })

  it("saves to localStorage debounced on input", async () => {
    const titleInput = document.querySelector("[data-auto-save-post-target='title']")
    titleInput.value = "Test Title"
    titleInput.dispatchEvent(new Event("input", { bubbles: true }))

    // Not saved yet (debounce pending)
    expect(localStorageMock.setItem).not.toHaveBeenCalled()

    // Advance past debounce
    vi.advanceTimersByTime(2100)

    expect(localStorageMock.setItem).toHaveBeenCalledWith(
      STORAGE_KEY,
      expect.stringContaining("Test Title")
    )
  })

  it("restores from localStorage on connect", async () => {
    vi.useRealTimers()
    store[STORAGE_KEY] = JSON.stringify({
      title: "Restored Title",
      subtitle: "Restored Subtitle",
      savedAt: new Date().toISOString()
    })

    // Reconnect controller to trigger restore
    application.stop()
    document.body.innerHTML = buildHTML()
    application = Application.start()
    application.register("auto-save-post", AutoSavePostController)

    await new Promise(r => setTimeout(r, 50))

    const titleInput = document.querySelector("[data-auto-save-post-target='title']")
    const subtitleInput = document.querySelector("[data-auto-save-post-target='subtitle']")
    expect(titleInput.value).toBe("Restored Title")
    expect(subtitleInput.value).toBe("Restored Subtitle")
  })

  it("does not restore expired localStorage data", async () => {
    vi.useRealTimers()
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString()
    store[STORAGE_KEY] = JSON.stringify({
      title: "Old Title",
      savedAt: twoDaysAgo
    })

    application.stop()
    document.body.innerHTML = buildHTML()
    application = Application.start()
    application.register("auto-save-post", AutoSavePostController)

    await new Promise(r => setTimeout(r, 50))

    const titleInput = document.querySelector("[data-auto-save-post-target='title']")
    expect(titleInput.value).toBe("")
    expect(localStorageMock.removeItem).toHaveBeenCalledWith(STORAGE_KEY)
  })

  it("fires beforeunload when dirty", () => {
    const titleInput = document.querySelector("[data-auto-save-post-target='title']")
    titleInput.value = "Changed"
    titleInput.dispatchEvent(new Event("input", { bubbles: true }))

    const event = new Event("beforeunload")
    Object.defineProperty(event, "returnValue", { writable: true, value: "" })
    event.preventDefault = vi.fn()
    window.dispatchEvent(event)

    expect(event.preventDefault).toHaveBeenCalled()
  })

  it("clears localStorage on form submit", () => {
    store[STORAGE_KEY] = JSON.stringify({ title: "Draft" })

    const form = document.querySelector("form")
    form.dispatchEvent(new Event("submit", { bubbles: true }))

    expect(localStorageMock.removeItem).toHaveBeenCalledWith(STORAGE_KEY)
  })

  it("auto-saves on fetch and updates image upload data attrs", async () => {
    vi.useRealTimers()

    const mockResponse = {
      id: 99,
      edit_url: "/admin/posts/99/edit",
      upload_url: "/admin/posts/99/upload_media",
      status_url: "/admin/posts/99/media_status/MEDIA_ID"
    }

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockResponse)
    })

    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector("[data-controller='auto-save-post']"),
      "auto-save-post"
    )

    const result = await controller.autoSave()

    expect(result).toBe(true)
    expect(controller.state).toBe("saved")

    const imageUpload = document.querySelector("[data-auto-save-post-target='imageUpload']")
    expect(imageUpload.getAttribute("data-image-upload-url-value")).toBe("/admin/posts/99/upload_media")
    expect(imageUpload.getAttribute("data-image-upload-post-id-value")).toBe("99")
  })

  it("handles auto-save 422 error gracefully", async () => {
    vi.useRealTimers()

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: () => Promise.resolve({ errors: ["Title is too long"] })
    })

    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector("[data-controller='auto-save-post']"),
      "auto-save-post"
    )

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const result = await controller.autoSave()

    expect(result).toBe(false)
    expect(controller.state).toBe("unsaved")
    consoleSpy.mockRestore()
  })

  it("handles auto-save network error gracefully", async () => {
    vi.useRealTimers()

    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network error"))

    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector("[data-controller='auto-save-post']"),
      "auto-save-post"
    )

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const result = await controller.autoSave()

    expect(result).toBe(false)
    expect(controller.state).toBe("unsaved")
    consoleSpy.mockRestore()
  })

  it("disables submit during save", async () => {
    vi.useRealTimers()

    let resolveResponse
    globalThis.fetch = vi.fn().mockReturnValue(new Promise(r => { resolveResponse = r }))

    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector("[data-controller='auto-save-post']"),
      "auto-save-post"
    )

    const submitBtn = document.querySelector("[data-auto-save-post-target='submit']")

    const savePromise = controller.autoSave()
    expect(submitBtn.disabled).toBe(true)

    resolveResponse({
      ok: true,
      json: () => Promise.resolve({ id: 1, edit_url: "/edit", upload_url: "/upload" })
    })

    await savePromise
    expect(submitBtn.disabled).toBe(false)
  })
})
