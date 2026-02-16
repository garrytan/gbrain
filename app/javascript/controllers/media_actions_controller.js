import { Controller } from "@hotwired/stimulus"

// Unified Stimulus controller for post editor media action bar.
//
// ┌──────────────────────┐
// │   Image Thumbnail    │──click──► <dialog> (large image + metadata)
// │   (200x150)          │
// └──────────────────────┘
// ┌──────┬──────┬──────┬──────┐
// │  📋  │  🖊  │  🎬  │  ⭐  │  Icon Action Bar
// │ Copy │ High │ VidT │ Star │
// └──────┴──────┴──────┴──────┘
//
// Targets:
//   dialog - native <dialog> element for media detail
//
// Values:
//   mediaId     - ContentMedia ID
//   embedCode   - embed code string (e.g. "{{media:123}}")
//   postId      - Post ID (for set_featured_media)
//   videoUrl    - video CDN URL (for video thumbnail selector)
//   featured    - boolean, whether this is the current featured media

export default class extends Controller {
  static targets = ["dialog"]
  static values = {
    mediaId: Number,
    embedCode: String,
    postId: Number,
    videoUrl: String,
    featured: Boolean,
  }

  // ─── Copy embed code (or insert at cursor if body textarea exists) ───
  copy(event) {
    event.preventDefault()
    event.stopPropagation()

    const textarea = document.getElementById("post-body-textarea")
    if (textarea) {
      // Insert at cursor position in the body textarea
      const start = textarea.selectionStart
      const end = textarea.selectionEnd
      const text = textarea.value
      const embed = this.embedCodeValue + "\n"
      textarea.value = text.substring(0, start) + embed + text.substring(end)
      textarea.selectionStart = textarea.selectionEnd = start + embed.length
      textarea.focus()
      // Trigger input event for dirty tracking
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      this._showToast("Inserted embed")
    } else {
      // Fallback: copy to clipboard
      navigator.clipboard.writeText(this.embedCodeValue)
      this._showToast("Copied embed code")
    }
  }

  // ─── Open highlighter modal ───
  highlight(event) {
    event.preventDefault()
    event.stopPropagation()

    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || ''
    if (typeof window.openHighlighterModal === "function") {
      window.openHighlighterModal({ mediaId: this.mediaIdValue, csrfToken })
    } else {
      console.error("media_actions: openHighlighterModal not found")
    }
  }

  // ─── Open video thumbnail selector ───
  videoThumb(event) {
    event.preventDefault()
    event.stopPropagation()

    if (typeof window.openVideoThumbnailSelector === "function") {
      window.openVideoThumbnailSelector(this.videoUrlValue, this.mediaIdValue)
    } else {
      console.error("media_actions: openVideoThumbnailSelector not found")
    }
  }

  // ─── Set featured media via AJAX ───
  async setFeatured(event) {
    event.preventDefault()
    event.stopPropagation()

    const btn = event.currentTarget
    if (btn.disabled) return
    btn.disabled = true
    btn.style.opacity = '0.5'

    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || ''

    try {
      const res = await fetch(`/admin/posts/${this.postIdValue}/set_featured_media`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
        body: JSON.stringify({ media_id: this.mediaIdValue }),
      })

      const data = await res.json()
      if (!res.ok) {
        this._showToast(data.error || 'Failed to set featured', true)
        return
      }

      // Update DOM: remove featured state from previous
      document.querySelectorAll('[data-media-actions-featured-value="true"]').forEach(el => {
        el.setAttribute('data-media-actions-featured-value', 'false')
        const img = el.querySelector('.media-thumb-img')
        if (img) {
          img.style.border = '1px solid var(--fog-dark)'
        }
        const badge = el.querySelector('.featured-badge')
        if (badge) badge.style.display = 'none'
      })

      // Set featured state on this item
      this.element.setAttribute('data-media-actions-featured-value', 'true')
      this.featuredValue = true
      const img = this.element.querySelector('.media-thumb-img')
      if (img) {
        img.style.border = '3px solid #2E7D32'
      }
      const badge = this.element.querySelector('.featured-badge')
      if (badge) badge.style.display = 'inline'

      this._showToast("Featured media updated")
    } catch (e) {
      this._showToast("Network error", true)
    } finally {
      btn.disabled = false
      btn.style.opacity = ''
    }
  }

  // ─── Open media detail dialog ───
  openDetail(event) {
    event.preventDefault()
    event.stopPropagation()

    if (this.hasDialogTarget) {
      // Bind backdrop-close listener once (avoid accumulating duplicates)
      if (!this._dialogBackdropBound) {
        this.dialogTarget.addEventListener('click', (e) => {
          if (e.target === this.dialogTarget) this.dialogTarget.close()
        })
        this._dialogBackdropBound = true
      }
      this.dialogTarget.showModal()
    }
  }

  // ─── Close media detail dialog ───
  closeDetail(event) {
    if (event) event.preventDefault()
    if (this.hasDialogTarget) {
      this.dialogTarget.close()
    }
  }

  // ─── Toast helper ───
  _showToast(message, isError = false) {
    const toast = document.createElement('div')
    toast.textContent = message
    toast.style.cssText = `position:fixed;bottom:20px;right:20px;background:${isError ? '#991b1b' : '#166534'};color:white;padding:12px 20px;border-radius:6px;font-size:14px;z-index:9999;transition:opacity 0.3s;`
    document.body.appendChild(toast)
    setTimeout(() => {
      toast.style.opacity = '0'
      setTimeout(() => toast.remove(), 300)
    }, 3000)
  }
}
