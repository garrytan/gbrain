import { Controller } from "@hotwired/stimulus"

// Media grid controller for the post editor media gallery.
//
// Provides: broken image detection, filter pills, show-more,
// hover preview, "used in body" indicator, thumbnail size toggle.
//
// Coexists with image-upload controller on the same container.
// Uses MutationObserver to handle dynamically-added upload cards.
//
// ┌──────────────────────────────────────────────────────────┐
// │  [All(12)] [Photos(8)] [Videos(3)] [Broken(5)] [S][M][L]│
// │  ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐            │
// │  │    │ │    │ │ ★  │ │    │ │    │ │    │   [+14 more]│
// │  └────┘ └────┘ └────┘ └────┘ └────┘ └────┘            │
// │  ▸ 5 broken/errored media                              │
// └──────────────────────────────────────────────────────────┘

export default class extends Controller {
  static targets = [
    "grid",           // Main grid container (shared with image-upload)
    "brokenSection",  // <details> wrapper for broken media
    "brokenGrid",     // Grid inside broken section
    "brokenCount",    // Span showing broken count
    "card",           // Each media card
    "preview",        // Hover preview container (position: fixed)
    "showMoreBtn",    // "Show all N" / "Collapse" button
    "filterPill",     // Filter pill buttons
    "sizeBtn",        // S/M/L size toggle buttons
    "emptyState",     // "No photos" empty state message
  ]

  static values = {
    filter: { type: String, default: "all" },
    size: { type: String, default: "md" },
    expanded: { type: Boolean, default: false },
    showLimit: { type: Number, default: 14 },
  }

  connect() {
    this._restoreSize()
    this._moveBrokenCards()
    this._scanBody()
    this._setupBodyListener()
    this._setupGridObserver()
    this._applyFilter()
    this._applyShowMore()
  }

  disconnect() {
    if (this._bodyListener) {
      const textarea = document.getElementById("post-body-textarea")
      if (textarea) textarea.removeEventListener("input", this._bodyListener)
    }
    if (this._gridObserver) {
      this._gridObserver.disconnect()
    }
    if (this._previewThrottle) {
      clearTimeout(this._previewThrottle)
    }
  }

  // ─── Broken Image Detection ───────────────────────────────

  // Called via data-action="error->media-grid#onImageError" on <img> tags
  onImageError(event) {
    const img = event.target
    const card = img.closest("[data-media-grid-target='card']")
    if (!card) return

    const mediaId = card.dataset.mediaId
    console.warn(`media-grid: broken image detected for media ID ${mediaId}`)

    this._markCardBroken(card)
    this._moveToBroken(card)
    this._updateBrokenCount()
    this._applyFilter()
    this._applyShowMore()
  }

  // Move server-detected broken cards on connect
  _moveBrokenCards() {
    if (!this.hasBrokenGridTarget) return

    this.cardTargets.forEach(card => {
      const status = card.dataset.mediaStatus
      if (status === "error" || status === "pending" || status === "downloading") {
        this._markCardBroken(card)
        this._moveToBroken(card)
      }
    })
    this._updateBrokenCount()
  }

  _markCardBroken(card) {
    card.classList.add("media-card--broken")
    card.dataset.mediaBroken = "true"

    // Replace broken img with placeholder
    const img = card.querySelector(".media-thumb-img")
    if (img && img.tagName === "IMG") {
      const placeholder = document.createElement("div")
      placeholder.className = "media-thumb-img"
      placeholder.style.cssText = `width: inherit; height: inherit; background: var(--color-fog, #E2DFDA); border-radius: 4px; display: flex; align-items: center; justify-content: center; border: ${img.style.border || "1px solid var(--color-fog-dark)"};`
      placeholder.innerHTML = '<span style="color: var(--color-water, #9E9A94); font-size: 10px;">Broken</span>'
      img.replaceWith(placeholder)
    }
  }

  _moveToBroken(card) {
    if (!this.hasBrokenGridTarget) return
    this.brokenGridTarget.appendChild(card)
  }

  _updateBrokenCount() {
    if (!this.hasBrokenCountTarget || !this.hasBrokenSectionTarget) return

    const count = this.brokenGridTarget.children.length
    this.brokenCountTarget.textContent = count

    // Show/hide broken section
    this.brokenSectionTarget.style.display = count > 0 ? "" : "none"

    // Update broken filter pill count
    this.filterPillTargets.forEach(pill => {
      if (pill.dataset.filter === "broken") {
        const badge = pill.querySelector(".media-filter-count")
        if (badge) badge.textContent = count
        pill.style.display = count > 0 ? "" : "none"
      }
    })
  }

  // ─── Filter Pills ────────────────────────────────────────

