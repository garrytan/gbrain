import { Controller } from "@hotwired/stimulus"
import { insertAtCursor } from "utils/textarea_insert"

// Unified Stimulus controller for post editor media action bar.
//
// ┌──────────────────────┐
// │   Image Thumbnail    │──click──► <dialog> (large image + metadata)
// │   (200x150)          │
// └──────────────────────┘
// ┌──────┬──────┬──────┬──────┬──────┐
// │  📋  │  🖊  │  🎬  │  ⭐  │  ⊘  │  Icon Action Bar
// │ Copy │ High │ VidT │ Star │ Take │
// └──────┴──────┴──────┴──────┴──────┘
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
//   takenDown   - boolean, whether this media has a takedown notice

export default class extends Controller {
  static targets = ["dialog"]
  static values = {
    mediaId: Number,
    embedCode: String,
    postId: Number,
    videoUrl: String,
    featured: Boolean,
    takenDown: Boolean,
  }

  // ─── Copy embed code (or insert at cursor if body textarea exists) ───
  copy(event) {
    event.preventDefault()
    event.stopPropagation()

    const textarea = document.getElementById("post-body-textarea")
    if (textarea) {
      insertAtCursor(textarea, this.embedCodeValue + "\n")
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

      // Start polling for auto-generated caption
      if (data.caption_cache_key) {
        this._pollCaption(data.caption_cache_key)
      }
    } catch (e) {
      this._showToast("Network error", true)
    } finally {
      btn.disabled = false
      btn.style.opacity = ''
    }
  }

  // ─── Toggle takedown via AJAX ───
  async toggleTakedown(event) {
    event.preventDefault()
    event.stopPropagation()

    const action = this.takenDownValue ? "undo takedown" : "take down"
    const message = this.takenDownValue
      ? "Remove takedown? This media will become visible again everywhere."
      : "Are you sure? This will hide this media everywhere and ban its content hash."
    if (!confirm(message)) return

    const btn = event.currentTarget
    if (btn.disabled) return
    btn.disabled = true
    btn.style.opacity = '0.5'

    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || ''

    try {
      const res = await fetch(`/admin/content_media/${this.mediaIdValue}/toggle_takedown`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Accept': 'application/json',
        },
      })

      const data = await res.json()
      if (!res.ok) {
        this._showToast(data.error || `Failed to ${action}`, true)
        return
      }

      this.takenDownValue = data.taken_down
      this.element.setAttribute('data-media-actions-taken-down-value', data.taken_down)

      // Update visual state
      const img = this.element.querySelector('.media-thumb-img')
      const badge = this.element.querySelector('.takedown-badge')
      const takedownBtn = btn.querySelector('svg')?.parentElement || btn

      if (data.taken_down) {
        if (img) img.style.border = '3px solid #DC2626'
        if (badge) badge.style.display = 'inline'
        takedownBtn.style.color = '#DC2626'

        // Clear featured if it was featured
        if (this.featuredValue) {
          this.element.setAttribute('data-media-actions-featured-value', 'false')
          this.featuredValue = false
          const featBadge = this.element.querySelector('.featured-badge')
          if (featBadge) featBadge.style.display = 'none'
        }
      } else {
        if (img) img.style.border = this.featuredValue ? '3px solid #2E7D32' : '1px solid var(--fog-dark)'
        if (badge) badge.style.display = 'none'
        takedownBtn.style.color = 'var(--hills)'
      }

      // Update sibling chiclets on the same page
      if (data.sibling_ids?.length) {
        data.sibling_ids.forEach(siblingId => {
          const siblingEl = document.querySelector(
            `[data-media-actions-media-id-value="${siblingId}"]`
          )
          if (!siblingEl) return

          siblingEl.setAttribute('data-media-actions-taken-down-value', data.taken_down)
          const sibImg = siblingEl.querySelector('.media-thumb-img')
          const sibBadge = siblingEl.querySelector('.takedown-badge')

          if (data.taken_down) {
            if (sibImg) sibImg.style.border = '3px solid #DC2626'
            if (sibBadge) sibBadge.style.display = 'inline'
          } else {
            const isSibFeatured = siblingEl.getAttribute('data-media-actions-featured-value') === 'true'
            if (sibImg) sibImg.style.border = isSibFeatured ? '3px solid #2E7D32' : '1px solid var(--fog-dark)'
            if (sibBadge) sibBadge.style.display = 'none'
          }
        })
      }

      this._showToast(data.taken_down ? "Media taken down" : "Takedown removed")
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

