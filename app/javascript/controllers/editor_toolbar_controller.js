import { Controller } from "@hotwired/stimulus"

// Editor toolbar controller — manages save, preview toggle, dirty tracking,
// live preview (debounced auto-save + iframe refresh with scroll preservation),
// preview tab switching (Preview / Outline), and localStorage draft backup.
//
// Targets:
//   saveBtn        - Save button in top bar
//   dirtyDot       - Unsaved changes indicator dot
//   previewToggle  - Preview toggle button
//   layoutWrap     - Grid wrapper for split pane
//   previewPane    - Desktop preview pane
//   previewFrame   - Desktop preview iframe
//   previewTabContent - Tab content containers (preview + outline)
//   mobileOverlay  - Mobile full-screen preview overlay
//   mobilePreviewFrame - Mobile preview iframe
//   editorPane     - Editor pane (for form detection)
//
// Values:
//   previewUrl  - URL for the preview endpoint
//   postId      - Post ID
//   outlineOnly - Whether this is an outline-only post

export default class extends Controller {
  static targets = [
    "saveBtn", "dirtyDot", "previewToggle",
    "layoutWrap", "previewPane", "previewFrame", "previewTabContent",
    "mobileOverlay", "mobilePreviewFrame", "editorPane"
  ]
  static values = { previewUrl: String, postId: Number, outlineOnly: Boolean }

  connect() {
    this._dirty = false
    this._saving = false
    this._debounceTimer = null
    this._localStorageTimer = null
    this._previewScrollY = 0
    this._scrollSyncHandler = null
    this._scrollSyncRAF = null

    // Keyboard shortcut: Cmd+S / Ctrl+S
    this._keyHandler = this._handleKeydown.bind(this)
    document.addEventListener("keydown", this._keyHandler)

    // iOS Safari: `click` events are unreliable after keyboard dismiss or DOM mutations.
    // `pointerdown` fires immediately on finger contact — before iOS can steal the event.
    // Only handles touch interactions (pointerType === 'touch') so desktop clicks are unaffected.
    this._pointerSaveHandler = (e) => {
      if (e.pointerType === "touch") {
        e.preventDefault()
        this.save()
      }
    }
    if (this.hasSaveBtnTarget) {
      this.saveBtnTarget.addEventListener("pointerdown", this._pointerSaveHandler)
    }

    // Track form changes for dirty state + debounced auto-save
    // Listen on editor pane (not just form) because Title/Subtitle are outside the form tag
    this._inputHandler = this._onInput.bind(this)
    const pane = this.editorPaneTarget
    if (pane) {
      pane.addEventListener("input", this._inputHandler)
      pane.addEventListener("change", this._inputHandler)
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

    // Restore localStorage draft backup
    this._restoreFromLocalStorage()
  }

  disconnect() {
    document.removeEventListener("keydown", this._keyHandler)
    window.removeEventListener("beforeunload", this._beforeUnloadHandler)
    if (this._debounceTimer) clearTimeout(this._debounceTimer)
    if (this._localStorageTimer) clearTimeout(this._localStorageTimer)
    this._stopScrollSync()
    if (this.hasSaveBtnTarget) {
      this.saveBtnTarget.removeEventListener("pointerdown", this._pointerSaveHandler)
    }
    const pane = this.editorPaneTarget
    if (pane) {
      pane.removeEventListener("input", this._inputHandler)
      pane.removeEventListener("change", this._inputHandler)
    }
  }

  // ─── Save (AJAX) ───

  async save(event) {
    if (event) event.preventDefault()

    // If already saving, show feedback instead of silently ignoring the tap
    if (this._saving) {
      this._showToast("Saving...")
      return
    }

    const form = this._form()
    if (!form) {
      this._showToast("Save failed: form not found", true)
      console.error("[editor-toolbar] form#post-form not found in editorPane")
      return
    }

    this._saving = true
    this.saveBtnTarget.disabled = true
    const label = this.saveBtnTarget.querySelector('.btn-label')
    if (label) label.textContent = "Saving..."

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
        // Update lock_version so the next save doesn't hit StaleObjectError
        try {
          const data = await response.json()
          if (data.lock_version !== undefined) {
            const field = form.querySelector('[name="post[lock_version]"]')
            if (field) field.value = data.lock_version
          }
        } catch (_) {
          // Non-JSON response (e.g. redirect) — lock_version stays as-is
        }
        this._clearDirty()
        this._showToast("Saved")
        this._refreshPreview()
        this._clearLocalStorage()
      } else {
        this._showToast("Save failed", true)
      }
    } catch (e) {
      this._showToast("Save failed: " + e.message, true)
    } finally {
      this._saving = false
      this.saveBtnTarget.disabled = false
      const lbl = this.saveBtnTarget.querySelector('.btn-label')
      if (lbl) lbl.textContent = "Save"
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
      this._startScrollSync()
    } else {
      this._stopScrollSync()
    }

