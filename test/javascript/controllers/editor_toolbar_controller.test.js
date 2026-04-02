import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { Application } from "@hotwired/stimulus"
import EditorToolbarController from "controllers/editor_toolbar_controller"

// Mock localStorage (jsdom's implementation is incomplete)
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

describe("EditorToolbarController", () => {
  let application

  function buildHTML({ outlineOnly = false, hasTabs = false } = {}) {
    const tabsHTML = hasTabs ? `
      <div class="preview-tabs">
        <button type="button" class="preview-tab active" data-action="click->editor-toolbar#switchPreviewTab" data-editor-toolbar-tab-param="preview">Preview</button>
        <button type="button" class="preview-tab" data-action="click->editor-toolbar#switchPreviewTab" data-editor-toolbar-tab-param="outline">Outline</button>
      </div>
      <div class="preview-tab-content active" data-editor-toolbar-target="previewTabContent" data-tab="preview">
        <iframe data-editor-toolbar-target="previewFrame" sandbox="allow-same-origin"></iframe>
      </div>
      <div class="preview-tab-content" data-editor-toolbar-target="previewTabContent" data-tab="outline">
        <div>Outline content</div>
      </div>
    ` : `
      <iframe data-editor-toolbar-target="previewFrame" sandbox="allow-same-origin"></iframe>
    `

    return `
      <div data-controller="editor-toolbar"
           data-editor-toolbar-preview-url-value="/admin/posts/1/preview"
           data-editor-toolbar-post-id-value="1"
           data-editor-toolbar-outline-only-value="${outlineOnly}">
        <span data-editor-toolbar-target="dirtyDot" class="dirty-dot"></span>
        <button data-editor-toolbar-target="saveBtn" data-action="click->editor-toolbar#save">
          <span class="btn-label">Save</span>
        </button>
        <button data-editor-toolbar-target="previewToggle" data-action="click->editor-toolbar#togglePreview">Preview</button>
        <div class="editor-layout-wrap" data-editor-toolbar-target="layoutWrap">
          <div class="editor-pane" data-editor-toolbar-target="editorPane">
            <form id="post-form" action="/admin/posts/1" method="post">
              <input name="post[title]" value="Test Title">
              <textarea name="post[subtitle]">Test Subtitle</textarea>
              <textarea name="post[structured_content][tldr]">Test TLDR</textarea>
              <textarea name="post[structured_content][body]">Test Body</textarea>
            </form>
          </div>
          <div class="preview-pane" data-editor-toolbar-target="previewPane">
            ${tabsHTML}
          </div>
        </div>
        <div class="preview-overlay" data-editor-toolbar-target="mobileOverlay">
          <iframe data-editor-toolbar-target="mobilePreviewFrame" sandbox="allow-same-origin"></iframe>
        </div>
      </div>
    `
  }

  beforeEach(() => {
    resetStore()
  })

  afterEach(() => {
    if (application) application.stop()
    document.body.innerHTML = ""
    resetStore()
  })

  async function setupController(options = {}) {
    document.body.innerHTML = buildHTML(options)
    application = Application.start()
    application.register("editor-toolbar", EditorToolbarController)
    // Wait for Stimulus to connect
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  // ─── Tab Switching ───

  describe("tab switching", () => {
    it("toggles active class and content visibility", async () => {
      await setupController({ hasTabs: true })

      const previewTab = document.querySelector('[data-editor-toolbar-tab-param="preview"]')
      const outlineTab = document.querySelector('[data-editor-toolbar-tab-param="outline"]')
      const previewContent = document.querySelector('[data-tab="preview"]')
      const outlineContent = document.querySelector('[data-tab="outline"]')

      // Initially preview tab is active
      expect(previewTab.classList.contains("active")).toBe(true)
      expect(outlineTab.classList.contains("active")).toBe(false)
      expect(previewContent.classList.contains("active")).toBe(true)
      expect(outlineContent.classList.contains("active")).toBe(false)

      // Click outline tab
      outlineTab.click()
      await new Promise(resolve => setTimeout(resolve, 10))

      expect(previewTab.classList.contains("active")).toBe(false)
      expect(outlineTab.classList.contains("active")).toBe(true)
      expect(previewContent.classList.contains("active")).toBe(false)
      expect(outlineContent.classList.contains("active")).toBe(true)
    })

    it("persists tab state to localStorage", async () => {
      await setupController({ hasTabs: true })

      const outlineTab = document.querySelector('[data-editor-toolbar-tab-param="outline"]')
      outlineTab.click()
      await new Promise(resolve => setTimeout(resolve, 10))

      expect(localStorageMock.setItem).toHaveBeenCalledWith("editor-preview-tab-1", "outline")
    })

    it("restores tab state from localStorage", async () => {
      store["editor-preview-tab-1"] = "outline"
      await setupController({ hasTabs: true })

      const previewTab = document.querySelector('[data-editor-toolbar-tab-param="preview"]')
      const outlineTab = document.querySelector('[data-editor-toolbar-tab-param="outline"]')

      expect(outlineTab.classList.contains("active")).toBe(true)
      expect(previewTab.classList.contains("active")).toBe(false)
    })
  })

  // ─── localStorage Backup ───

  describe("localStorage backup", () => {
    it("saves draft to localStorage on input after debounce", async () => {
      await setupController()

      // Simulate input
      const titleInput = document.querySelector('[name="post[title]"]')
      titleInput.value = "Updated Title"
      titleInput.dispatchEvent(new Event("input", { bubbles: true }))

      // Wait for debounce (1500ms)
      await new Promise(resolve => setTimeout(resolve, 1700))

      expect(localStorageMock.setItem).toHaveBeenCalled()
      const calls = localStorageMock.setItem.mock.calls
      const draftCall = calls.find(c => c[0] === "editor_draft_1")
      expect(draftCall).toBeTruthy()

      const stored = JSON.parse(draftCall[1])
      expect(stored.title).toBe("Updated Title")
      expect(stored.timestamp).toBeGreaterThan(0)
    })

    it("shows recovery banner when backup exists and form is empty", async () => {
      // Pre-seed localStorage with a draft
      store["editor_draft_1"] = JSON.stringify({
        title: "Recovered Title",
        subtitle: "Recovered Subtitle",
        tldr: "Recovered TLDR",
        body: "Recovered Body Content That Is Longer",
        timestamp: Date.now()
      })

      // Setup with empty form values
      document.body.innerHTML = `
        <div data-controller="editor-toolbar"
             data-editor-toolbar-preview-url-value="/admin/posts/1/preview"
             data-editor-toolbar-post-id-value="1"
             data-editor-toolbar-outline-only-value="false">
          <span data-editor-toolbar-target="dirtyDot" class="dirty-dot"></span>
          <button data-editor-toolbar-target="saveBtn"><span class="btn-label">Save</span></button>
          <button data-editor-toolbar-target="previewToggle">Preview</button>
          <div class="editor-layout-wrap" data-editor-toolbar-target="layoutWrap">
            <div class="editor-pane" data-editor-toolbar-target="editorPane">
              <form id="post-form" action="/admin/posts/1" method="post">
                <input name="post[title]" value="">
                <textarea name="post[subtitle]"></textarea>
                <textarea name="post[structured_content][tldr]"></textarea>
                <textarea name="post[structured_content][body]"></textarea>
              </form>
            </div>
            <div class="preview-pane" data-editor-toolbar-target="previewPane">
              <iframe data-editor-toolbar-target="previewFrame"></iframe>
            </div>
          </div>
          <div class="preview-overlay" data-editor-toolbar-target="mobileOverlay">
            <iframe data-editor-toolbar-target="mobilePreviewFrame"></iframe>
          </div>
        </div>
      `
      application = Application.start()
      application.register("editor-toolbar", EditorToolbarController)

      // Wait for Stimulus to connect and show banner
      await new Promise(resolve => setTimeout(resolve, 100))

      const banner = Array.from(document.querySelectorAll('div')).find(
        el => el.textContent.includes('Unsaved draft found')
      )
      expect(banner).toBeTruthy()
    })

    it("clears localStorage after successful save", async () => {
      await setupController()

      // Save a draft to localStorage
      store["editor_draft_1"] = JSON.stringify({
        title: "Test",
        subtitle: "",
        tldr: "",
        body: "",
        timestamp: Date.now()
      })

      // Mock fetch for save (use global mock — don't replace globalThis.fetch)
      vi.mocked(global.fetch).mockResolvedValue({
        ok: true,
        redirected: false,
        json: () => Promise.resolve({ lock_version: 1 })
      })

      // Trigger save
      const saveBtn = document.querySelector('[data-editor-toolbar-target="saveBtn"]')
      saveBtn.click()

      // Wait for async save
      await new Promise(resolve => setTimeout(resolve, 200))

      expect(localStorageMock.removeItem).toHaveBeenCalledWith("editor_draft_1")
    })
  })

  // ─── lock_version update after save ───

  describe("lock_version update after save", () => {
    function buildHTMLWithLockVersion(lockVersion = 5) {
      return `
        <div data-controller="editor-toolbar"
             data-editor-toolbar-preview-url-value="/admin/posts/1/preview"
             data-editor-toolbar-post-id-value="1"
             data-editor-toolbar-outline-only-value="false">
          <span data-editor-toolbar-target="dirtyDot" class="dirty-dot"></span>
          <button data-editor-toolbar-target="saveBtn" data-action="click->editor-toolbar#save">
            <span class="btn-label">Save</span>
          </button>
          <button data-editor-toolbar-target="previewToggle" data-action="click->editor-toolbar#togglePreview">Preview</button>
          <div class="editor-layout-wrap" data-editor-toolbar-target="layoutWrap">
            <div class="editor-pane" data-editor-toolbar-target="editorPane">
              <form id="post-form" action="/admin/posts/1" method="post">
                <input type="hidden" name="post[lock_version]" value="${lockVersion}">
                <input name="post[title]" value="Test Title">
                <textarea name="post[structured_content][body]">Test Body</textarea>
              </form>
            </div>
            <div class="preview-pane" data-editor-toolbar-target="previewPane">
              <iframe data-editor-toolbar-target="previewFrame" sandbox="allow-same-origin"></iframe>
            </div>
          </div>
          <div class="preview-overlay" data-editor-toolbar-target="mobileOverlay">
            <iframe data-editor-toolbar-target="mobilePreviewFrame" sandbox="allow-same-origin"></iframe>
          </div>
        </div>
      `
    }

    it("updates lock_version hidden field from JSON response after save", async () => {
      document.body.innerHTML = buildHTMLWithLockVersion(5)
      application = Application.start()
      application.register("editor-toolbar", EditorToolbarController)
      await new Promise(resolve => setTimeout(resolve, 20))

      // Mock fetch to return updated lock_version
      vi.mocked(global.fetch).mockResolvedValue({
        ok: true,
        redirected: false,
        json: () => Promise.resolve({ lock_version: 6 })
      })

      const saveBtn = document.querySelector('[data-editor-toolbar-target="saveBtn"]')
      saveBtn.click()
      await new Promise(resolve => setTimeout(resolve, 200))

      const lockField = document.querySelector('[name="post[lock_version]"]')
      expect(lockField.value).toBe("6")
    })

    it("keeps lock_version unchanged when response has no JSON", async () => {
      document.body.innerHTML = buildHTMLWithLockVersion(5)
      application = Application.start()
      application.register("editor-toolbar", EditorToolbarController)
      await new Promise(resolve => setTimeout(resolve, 20))

      // Mock fetch with non-JSON response (e.g. redirect)
      vi.mocked(global.fetch).mockResolvedValue({
        ok: true,
        redirected: true,
        json: () => Promise.reject(new Error("not JSON"))
      })

      const saveBtn = document.querySelector('[data-editor-toolbar-target="saveBtn"]')
      saveBtn.click()
      await new Promise(resolve => setTimeout(resolve, 200))

      const lockField = document.querySelector('[name="post[lock_version]"]')
      expect(lockField.value).toBe("5")
    })
  })
})
