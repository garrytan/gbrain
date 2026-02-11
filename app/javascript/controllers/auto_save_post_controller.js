import { Controller } from "@hotwired/stimulus"

// Auto-saves draft post on first image upload so images can be attached
// before the user submits the full form. Also provides localStorage backup
// and beforeunload protection.
//
// State machine:
//   UNSAVED ──[file drop]──► SAVING ──[success]──► SAVED
//      │                       │                      │
//      │                    [error]                    │
//      │                       │                      │
//      │                       ▼                      │
//      │                     ERROR                    │
//      │                 (revert to UNSAVED)           │
//      │                                              │
//      └──[Submit]──► POST /admin/posts     [Submit]──► PATCH /admin/posts/:id
//
// localStorage: debounced backup on input (2s), restore on connect, clear on save
// beforeunload: prompt when form dirty + not submitting

const STORAGE_KEY = "admin_new_post_draft"
const DEBOUNCE_MS = 2000

export default class extends Controller {
  static targets = ["form", "title", "subtitle", "submit", "imageUpload"]
  static values = { createUrl: String, postId: Number }

  connect() {
    this.state = this.postIdValue ? "saved" : "unsaved"
    this.dirty = false
    this.submitting = false
    this.debounceTimer = null

    this.restoreFromLocalStorage()

    // Track input changes for dirty detection + localStorage
    this.formTarget.addEventListener("input", this.handleInput.bind(this))

    // Listen for image-upload needing a save
    if (this.hasImageUploadTarget) {
      this.imageUploadTarget.addEventListener("image-upload:needsSave", () => this.autoSave())
    }

    // beforeunload
    this.beforeUnloadHandler = this.confirmLeave.bind(this)
    window.addEventListener("beforeunload", this.beforeUnloadHandler)
  }

  disconnect() {
    window.removeEventListener("beforeunload", this.beforeUnloadHandler)
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
  }

  handleInput() {
    this.dirty = true
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => this.saveToLocalStorage(), DEBOUNCE_MS)
  }

  confirmLeave(event) {
    if (this.dirty && !this.submitting) {
      event.preventDefault()
      event.returnValue = ""
    }
  }

  // Called by image_upload_controller (via dispatch) before uploading.
  // Ensures the post exists so the upload has a post_id target.
  async ensureSaved() {
    if (this.state === "saved") return true
    if (this.state === "saving") {
      // Wait for in-flight save
      return new Promise(resolve => {
        const check = setInterval(() => {
          if (this.state !== "saving") {
            clearInterval(check)
            resolve(this.state === "saved")
          }
        }, 100)
      })
    }
    return this.autoSave()
  }

  async autoSave() {
    this.state = "saving"
    this.disableSubmit(true)

    const title = this.hasTitleTarget ? this.titleTarget.value : ""
    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content

    try {
      const response = await fetch(this.createUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": csrfToken
        },
        body: JSON.stringify({
          post: { title: title || "Untitled Draft", visibility: "public", status: "draft" }
        })
      })

      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.errors?.join(", ") || `Server error ${response.status}`)
      }

      const data = await response.json()
      this.postIdValue = data.id

      // Update image_upload_controller's data attributes
      if (this.hasImageUploadTarget) {
        const el = this.imageUploadTarget
        el.setAttribute("data-image-upload-url-value", data.upload_url)
        el.setAttribute("data-image-upload-post-id-value", data.id)
        if (data.status_url) {
          el.setAttribute("data-image-upload-status-url-value", data.status_url)
        }
      }

      // Switch form to PATCH for subsequent submits
      this.formTarget.action = data.edit_url || this.formTarget.action
      let methodInput = this.formTarget.querySelector('input[name="_method"]')
      if (!methodInput) {
        methodInput = document.createElement("input")
        methodInput.type = "hidden"
        methodInput.name = "_method"
        this.formTarget.prepend(methodInput)
      }
      methodInput.value = "patch"

      this.state = "saved"
      this.disableSubmit(false)
      this.clearLocalStorage()
      return true
    } catch (error) {
      console.error("[auto-save-post] Save failed:", error.message)
      this.state = "unsaved"
      this.disableSubmit(false)
      return false
    }
  }

  // Called when user submits the form
  formSubmit() {
    this.submitting = true
    this.clearLocalStorage()
  }

  disableSubmit(disabled) {
    if (this.hasSubmitTarget) {
      this.submitTarget.disabled = disabled
    }
  }

  // ── localStorage backup ──

  saveToLocalStorage() {
    try {
      const data = {
        title: this.hasTitleTarget ? this.titleTarget.value : "",
        subtitle: this.hasSubtitleTarget ? this.subtitleTarget.value : "",
        savedAt: new Date().toISOString()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
    } catch { /* quota exceeded or private mode */ }
  }

  restoreFromLocalStorage() {
    if (this.postIdValue) return // Already have a saved post
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (!raw) return
      const data = JSON.parse(raw)
      // Only restore if saved within the last 24 hours
      if (data.savedAt && (Date.now() - new Date(data.savedAt)) > 86400000) {
        localStorage.removeItem(STORAGE_KEY)
        return
      }
      if (data.title && this.hasTitleTarget && !this.titleTarget.value) {
        this.titleTarget.value = data.title
      }
      if (data.subtitle && this.hasSubtitleTarget && !this.subtitleTarget.value) {
        this.subtitleTarget.value = data.subtitle
      }
      if (data.title || data.subtitle) this.dirty = true
    } catch { /* corrupt data */ }
  }

  clearLocalStorage() {
    try { localStorage.removeItem(STORAGE_KEY) } catch {}
  }
}