  // ─── Caption polling with exponential backoff ───
  async _pollCaption(cacheKey) {
    const delays = [2000, 3000, 5000, 8000, 13000, 21000]
    const captionUrl = `/admin/posts/${this.postIdValue}/caption_status?cache_key=${encodeURIComponent(cacheKey)}`
    const textarea = document.getElementById("post_image_caption")
    if (!textarea) return

    // Show loading indicator
    this._showCaptionLoading(textarea)

    for (let i = 0; i < delays.length; i++) {
      await new Promise(r => setTimeout(r, delays[i]))

      try {
        const res = await fetch(captionUrl, { headers: { Accept: "application/json" } })
        const data = await res.json()

        if (data.status === "ready" && data.caption) {
          this._removeCaptionLoading()
          if (textarea.value.trim() === "") {
            textarea.value = data.caption
            textarea.dispatchEvent(new Event("input", { bubbles: true }))
            this._showToast("Caption generated")
          } else {
            this._showCaptionBanner(textarea, data.caption)
          }
          return
        }

        if (data.status === "error") {
          this._removeCaptionLoading()
          return
        }
      } catch {
        // Network error — continue polling
      }
    }

    // Timed out
    this._removeCaptionLoading()
  }

  _showCaptionLoading(textarea) {
    this._removeCaptionLoading()
    const el = document.createElement("div")
    el.id = "caption-loading-indicator"
    el.style.cssText = "font-size: 11px; color: var(--hills, #7A7570); padding: 4px 0; display: flex; align-items: center; gap: 6px;"
    el.innerHTML = '<span style="display:inline-block;width:12px;height:12px;border:2px solid var(--fog-dark);border-top-color:var(--bridge);border-radius:50%;animation:caption-spin 0.8s linear infinite;"></span> Generating caption...'

    // Add keyframe animation if not present
    if (!document.getElementById("caption-spin-style")) {
      const style = document.createElement("style")
      style.id = "caption-spin-style"
      style.textContent = "@keyframes caption-spin { to { transform: rotate(360deg); } }"
      document.head.appendChild(style)
    }

    textarea.parentNode.insertBefore(el, textarea)
  }

  _removeCaptionLoading() {
    const el = document.getElementById("caption-loading-indicator")
    if (el) el.remove()
  }

  _showCaptionBanner(textarea, newCaption) {
    this._removeCaptionBanner()
    const banner = document.createElement("div")
    banner.id = "caption-suggestion-banner"
    banner.style.cssText = "background: #FFF8F0; border: 1px solid #F0D9C0; border-radius: 6px; padding: 10px 12px; margin-bottom: 8px; font-size: 12px; font-family: 'Source Sans 3', -apple-system, sans-serif;"

    const preview = newCaption.length > 120 ? newCaption.substring(0, 120) + "..." : newCaption
    banner.innerHTML = `
      <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 6px; font-weight: 500; color: var(--earth-dark, #2F2C27);">
        <span>✦</span> New caption suggested:
      </div>
      <div style="font-style: italic; color: var(--hills, #7A7570); margin-bottom: 8px;">${this._escapeHtml(preview)}</div>
      <div style="display: flex; gap: 8px;">
        <button type="button" data-action="replace" style="background: var(--bridge, #B04A32); color: white; border: none; border-radius: 4px; padding: 4px 12px; font-size: 11px; cursor: pointer;">Replace</button>
        <button type="button" data-action="keep" style="background: none; border: 1px solid var(--fog-dark, #C9C5C0); border-radius: 4px; padding: 4px 12px; font-size: 11px; cursor: pointer; color: var(--hills, #7A7570);">Keep current</button>
      </div>
    `

    banner.querySelector('[data-action="replace"]').addEventListener("click", () => {
      textarea.value = newCaption
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      banner.remove()
      this._showToast("Caption replaced")
    })

    banner.querySelector('[data-action="keep"]').addEventListener("click", () => {
      banner.remove()
    })

    // Auto-dismiss if user types in textarea
    const handler = () => {
      banner.remove()
      textarea.removeEventListener("input", handler)
    }
    textarea.addEventListener("input", handler)

    textarea.parentNode.insertBefore(banner, textarea)
  }

  _removeCaptionBanner() {
    const el = document.getElementById("caption-suggestion-banner")
    if (el) el.remove()
  }

  _escapeHtml(text) {
    const div = document.createElement("div")
    div.textContent = text
    return div.innerHTML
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