    localStorage.setItem("editor-preview-open", isActive ? "1" : "0")
  }

  closeMobilePreview(event) {
    if (event) event.preventDefault()
    this.mobileOverlayTarget.classList.remove("active")
  }

  // ─── Preview Tab Switching ───

  switchPreviewTab(event) {
    const tab = event.params.tab
    if (!tab) return

    // Update tab buttons
    this.element.querySelectorAll('.preview-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.editorToolbarTabParam === tab)
    })

    // Update tab content
    this.previewTabContentTargets.forEach(content => {
      content.classList.toggle('active', content.dataset.tab === tab)
    })

    // Persist tab state
    if (this.postIdValue) {
      try {
        localStorage.setItem(`editor-preview-tab-${this.postIdValue}`, tab)
      } catch (_) {}
    }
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

  _onInput() {
    this._markDirty()
    this._scheduleAutoSave()
    this._scheduleLocalStorageSave()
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

  _scheduleAutoSave() {
    if (!this._isPreviewVisible()) return
    if (this._debounceTimer) clearTimeout(this._debounceTimer)
    this._debounceTimer = setTimeout(() => {
      if (this._dirty && !this._saving) this.save()
    }, 1500)
  }

  _isPreviewVisible() {
    return (
      this.layoutWrapTarget.classList.contains("preview-active") ||
      this.mobileOverlayTarget.classList.contains("active")
    )
  }

  _restorePreviewState() {
    const shouldOpen = window.innerWidth >= 768 && (
      localStorage.getItem("editor-preview-open") === "1" ||
      this.outlineOnlyValue
    )

    if (shouldOpen && this.hasPreviewToggleTarget) {
      this.layoutWrapTarget.classList.add("preview-active")
      this.previewToggleTarget.classList.add("active")
      this._loadPreview(this.previewFrameTarget)
      this._startScrollSync()
    }

    // Restore active tab (or default to outline for outline-only posts)
    if (this.hasPreviewTabContentTarget) {
      const savedTab = this.postIdValue
        ? localStorage.getItem(`editor-preview-tab-${this.postIdValue}`)
        : null
      const defaultTab = this.outlineOnlyValue ? "outline" : "preview"
      const activeTab = savedTab || defaultTab

      this.element.querySelectorAll('.preview-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.editorToolbarTabParam === activeTab)
      })
      this.previewTabContentTargets.forEach(content => {
        content.classList.toggle('active', content.dataset.tab === activeTab)
      })
    }
  }

  _loadPreview(iframe) {
    if (this.previewUrlValue && iframe) {
      iframe.src = this.previewUrlValue
    }
  }

  _capturePreviewScroll(iframe) {
    try {
      const doc = iframe.contentDocument || iframe.contentWindow?.document
      if (doc) {
        this._previewScrollY = doc.documentElement.scrollTop || doc.body.scrollTop || 0
      }
    } catch (_) {
      // cross-origin — can't access, leave at 0
    }
  }

  _restorePreviewScroll(iframe) {
    const scrollY = this._previewScrollY
    if (!scrollY) return

    const restore = () => {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document
        if (doc) {
          doc.documentElement.scrollTop = scrollY
          doc.body.scrollTop = scrollY
        }
      } catch (_) {}
    }

    // Restore once on load, then again after a short delay for late-loading content (embeds, images)
    iframe.addEventListener("load", () => {
      restore()
      setTimeout(restore, 300)
    }, { once: true })
  }

  _refreshPreview() {
    // Desktop
    if (this.layoutWrapTarget.classList.contains("preview-active") && this.previewFrameTarget) {
      this._capturePreviewScroll(this.previewFrameTarget)
      this._restorePreviewScroll(this.previewFrameTarget)
      this.previewFrameTarget.src = this.previewUrlValue
    }
    // Mobile overlay (if visible)
    if (this.mobileOverlayTarget.classList.contains("active") && this.mobilePreviewFrameTarget) {
      this._capturePreviewScroll(this.mobilePreviewFrameTarget)
      this._restorePreviewScroll(this.mobilePreviewFrameTarget)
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

  // ─── localStorage Draft Backup ───

  _storageKey() {
    return `editor_draft_${this.postIdValue}`
  }

  _scheduleLocalStorageSave() {
    if (this._localStorageTimer) clearTimeout(this._localStorageTimer)
    this._localStorageTimer = setTimeout(() => {
      this._saveToLocalStorage()
    }, 1500)
  }

  _saveToLocalStorage() {
    if (!this.postIdValue) return
    const form = this._form()
    if (!form) return

    try {
      const data = {
        title: form.querySelector('[name="post[title]"]')?.value || "",
        subtitle: form.querySelector('[name="post[subtitle]"]')?.value || "",
        tldr: form.querySelector('[name="post[structured_content][tldr]"]')?.value || "",
        body: form.querySelector('[name="post[structured_content][body]"]')?.value || "",
        timestamp: Date.now()
      }
      localStorage.setItem(this._storageKey(), JSON.stringify(data))
    } catch (_) {
      // quota exceeded or private mode — silently continue
    }
  }

  _restoreFromLocalStorage() {
    if (!this.postIdValue) return

    try {
      const raw = localStorage.getItem(this._storageKey())
      if (!raw) return

      const data = JSON.parse(raw)

      // 24-hour expiry
      if (Date.now() - data.timestamp > 24 * 60 * 60 * 1000) {
        this._clearLocalStorage()
        return
      }

      // Only show recovery if there's actual content to restore
      const hasContent = data.title || data.subtitle || data.tldr || data.body
      if (!hasContent) return

      // Check if current form already has content (server-rendered)
      const form = this._form()
      if (!form) return

      const currentBody = form.querySelector('[name="post[structured_content][body]"]')?.value || ""
      const currentTitle = form.querySelector('[name="post[title]"]')?.value || ""

      // Only offer recovery if the form is emptier than the backup
      if (currentBody.length >= data.body.length && currentTitle.length >= data.title.length) {
        this._clearLocalStorage()
        return
      }

      // Show recovery banner
      const banner = document.createElement("div")
      banner.style.cssText = "position:fixed;bottom:60px;right:20px;z-index:9999;background:var(--earth-dark,#2F2C27);color:white;padding:10px 16px;border-radius:6px;font-size:13px;font-family:'Source Sans 3',sans-serif;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,0.2);transition:opacity 0.3s;"
      banner.textContent = "Unsaved draft found — click to restore"
      banner.addEventListener("click", () => {
        if (data.title) {
          const el = form.querySelector('[name="post[title]"]')
          if (el) el.value = data.title
        }
        if (data.subtitle) {
          const el = form.querySelector('[name="post[subtitle]"]')
          if (el) el.value = data.subtitle
        }
        if (data.tldr) {
          const el = form.querySelector('[name="post[structured_content][tldr]"]')
          if (el) el.value = data.tldr
        }
        if (data.body) {
          const el = form.querySelector('[name="post[structured_content][body]"]')
          if (el) el.value = data.body
        }
        this._markDirty()
        banner.remove()
        this._showToast("Draft restored")
      })
      document.body.appendChild(banner)

      // Auto-dismiss after 10s
      setTimeout(() => {
        banner.style.opacity = "0"
        setTimeout(() => banner.remove(), 300)
      }, 10000)
    } catch (_) {
      // Corrupt JSON or other error — remove and continue
      this._clearLocalStorage()
    }
  }

  _clearLocalStorage() {
    if (!this.postIdValue) return
    try {
      localStorage.removeItem(this._storageKey())
    } catch (_) {}
  }

  // ─── Scroll Sync (editor → preview, proportional) ───

  _startScrollSync() {
    if (!this._isPreviewVisible()) return
    this._stopScrollSync()

    this._scrollSyncHandler = () => {
      if (this._scrollSyncRAF) return
      this._scrollSyncRAF = requestAnimationFrame(() => {
        this._syncPreviewScroll()
        this._scrollSyncRAF = null
      })
    }
    this.editorPaneTarget.addEventListener("scroll", this._scrollSyncHandler, { passive: true })
  }

  _stopScrollSync() {
    if (this._scrollSyncHandler) {
      this.editorPaneTarget.removeEventListener("scroll", this._scrollSyncHandler)
      this._scrollSyncHandler = null
    }
    if (this._scrollSyncRAF) {
      cancelAnimationFrame(this._scrollSyncRAF)
      this._scrollSyncRAF = null
    }
  }

  _syncPreviewScroll() {
    try {
      const editor = this.editorPaneTarget
      const maxEditor = editor.scrollHeight - editor.clientHeight
      if (maxEditor <= 0) return

      const iframe = this.previewFrameTarget
      const doc = iframe.contentDocument || iframe.contentWindow?.document
      if (!doc) return

      const maxPreview = doc.documentElement.scrollHeight - doc.documentElement.clientHeight
      if (maxPreview <= 0) return

      const anchors = this._scrollAnchors(editor, doc, maxEditor, maxPreview)
      const pos = editor.scrollTop

      // Find segment and interpolate
      for (let i = 0; i < anchors.length - 1; i++) {
        if (pos <= anchors[i + 1][0]) {
          const [e0, p0] = anchors[i]
          const [e1, p1] = anchors[i + 1]
          const t = e1 > e0 ? (pos - e0) / (e1 - e0) : 0
          doc.documentElement.scrollTop = p0 + t * (p1 - p0)
          return
        }
      }

      doc.documentElement.scrollTop = maxPreview
    } catch (_) {
      // cross-origin — can't access iframe
    }
  }

  _scrollAnchors(editor, previewDoc, maxEditor, maxPreview) {
    const anchors = [[0, 0]]
    const editorRect = editor.getBoundingClientRect()
    const sections = editor.querySelectorAll("[data-scroll-sync-section]")

    for (const el of sections) {
      const name = el.getAttribute("data-scroll-sync-section")
      const previewEl = previewDoc.querySelector(`[data-preview-section="${name}"]`)
      if (!previewEl) continue

      const ey = el.getBoundingClientRect().top - editorRect.top + editor.scrollTop
      const py = previewEl.getBoundingClientRect().top + previewDoc.documentElement.scrollTop

      anchors.push([ey, py])
    }

    anchors.push([maxEditor, maxPreview])
    return anchors
  }
}