  filter(event) {
    event.preventDefault()
    const filterType = event.currentTarget.dataset.filter
    this.filterValue = filterType
    this._applyFilter()
    this._applyShowMore()
  }

  _applyFilter() {
    const filter = this.filterValue

    // Update pill active states
    this.filterPillTargets.forEach(pill => {
      if (pill.dataset.filter === filter) {
        pill.classList.add("media-filter-pill--active")
      } else {
        pill.classList.remove("media-filter-pill--active")
      }
    })

    // Filter cards in main grid
    const mainCards = this._mainGridCards()
    let visibleCount = 0

    mainCards.forEach(card => {
      const type = card.dataset.mediaType
      let show = false

      if (filter === "all") {
        show = true
      } else if (filter === "photo") {
        show = type === "photo" || type === "pdf_chart"
      } else if (filter === "video") {
        show = type === "video" || type === "youtube" || type === "animated_gif"
      }

      if (show) {
        card.classList.remove("media-card--filtered")
        visibleCount++
      } else {
        card.classList.add("media-card--filtered")
      }
    })

    // Show/hide broken section based on filter
    if (this.hasBrokenSectionTarget) {
      const brokenCount = this.hasBrokenGridTarget ? this.brokenGridTarget.children.length : 0
      if (filter === "broken") {
        this.brokenSectionTarget.style.display = brokenCount > 0 ? "" : "none"
        if (this.hasBrokenSectionTarget) {
          this.brokenSectionTarget.querySelector("details")?.setAttribute("open", "")
        }
      } else {
        this.brokenSectionTarget.style.display = brokenCount > 0 ? "" : "none"
      }
    }

    // Show/hide main grid based on filter
    if (this.hasGridTarget) {
      this.gridTarget.style.display = filter === "broken" ? "none" : ""
    }

    // Empty state
    if (this.hasEmptyStateTarget) {
      if (visibleCount === 0 && filter !== "broken") {
        const typeLabel = filter === "all" ? "media" : filter + "s"
        this.emptyStateTarget.textContent = `No ${typeLabel}`
        this.emptyStateTarget.style.display = ""
      } else {
        this.emptyStateTarget.style.display = "none"
      }
    }

    // Update pill counts
    this._updateFilterCounts()
  }

  _updateFilterCounts() {
    const mainCards = this._mainGridCards()
    const counts = { all: 0, photo: 0, video: 0 }

    mainCards.forEach(card => {
      const type = card.dataset.mediaType
      counts.all++
      if (type === "photo" || type === "pdf_chart") counts.photo++
      if (type === "video" || type === "youtube" || type === "animated_gif") counts.video++
    })

    this.filterPillTargets.forEach(pill => {
      const f = pill.dataset.filter
      const badge = pill.querySelector(".media-filter-count")
      if (badge && counts[f] !== undefined) {
        badge.textContent = counts[f]
      }
    })
  }

  // ─── Show More / Collapse ────────────────────────────────

  toggleExpanded(event) {
    event.preventDefault()
    this.expandedValue = !this.expandedValue
    this._applyShowMore()
  }

  _applyShowMore() {
    const mainCards = this._mainGridCards()
    const visibleCards = mainCards.filter(c => !c.classList.contains("media-card--filtered"))
    const limit = this.showLimitValue

    let overflowCount = 0
    visibleCards.forEach((card, index) => {
      if (!this.expandedValue && index >= limit) {
        card.classList.add("media-card--overflow")
        overflowCount++
      } else {
        card.classList.remove("media-card--overflow")
      }
    })

    // Update show-more button
    if (this.hasShowMoreBtnTarget) {
      if (overflowCount > 0 || (this.expandedValue && visibleCards.length > limit)) {
        this.showMoreBtnTarget.style.display = ""
        const filterLabel = this.filterValue === "all" ? "" : ` ${this.filterValue}s`
        if (this.expandedValue) {
          this.showMoreBtnTarget.textContent = "Collapse"
        } else {
          this.showMoreBtnTarget.textContent = `Show all ${visibleCards.length}${filterLabel}`
        }
      } else {
        this.showMoreBtnTarget.style.display = "none"
      }
    }
  }

  // ─── Hover Preview ───────────────────────────────────────

  showPreview(event) {
    const card = event.target.closest("[data-media-grid-target='card']")
    if (!card || card.dataset.mediaBroken === "true") return

    // Get the image URL from the card's img tag or data attribute
    const img = card.querySelector("img.media-thumb-img")
    if (!img) return

    const url = img.src
    if (!url) return

    // Throttle preview updates
    if (this._previewThrottle) clearTimeout(this._previewThrottle)
    this._previewThrottle = setTimeout(() => {
      this._showPreviewAt(url, event.clientX, event.clientY)
    }, 80)
  }

