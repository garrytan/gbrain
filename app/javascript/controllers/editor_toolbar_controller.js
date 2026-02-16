import { Controller } from "@hotwired/stimulus"

// Editor toolbar controller — manages save, preview toggle, dirty tracking
// for the post editor layout.
//
// Targets:
//   saveBtn        - Save button in top bar
//   dirtyDot       - Unsaved changes indicator dot
//   previewToggle  - Preview toggle button
//   layoutWrap     - Grid wrapper for split pane
//   previewPane    - Desktop preview pane
//   previewFrame   - Desktop preview iframe
//   mobileOverlay  - Mobile full-screen preview overlay
//   mobilePreviewFrame - Mobile preview iframe
//   editorPane     - Editor pane (for form detection)
//
// Values:
//   previewUrl - URL for the preview endpoint
//   postId     - Post ID

export default class extends Controller {
  static targets = [
    "saveBtn", "dirtyDot", "previewToggle",
    "layoutWrap", "previewPane", "previewFrame",
    "mobileOverlay", "mobilePreviewFrame", "editorPane"
  ]
  static values = { previewUrl: String, postId: Number }

  connect() {
    this._dirty = false
    this._saving = false

    // Keyboard shortcut: Cmd+S / Ctrl+S
    this._keyHandler = this._handleKeydown.bind(this)
    document.addEventListener("keydown", this._keyHandler)

    // Track form changes for dirty state
    this._inputHandler = this._markDirty.bind(this)
    const form = this._form()
    if (form) {
      form.addEventListener("input", this._inputHandler)
      form.addEventListener("change", this._inputHandler)
    }

    // Warn on navigate away with unsaved changes
    this._beforeUnloadHandler = (e) => {
      if (this._dirty) {
        e.preventDefault()
        e.returnValue = ""
      }
    }
    window.addEventListener("beforeunload", this._beforeUnloadHandler)

    // Restore preview state from localStorage
    this._restorePreviewState()
  }

  disconnect() {
    document.removeEventListener("keydown", this._keyHandler)
    window.removeEventListener("beforeunload", this._beforeUnloadHandler)
    const form = this._form()
    if (form) {
      form.removeEventListener("input", this._inputHandler)
      form.removeEventListener("change", this._inputHandler)
    }
  }

  // ─── Save (AJAX) ───

  async save(event) {
    if (event) event.preventDefault()
    if (this._saving) return

    const form = this._form()
    if (!form) return

    this._saving = true
    this.saveBtnTarget.disabled = true
    this.saveBtnTarget.textContent = "Saving..."

    try {
      const formData = new FormData(form)
      const response = await fetch(form.action, {
        method: form.method === "get" ? "GET" : "POST",
        body: formData,
        headers: {
          "Accept": "text/html",
          "X-Requested-With": "XMLHttpRequest",
        },
      })

      if (response.ok || response.redirected) {
        this._clearDirty()
        this._showToast("Saved")
        this._refreshPreview()
      } else {
        this._showToast("Save failed", true)
      }
    } catch (e) {
      this._showToast("Save failed: " + e.message, true)
    } finally {
      this._saving = false
      this.saveBtnTarget.disabled = false
      this.saveBtnTarget.innerHTML = `<svg style="width: 14px; height: 14px;" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg> Save`
    }
  }

  // ─── Preview Toggle ───

  togglePreview(event) {
    if (event) event.preventDefault()

    // Mobile: open overlay
    if (window.innerWidth < 768) {
      this._openMobilePreview()
      return
    }

    // Desktop: toggle split pane
    const wrap = this.layoutWrapTarget
    const isActive = wrap.classList.toggle("preview-active")
    this.previewToggleTarget.classList.toggle("active", isActive)

    if (isActive) {
      this._loadPreview(this.previewFrameTarget)
    }

    localStorage.setItem("editor-preview-open", isActive ? "1" : "0")
  }

  closeMobilePreview(event) {
    if (event) event.preventDefault()
    this.mobileOverlayTarget.classList.remove("active")
  }

  // ─── Private ───

  _handleKeydown(e) {
    if ((e.metaKey || e.ctrlKey) && e.key === "s") {
      e.preventDefault()
      this.save()
    }
  }

  _form() {
    return this.editorPaneTarget?.querySelector("form#post-form")
  }

  _markDirty() {
    if (!this._dirty) {
      this._dirty = true
      this.dirtyDotTarget.classList.add("visible")
    }
  }

  _clearDirty() {
    this._dirty = false
    this.dirtyDotTarget.classList.remove("visible")
  }

  _restorePreviewState() {
    if (window.innerWidth >= 768 && localStorage.getItem("editor-preview-open") === "1") {
      this.layoutWrapTarget.classList.add("preview-active")
      this.previewToggleTarget.classList.add("active")
      this._loadPreview(this.previewFrameTarget)
    }
  }

  _loadPreview(iframe) {
    if (this.previewUrlValue && iframe) {
      iframe.src = this.previewUrlValue
    }
  }

  _refreshPreview() {
    // Desktop
    if (this.layoutWrapTarget.classList.contains("preview-active") && this.previewFrameTarget) {
      this.previewFrameTarget.src = this.previewUrlValue
    }
    // Mobile overlay (if visible)
    if (this.mobileOverlayTarget.classList.contains("active") && this.mobilePreviewFrameTarget) {
      this.mobilePreviewFrameTarget.src = this.previewUrlValue
    }
  }

  _openMobilePreview() {
    this.mobileOverlayTarget.classList.add("active")
    this._loadPreview(this.mobilePreviewFrameTarget)
  }

  _showToast(message, isError = false) {
    const toast = document.createElement("div")
    toast.className = `editor-toast ${isError ? "error" : "success"}`
    toast.textContent = message
    document.body.appendChild(toast)
    setTimeout(() => {
      toast.style.opacity = "0"
      setTimeout(() => toast.remove(), 300)
    }, 2000)
  }
}