  hidePreview() {
    if (this._previewThrottle) {
      clearTimeout(this._previewThrottle)
      this._previewThrottle = null
    }
    if (this.hasPreviewTarget) {
      this.previewTarget.style.display = "none"
    }
  }

  _showPreviewAt(url, mouseX, mouseY) {
    if (!this.hasPreviewTarget) return

    const preview = this.previewTarget
    const previewImg = preview.querySelector("img")
    if (!previewImg) return

    // Only update src if different (avoid re-triggering load)
    if (previewImg.src !== url) {
      previewImg.src = url
    }

    preview.style.display = "block"

    // Position: prefer right of cursor, 20px offset
    const vw = window.innerWidth
    const vh = window.innerHeight
    const previewW = 408 // 400 + padding
    const previewH = 408

    let left = mouseX + 20
    let top = mouseY - 100

    // Flip left if near right edge
    if (left + previewW > vw - 20) {
      left = mouseX - previewW - 20
    }
    // Flip up if near bottom edge
    if (top + previewH > vh - 20) {
      top = vh - previewH - 20
    }
    // Don't go above viewport
    if (top < 10) top = 10

    preview.style.left = `${left}px`
    preview.style.top = `${top}px`
  }

  // ─── "Used in Body" Indicator ────────────────────────────

  _scanBody() {
    const textarea = document.getElementById("post-body-textarea")
    if (!textarea) return

    const body = textarea.value || ""
    const usedIds = new Set()

    const regex = /\{\{media:(\d+)(?:\|[^}]*)?\}\}/g
    let match
    while ((match = regex.exec(body)) !== null) {
      usedIds.add(match[1])
    }

    // Also match youtube embeds
    // {{youtube:URL}} doesn't use media IDs, skip those

    this.cardTargets.forEach(card => {
      const id = card.dataset.mediaId
      if (usedIds.has(id)) {
        card.dataset.mediaUsed = "true"
      } else {
        delete card.dataset.mediaUsed
      }
    })
  }

  _setupBodyListener() {
    const textarea = document.getElementById("post-body-textarea")
    if (!textarea) return

    let debounceTimer
    this._bodyListener = () => {
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => this._scanBody(), 300)
    }
    textarea.addEventListener("input", this._bodyListener)
  }

  // ─── Thumbnail Size Toggle ───────────────────────────────

  setSize(event) {
    event.preventDefault()
    const size = event.currentTarget.dataset.size
    this.sizeValue = size
    this._applySize()
    this._persistSize()
  }

  _applySize() {
    if (!this.hasGridTarget) return

    const grid = this.gridTarget
    grid.classList.remove("media-grid--sm", "media-grid--md", "media-grid--lg")
    grid.classList.add(`media-grid--${this.sizeValue}`)

    // Also apply to broken grid
    if (this.hasBrokenGridTarget) {
      const bg = this.brokenGridTarget
      bg.classList.remove("media-grid--sm", "media-grid--md", "media-grid--lg")
      bg.classList.add(`media-grid--${this.sizeValue}`)
    }

    // Update active size button
    this.sizeBtnTargets.forEach(btn => {
      if (btn.dataset.size === this.sizeValue) {
        btn.classList.add("media-size-btn--active")
      } else {
        btn.classList.remove("media-size-btn--active")
      }
    })
  }

  _restoreSize() {
    try {
      const saved = localStorage.getItem("mediaGridSize")
      if (saved && ["sm", "md", "lg"].includes(saved)) {
        this.sizeValue = saved
      }
    } catch {
      // Private browsing mode — use default
    }
    this._applySize()
  }

  _persistSize() {
    try {
      localStorage.setItem("mediaGridSize", this.sizeValue)
    } catch {
      // Private browsing mode — ignore
    }
  }

  // ─── New Upload Handling (MutationObserver) ──────────────

  _setupGridObserver() {
    if (!this.hasGridTarget) return

    this._gridObserver = new MutationObserver((mutations) => {
      let hasNewCards = false
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE && !node.dataset.mediaGridTarget) {
            // New card added by image-upload controller
            // Auto-tag it so we can track it
            if (node.querySelector(".media-thumb-img") || node.classList.contains("upload-card")) {
              hasNewCards = true
            }
          }
        }
      }

      if (hasNewCards) {
        // Reset filter to "All" so new upload is visible
        this.filterValue = "all"
        this._applyFilter()
        this._applyShowMore()
        this._scanBody()
      }
    })

    this._gridObserver.observe(this.gridTarget, { childList: true })
  }

  // ─── Helpers ─────────────────────────────────────────────

  // Get cards currently in the main grid (not broken section)
  _mainGridCards() {
    if (!this.hasGridTarget) return []
    return Array.from(this.gridTarget.querySelectorAll("[data-media-grid-target='card']"))
  }
}
