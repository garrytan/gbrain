import { Controller } from "@hotwired/stimulus"
import {
  findTextNode,
  wrapWithMark,
  buildAnnotationCard,
  positionAnnotation,
  resolveOverlaps,
  timeAgo
} from "utils/draft_annotations"

// Text Anchoring Strategy:
// 1. Exact match: find highlighted_text in body via TreeWalker
// 2. Context match: find text_context string, locate highlight within
// 3. Paragraph fallback: use paragraph_index to show comment at block level
// If all three fail, comment still appears in the list below the article.
//
// Rendering modes:
//   Desktop (≥1024px): Margin annotations in right column, vertically aligned
//     to highlighted text — Google Docs track changes style.
//   Mobile (<1024px): Inline comment cards inserted directly after the
//     paragraph containing the highlight — editorial marginalia style.
//     Includes comment count badges on marks, a jump-to-next FAB, and
//     haptic feedback on submission.

const BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, div[data-preview-section]"

export default class extends Controller {
  static targets = ["body", "commentsList", "annotations", "overallTextarea", "overallThread", "overallSaveBtn", "overallError", "fab"]
  static values = {
    token: String,
    postUrl: String,
    loggedIn: Boolean,
    loginUrl: String,
    currentUserId: Number,
    commentUrlTemplate: String
  }

  // === Selection Detection ===

  connect() {
    if (!this.hasBodyTarget) return

    this.comments = [] // track all comments for annotation positioning
    this.boundHandleMouseUp = this.handleMouseUp.bind(this)
    this.boundHandleKeyDown = this.handleKeyDown.bind(this)
    this.boundClickOutside = this.clickOutside.bind(this)
    this.boundHandleScroll = (e) => {
      if (this.flyoutElement && e.composedPath && e.composedPath().includes(this.flyoutElement)) return
      this.closeFlyout()
    }
    this.boundRepositionAnnotations = this.repositionAnnotations.bind(this)

    // Mobile detection — matches Tailwind lg: breakpoint (1024px)
    this._mobileQuery = window.matchMedia("(max-width: 1023px)")
    this._isMobile = this._mobileQuery.matches
    this._boundMobileChange = (e) => { this._isMobile = e.matches }
    this._mobileQuery.addEventListener("change", this._boundMobileChange)

    this.bodyTarget.addEventListener("mouseup", this.boundHandleMouseUp)
    this.bodyTarget.addEventListener("touchend", this.boundHandleMouseUp)
    document.addEventListener("keydown", this.boundHandleKeyDown)

    // Signal that the controller is fully connected (used by E2E tests)
    this.element.setAttribute("data-draft-review-ready", "true")

    this.renderExistingComments()

    // Reposition annotations on resize
    window.addEventListener("resize", this.boundRepositionAnnotations)

    // Reposition when body layout changes (images loading, fonts, lazy content).
    // ResizeObserver is robust across Turbo navigations (unlike window.load).
    this._observeBodyResize()
  }

  disconnect() {
    if (this.hasBodyTarget) {
      this.bodyTarget.removeEventListener("mouseup", this.boundHandleMouseUp)
      this.bodyTarget.removeEventListener("touchend", this.boundHandleMouseUp)
    }
    document.removeEventListener("keydown", this.boundHandleKeyDown)
    document.removeEventListener("click", this.boundClickOutside)
    document.removeEventListener("scroll", this.boundHandleScroll, { capture: true })
    window.removeEventListener("resize", this.boundRepositionAnnotations)
    if (this._bodyResizeObserver) this._bodyResizeObserver.disconnect()
    if (this._mobileQuery) {
      this._mobileQuery.removeEventListener("change", this._boundMobileChange)
      this._mobileQuery = null
    }
    this.closeFlyout()
  }

  handleMouseUp() {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed) return

    const selectedText = selection.toString().trim()
    if (selectedText.length < 3 || selectedText.length > 1000) return

    // Ensure selection is within our body target
    const range = selection.getRangeAt(0)
    if (!this.bodyTarget.contains(range.commonAncestorContainer)) return

    // Prevent commenting on inline comment cards (belt + suspenders with CSS user-select: none)
    const ancestor = range.commonAncestorContainer
    if (ancestor.closest?.(".draft-inline-comment") ||
        ancestor.parentElement?.closest?.(".draft-inline-comment")) return

    const rect = range.getBoundingClientRect()
    const textContext = this.getTextContext(range, 50)
    const paragraphIndex = this.getParagraphIndex(range)

    this.showFlyout(rect, {
      selectedText,
      textContext,
      paragraphIndex
    })
  }

  getTextContext(range, contextLength) {
    try {
      const container = range.commonAncestorContainer
      const fullText = container.nodeType === Node.TEXT_NODE
        ? container.textContent
        : container.innerText || container.textContent
      const selectedText = range.toString()
      const idx = fullText.indexOf(selectedText)
      if (idx === -1) return selectedText

      const start = Math.max(0, idx - contextLength)
      const end = Math.min(fullText.length, idx + selectedText.length + contextLength)
      return fullText.substring(start, end)
    } catch {
      return range.toString()
    }
  }

  getParagraphIndex(range) {
    const node = range.startContainer
    const blockEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : node
    const block = blockEl.closest(BLOCK_SELECTOR)
    if (!block) return 0

    const blocks = this.bodyTarget.querySelectorAll(BLOCK_SELECTOR)
    const idx = Array.from(blocks).indexOf(block)
    return idx === -1 ? 0 : idx
  }

  // === Flyout Lifecycle ===

  showFlyout(rect, data) {
    this.closeFlyout()
    this.currentSelection = data

    const flyout = document.createElement("div")
    flyout.className = "draft-review-flyout"
    flyout.setAttribute("data-draft-review-flyout", "true")

    // Viewport clamping
    let top = rect.bottom + window.scrollY + 8
    let left = rect.left + window.scrollX

    // If near bottom of viewport, show above
    if (rect.bottom > window.innerHeight - 200) {
      top = rect.top + window.scrollY - 8
      flyout.style.transform = "translateY(-100%)"
    }

    // Clamp left/right to viewport
    left = Math.max(8, Math.min(left, window.innerWidth - 408))

    flyout.style.position = "absolute"
    flyout.style.top = `${top}px`
    flyout.style.left = `${left}px`
    flyout.style.zIndex = "50"
    flyout.style.background = "white"
    flyout.style.border = "1px solid #B04A32"
    flyout.style.borderRadius = "8px"
    flyout.style.boxShadow = "0 4px 12px rgba(0,0,0,0.15)"
    flyout.style.padding = "12px 16px"
    flyout.style.maxWidth = "400px"
    flyout.style.width = "90vw"

    if (!this.loggedInValue) {
      const msg = document.createElement("p")
      msg.style.margin = "0"
      msg.style.fontSize = "14px"
      msg.style.color = "#374151"

      const link = document.createElement("a")
      link.href = this.loginUrlValue
      link.textContent = "Log in to leave a comment"
      link.style.color = "#B04A32"
      link.style.fontWeight = "500"
      msg.appendChild(link)
      flyout.appendChild(msg)
    } else {
      // Quoted selection
      const quote = document.createElement("p")
      quote.style.fontSize = "13px"
      quote.style.fontStyle = "italic"
      quote.style.color = "#6B7280"
      quote.style.margin = "0 0 8px 0"
      quote.style.borderLeft = "2px solid #B04A32"
      quote.style.paddingLeft = "8px"
      quote.textContent = data.selectedText.length > 100
        ? data.selectedText.substring(0, 100) + "..."
        : data.selectedText
      flyout.appendChild(quote)

      // Textarea
      const textarea = document.createElement("textarea")
      textarea.placeholder = "Leave your comment..."
      textarea.style.width = "100%"
      textarea.style.minHeight = "80px"
      textarea.style.padding = "8px"
      textarea.style.border = "1px solid #D1D5DB"
      textarea.style.borderRadius = "6px"
      textarea.style.fontSize = "14px"
      textarea.style.resize = "vertical"
      textarea.style.fontFamily = "inherit"
      textarea.style.boxSizing = "border-box"
      flyout.appendChild(textarea)
      this.flyoutTextarea = textarea

      // Error area
      const errorArea = document.createElement("div")
      errorArea.style.color = "#DC2626"
      errorArea.style.fontSize = "13px"
      errorArea.style.marginTop = "4px"
      errorArea.style.display = "none"
      flyout.appendChild(errorArea)
      this.flyoutErrorArea = errorArea

      // Submit button
      const btn = document.createElement("button")
      btn.type = "button"
      btn.textContent = "Submit"
      btn.style.marginTop = "8px"
      btn.style.padding = "6px 16px"
      btn.style.background = "#B04A32"
      btn.style.color = "white"
      btn.style.border = "none"
      btn.style.borderRadius = "6px"
      btn.style.cursor = "pointer"
      btn.style.fontSize = "14px"
      btn.style.fontWeight = "500"
      btn.addEventListener("click", () => this.submitComment())
      flyout.appendChild(btn)
      this.flyoutSubmitBtn = btn

      // Focus textarea after a brief delay
      setTimeout(() => textarea.focus(), 50)
    }

    document.body.appendChild(flyout)
    this.flyoutElement = flyout

    // Attach close listeners
    setTimeout(() => {
      document.addEventListener("click", this.boundClickOutside)
      document.addEventListener("scroll", this.boundHandleScroll, { passive: true, capture: true })
    }, 100)
  }

  closeFlyout() {
    if (this.flyoutElement) {
      this.flyoutElement.remove()
      this.flyoutElement = null
    }
    this.currentSelection = null
    this.flyoutTextarea = null
    this.flyoutErrorArea = null
    this.flyoutSubmitBtn = null
    document.removeEventListener("click", this.boundClickOutside)
    document.removeEventListener("scroll", this.boundHandleScroll, { capture: true })
  }

  clickOutside(event) {
    if (this.flyoutElement && !this.flyoutElement.contains(event.target)) {
      this.closeFlyout()
    }
  }

  handleKeyDown(event) {
    if (event.key === "Escape") {
      this.closeFlyout()
    }
  }

  // === Comment Submission ===

  async submitComment() {
    if (!this.currentSelection || !this.flyoutTextarea) return

    const body = this.flyoutTextarea.value.trim()
    if (!body) {
      this.showFlyoutError("Please enter a comment.")
      return
    }

    // Double-submit prevention
    this.flyoutSubmitBtn.disabled = true
    this.flyoutSubmitBtn.textContent = "Submitting..."

    try {
      const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
      const response = await fetch(this.postUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": csrfToken
        },
        body: JSON.stringify({
          body: body,
          highlighted_text: this.currentSelection.selectedText,
          text_context: this.currentSelection.textContext,
          paragraph_index: this.currentSelection.paragraphIndex
        })
      })

      if (!response.ok) {
        const data = await response.json()
        if (data.error === "login_required") {
          window.location.href = data.login_url
          return
        } else if (data.error === "expired" || data.error === "not_found") {
          this.showFlyoutError("This review link is no longer valid.")
        } else if (data.error === "validation") {
          this.showFlyoutError(data.messages.join(", "))
        } else {
          this.showFlyoutError("Something went wrong. Please try again.")
        }
        this.flyoutSubmitBtn.disabled = false
        this.flyoutSubmitBtn.textContent = "Submit"
        return
      }

      const comment = await response.json()

      // Highlight the text
      this.highlightText(comment)

      // Add annotation or inline card
      this.addComment(comment, { isNew: true })

      this.closeFlyout()
    } catch {
      this.showFlyoutError("Could not submit comment. Check your connection.")
      if (this.flyoutSubmitBtn) {
        this.flyoutSubmitBtn.disabled = false
        this.flyoutSubmitBtn.textContent = "Submit"
      }
    }
  }

  showFlyoutError(message) {
    if (this.flyoutErrorArea) {
      this.flyoutErrorArea.textContent = message
      this.flyoutErrorArea.style.display = "block"
    }
  }

  // === Highlight Rendering ===

  renderExistingComments() {
    try {
      const dataEl = document.getElementById("draft-comments-data")
      if (!dataEl) return

      const comments = JSON.parse(dataEl.textContent)
      if (!Array.isArray(comments)) return

      comments.forEach(comment => {
        try {
          this.highlightText(comment)
          this.addComment(comment)
        } catch {
          // One bad comment shouldn't break others
        }
      })

      // After all annotations placed, resolve overlaps (desktop)
      this.repositionAnnotations()

      // Mobile: hide the server-rendered fallback list and render badges
      if (this._isMobile) {
        if (this.hasCommentsListTarget) this.commentsListTarget.style.display = "none"
        this._renderAllBadges()
      }
    } catch {
      // Silently fail if JSON parse fails
    }

    // Readiness signal for E2E tests (all viewports)
    if (this.hasBodyTarget) {
      this.bodyTarget.setAttribute("data-comments-rendered", "true")
    }
  }

  highlightText(comment) {
    if (!this.hasBodyTarget) return

    // Layer 1: Exact match (handles cross-element selections via segments)
    const matchNode = findTextNode(this.bodyTarget, comment.highlighted_text)
    if (matchNode) {
      wrapWithMark(matchNode.node, matchNode.startOffset, matchNode.endOffset, comment.id, {
        onClick: () => this.focusAnnotation(comment.id),
        segments: matchNode.segments
      })
      return
    }

    // Layer 2: Context match — find the context paragraph, then locate highlight within it by offset
    if (comment.text_context) {
      const contextMatch = findTextNode(this.bodyTarget, comment.text_context)
      if (contextMatch) {
        const highlightIdx = comment.text_context.indexOf(comment.highlighted_text)
        if (highlightIdx >= 0) {
          // Compute highlight position relative to the context match's position in the full text
          const hlStart = highlightIdx
          const hlEnd = hlStart + comment.highlighted_text.length
          const hlSegments = []
          let pos = 0
          for (const seg of contextMatch.segments) {
            const segLen = seg.endOffset - seg.startOffset
            const segEnd = pos + segLen
            if (segEnd > hlStart && pos < hlEnd) {
              hlSegments.push({
                node: seg.node,
                startOffset: seg.startOffset + Math.max(0, hlStart - pos),
                endOffset: seg.startOffset + Math.min(segLen, hlEnd - pos)
              })
            }
            pos = segEnd
          }
          if (hlSegments.length > 0) {
            wrapWithMark(hlSegments[0].node, hlSegments[0].startOffset, hlSegments[0].endOffset, comment.id, {
              onClick: () => this.focusAnnotation(comment.id),
              segments: hlSegments
            })
            return
          }
        }
      }
    }

    // Layer 3: Paragraph fallback — add a subtle indicator
    if (comment.paragraph_index != null) {
      const blocks = this.bodyTarget.querySelectorAll(BLOCK_SELECTOR)
      const block = blocks[comment.paragraph_index]
      if (block && !block.querySelector(`[data-draft-comment-id="${comment.id}"]`)) {
        block.style.borderLeft = "3px solid rgba(176, 74, 50, 0.3)"
        block.style.paddingLeft = "8px"
      }
    }
  }

  // === Comment Rendering (desktop margin annotations OR mobile inline cards) ===

  addComment(comment, { isNew = false } = {}) {
    this.comments.push(comment)

    if (this._isMobile) {
      this.addInlineCard(comment)
      if (isNew) {
        // Haptic feedback on mobile comment submission
        if (navigator.vibrate) navigator.vibrate(50)
        // Update badge for the paragraph this comment was added to
        const paragraph = this._findCommentParagraph(comment)
        if (paragraph) this._updateBadgeForParagraph(paragraph)
      }
    } else if (this.hasAnnotationsTarget) {
      this.addAnnotationCard(comment)
    }
  }

  // === Desktop: Margin Annotations (Google Docs style) ===

  addAnnotationCard(comment) {
    const card = buildAnnotationCard(comment, {
      onCardClick: (e) => {
        // Don't scroll to highlight if clicking edit/delete buttons
        if (e.target.closest("[data-action]")) return
        this.focusHighlight(comment.id)
      },
      onHighlightHover: (active) => this.highlightMark(comment.id, active)
    })

    // Add edit/delete actions if current user owns this comment
    if (this.hasCurrentUserIdValue && comment.user_id === this.currentUserIdValue) {
      this._buildActionButtons(card, comment)
    }

    this.annotationsTarget.appendChild(card)
    positionAnnotation(card, comment.id, this.bodyTarget, this.annotationsTarget)
  }

  repositionAnnotations() {
    if (!this.hasAnnotationsTarget || !this.hasBodyTarget) return
    resolveOverlaps(this.annotationsTarget, this.bodyTarget)
  }

  // Use ResizeObserver to reposition annotations whenever the body layout
  // changes (images loading, lazy content, fonts). Works across Turbo navigations.
  _observeBodyResize() {
    if (!this.hasBodyTarget || !this.hasAnnotationsTarget) return

    this._bodyResizeObserver = new ResizeObserver(() => {
      this.repositionAnnotations()
    })
    this._bodyResizeObserver.observe(this.bodyTarget)
  }

  // === Mobile: Inline Comment Cards ===

  _findCommentParagraph(comment) {
    // Try mark element first
    const mark = this.bodyTarget.querySelector(`mark[data-draft-comment-id="${comment.id}"]`)
    if (mark) {
      const block = mark.closest(BLOCK_SELECTOR)
      if (block) {
        // If block is <li>, insert after parent list to avoid invalid HTML
        if (block.tagName === "LI" && block.parentElement?.matches("ul, ol")) {
          return block.parentElement
        }
        return block
      }
    }
    // Fallback to paragraph_index
    if (comment.paragraph_index != null) {
      const blocks = this.bodyTarget.querySelectorAll(BLOCK_SELECTOR)
      const block = blocks[comment.paragraph_index]
      if (block) {
        if (block.tagName === "LI" && block.parentElement?.matches("ul, ol")) {
          return block.parentElement
        }
        return block
      }
    }
    return null
  }

  addInlineCard(comment) {
    const container = this._findCommentParagraph(comment)
    const card = this._buildInlineCard(comment)

    if (!container) {
      // Last resort: append to end of body
      console.warn(`[draft-review] Could not find paragraph for comment ${comment.id}`)
      this.bodyTarget.appendChild(card)
    } else {
      // Insert after paragraph, but after any existing inline cards for the same paragraph
      let insertAfter = container
      let next = container.nextElementSibling
      while (next && next.classList.contains("draft-inline-comment")) {
        insertAfter = next
        next = next.nextElementSibling
      }
      insertAfter.after(card)
    }

    // Trigger expand animation
    requestAnimationFrame(() => card.classList.add("visible"))

    // Show FAB if needed
    this._updateFabVisibility()
  }

  _buildInlineCard(comment) {
    const card = document.createElement("div")
    card.className = "draft-inline-comment"
    card.setAttribute("data-inline-comment-id", String(comment.id))
    // Dynamic colors via inline JS; layout from CSS class
    card.style.background = "rgba(176, 74, 50, 0.03)"

    const ht = comment.highlighted_text || ""

    // Quoted highlight preview
    if (ht) {
      const quote = document.createElement("div")
      Object.assign(quote.style, {
        fontStyle: "italic", color: "#9CA3AF", fontSize: "11px",
        overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
        marginBottom: "4px"
      })
      quote.textContent = `\u201C${ht.length > 60 ? ht.substring(0, 60) + "\u2026" : ht}\u201D`
      card.appendChild(quote)
    }

    // Author + time row
    const meta = document.createElement("div")
    Object.assign(meta.style, { display: "flex", alignItems: "center", gap: "6px", marginBottom: "2px" })
    if (comment.avatar_url) {
      const avatar = document.createElement("img")
      avatar.src = comment.avatar_url
      Object.assign(avatar.style, { width: "18px", height: "18px", borderRadius: "50%", objectFit: "cover", flexShrink: "0" })
      avatar.alt = comment.author_name || "Anonymous"
      meta.appendChild(avatar)
    }
    const author = document.createElement("span")
    Object.assign(author.style, { fontWeight: "600", color: "#1F2937", fontSize: "12px" })
    author.textContent = comment.author_name || "Anonymous"
    meta.appendChild(author)
    const time = document.createElement("span")
    Object.assign(time.style, { color: "#9CA3AF", fontSize: "10px" })
    time.textContent = comment.created_at ? timeAgo(comment.created_at) : "just now"
    meta.appendChild(time)
    card.appendChild(meta)

    // Comment body
    const bodyEl = document.createElement("div")
    bodyEl.className = "ann-body"
    Object.assign(bodyEl.style, { color: "#374151", fontSize: "13px" })
    bodyEl.textContent = comment.body || ""
    card.appendChild(bodyEl)

    // Edit/delete actions if current user owns this comment
    if (this.hasCurrentUserIdValue && comment.user_id === this.currentUserIdValue) {
      this._buildActionButtons(card, comment)
    }

    return card
  }

  // === Comment Count Badges (mobile) ===

  _renderAllBadges() {
    if (!this.hasBodyTarget) return
    // Collect all paragraphs that have inline cards after them
    const seen = new Set()
    const cards = this.bodyTarget.querySelectorAll(".draft-inline-comment")
    cards.forEach(card => {
      // Walk backward to find the anchor paragraph
      let prev = card.previousElementSibling
      while (prev && prev.classList.contains("draft-inline-comment")) {
        prev = prev.previousElementSibling
      }
      if (prev && !seen.has(prev)) {
        seen.add(prev)
        this._updateBadgeForParagraph(prev)
      }
    })
  }

  _updateBadgeForParagraph(paragraphEl) {
    if (!paragraphEl) return

    // Count inline card siblings immediately following this paragraph
    let count = 0
    let next = paragraphEl.nextElementSibling
    while (next && next.classList.contains("draft-inline-comment")) {
      count++
      next = next.nextElementSibling
    }

    // Find the first <mark> in this paragraph to place the badge
    const firstMark = paragraphEl.querySelector("mark.draft-highlight")
    if (!firstMark) return

    // Remove existing badge
    const existing = firstMark.querySelector(".draft-comment-badge")
    if (existing) existing.remove()

    if (count > 0) {
      const badge = document.createElement("sup")
      badge.className = "draft-comment-badge"
      Object.assign(badge.style, {
        fontSize: "9px",
        fontWeight: "700",
        color: "#B04A32",
        marginLeft: "1px",
        verticalAlign: "super",
        pointerEvents: "none"
      })
      badge.textContent = String(count)
      firstMark.appendChild(badge)
    }
  }

  // === FAB: Jump to Next Comment (mobile) ===

  jumpToNextComment() {
    const cards = Array.from(this.bodyTarget.querySelectorAll(".draft-inline-comment"))
    if (cards.length === 0) return

    // Find next card below 60% of viewport (so after scrollIntoView centers a card, the next click advances)
    const threshold = window.scrollY + window.innerHeight * 0.6
    let nextIdx = cards.findIndex(c => {
      const rect = c.getBoundingClientRect()
      return rect.top + window.scrollY > threshold
    })
    if (nextIdx === -1) nextIdx = 0 // wrap to first

    const card = cards[nextIdx]
    card.scrollIntoView({ behavior: "smooth", block: "center" })
    // Flash the card
    const origBg = card.style.background
    card.style.background = "rgba(176, 74, 50, 0.12)"
    setTimeout(() => { card.style.background = origBg }, 800)
  }

  _updateFabVisibility() {
    if (!this.hasFabTarget) return
    const hasCards = this.bodyTarget.querySelectorAll(".draft-inline-comment").length > 0
    if (hasCards) {
      // Switch from hidden to flex — lg:hidden still prevents display on desktop
      this.fabTarget.classList.remove("hidden")
      this.fabTarget.classList.add("flex")
    } else {
      this.fabTarget.classList.remove("flex")
      this.fabTarget.classList.add("hidden")
    }
  }

  // === Interaction: highlight <-> annotation ===

  focusAnnotation(commentId) {
    // Mobile: scroll to inline card
    if (this._isMobile) {
      const card = this.bodyTarget.querySelector(`.draft-inline-comment[data-inline-comment-id="${commentId}"]`)
      if (!card) return
      card.scrollIntoView({ behavior: "smooth", block: "nearest" })
      // Flash effect
      const origBg = card.style.background
      card.style.background = "rgba(176, 74, 50, 0.12)"
      setTimeout(() => { card.style.background = origBg }, 1200)
      return
    }

    // Desktop: focus annotation card in margin
    if (!this.hasAnnotationsTarget) return

    // Remove previous focus
    this.annotationsTarget.querySelectorAll(".draft-annotation-focused").forEach(el => {
      el.classList.remove("draft-annotation-focused")
      el.style.borderColor = "#E5E7EB"
      el.style.boxShadow = "0 1px 3px rgba(0,0,0,0.06)"
    })

    const card = this.annotationsTarget.querySelector(`[data-annotation-id="${commentId}"]`)
    if (!card) return

    card.classList.add("draft-annotation-focused")
    card.style.borderColor = "#B04A32"
    card.style.boxShadow = "0 2px 8px rgba(176, 74, 50, 0.15)"

    card.scrollIntoView({ behavior: "smooth", block: "nearest" })
  }

  focusHighlight(commentId) {
    const marks = this.bodyTarget.querySelectorAll(`mark[data-draft-comment-id="${commentId}"]`)
    if (!marks.length) return

    // Brief flash effect on all segments
    marks.forEach(m => { m.style.background = "rgba(176, 74, 50, 0.3)" })
    setTimeout(() => {
      marks.forEach(m => { m.style.background = "rgba(176, 74, 50, 0.12)" })
    }, 1000)

    marks[0].scrollIntoView({ behavior: "smooth", block: "center" })
  }

  highlightMark(commentId, active) {
    const marks = this.bodyTarget.querySelectorAll(`mark[data-draft-comment-id="${commentId}"]`)
    marks.forEach(m => {
      m.style.background = active
        ? "rgba(176, 74, 50, 0.25)"
        : "rgba(176, 74, 50, 0.12)"
    })
  }

  // === Comment Actions (Edit / Delete) — shared by both card types ===

  _buildActionButtons(card, comment) {
    const actions = document.createElement("div")
    actions.setAttribute("data-action", "true")
    Object.assign(actions.style, { display: "flex", gap: "8px", marginTop: "4px", fontSize: "11px" })

    const editBtn = document.createElement("button")
    editBtn.textContent = "Edit"
    editBtn.type = "button"
    Object.assign(editBtn.style, { background: "none", border: "none", color: "#6B7280", cursor: "pointer", padding: "0", fontSize: "11px" })
    editBtn.addEventListener("mouseenter", () => { editBtn.style.color = "#B04A32" })
    editBtn.addEventListener("mouseleave", () => { editBtn.style.color = "#6B7280" })
    editBtn.addEventListener("click", (e) => { e.stopPropagation(); this._startEditComment(card, comment) })
    actions.appendChild(editBtn)

    const deleteBtn = document.createElement("button")
    deleteBtn.textContent = "Delete"
    deleteBtn.type = "button"
    Object.assign(deleteBtn.style, { background: "none", border: "none", color: "#6B7280", cursor: "pointer", padding: "0", fontSize: "11px" })
    deleteBtn.addEventListener("mouseenter", () => { deleteBtn.style.color = "#DC2626" })
    deleteBtn.addEventListener("mouseleave", () => { deleteBtn.style.color = "#6B7280" })
    deleteBtn.addEventListener("click", (e) => { e.stopPropagation(); this._deleteComment(comment.id) })
    actions.appendChild(deleteBtn)

    card.appendChild(actions)
  }

  async _deleteComment(commentId) {
    const url = this.commentUrlTemplateValue.replace("{id}", commentId)
    try {
      const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
      const response = await fetch(url, {
        method: "DELETE",
        headers: { "Accept": "application/json", "X-CSRF-Token": csrfToken }
      })
      if (!response.ok) return

      // Remove highlight marks (unwrap text back into parent) — may be multiple segments
      const marks = this.bodyTarget.querySelectorAll(`mark[data-draft-comment-id="${commentId}"]`)
      marks.forEach(mark => {
        const parent = mark.parentNode
        while (mark.firstChild) parent.insertBefore(mark.firstChild, mark)
        mark.remove()
        if (parent) parent.normalize()
      })

      // Remove annotation card (desktop)
      const card = this.hasAnnotationsTarget && this.annotationsTarget.querySelector(`[data-annotation-id="${commentId}"]`)
      if (card) card.remove()

      // Remove mobile list item (fallback list)
      const listItem = this.hasCommentsListTarget && this.commentsListTarget.querySelector(`[data-draft-comment-id="${commentId}"]`)
      if (listItem) listItem.remove()

      // Remove inline card (mobile) and update badge
      const inlineCard = this.bodyTarget.querySelector(`.draft-inline-comment[data-inline-comment-id="${commentId}"]`)
      if (inlineCard) {
        // Find the anchor paragraph before removal
        let prev = inlineCard.previousElementSibling
        while (prev && prev.classList.contains("draft-inline-comment")) {
          prev = prev.previousElementSibling
        }
        inlineCard.remove()
        if (prev) this._updateBadgeForParagraph(prev)
        this._updateFabVisibility()
      }

      this._updateMobileCount()
      this.comments = this.comments.filter(c => c.id !== commentId)
      this.repositionAnnotations()
    } catch {
      // Network error — silently fail
    }
  }

  async _startEditComment(card, comment) {
    const bodyEl = card.querySelector(".ann-body")
    if (!bodyEl || bodyEl.dataset.editing === "true") return
    bodyEl.dataset.editing = "true"
    const originalText = comment.body

    // Replace body text with textarea
    const textarea = document.createElement("textarea")
    textarea.value = originalText
    Object.assign(textarea.style, { width: "100%", minHeight: "50px", padding: "4px", border: "1px solid #D1D5DB", borderRadius: "4px", fontSize: "12px", fontFamily: "inherit", resize: "vertical", boxSizing: "border-box" })
    bodyEl.textContent = ""
    bodyEl.appendChild(textarea)
    textarea.focus()

    // Save/cancel buttons
    const btnRow = document.createElement("div")
    Object.assign(btnRow.style, { display: "flex", gap: "6px", marginTop: "4px" })
    btnRow.setAttribute("data-action", "true")

    const saveBtn = document.createElement("button")
    saveBtn.textContent = "Save"
    saveBtn.type = "button"
    Object.assign(saveBtn.style, { padding: "2px 8px", background: "#B04A32", color: "white", border: "none", borderRadius: "4px", fontSize: "11px", cursor: "pointer" })

    const cancelBtn = document.createElement("button")
    cancelBtn.textContent = "Cancel"
    cancelBtn.type = "button"
    Object.assign(cancelBtn.style, { padding: "2px 8px", background: "white", color: "#6B7280", border: "1px solid #D1D5DB", borderRadius: "4px", fontSize: "11px", cursor: "pointer" })

    const revert = () => {
      bodyEl.textContent = originalText
      delete bodyEl.dataset.editing
      btnRow.remove()
    }

    cancelBtn.addEventListener("click", (e) => { e.stopPropagation(); revert() })

    saveBtn.addEventListener("click", async (e) => {
      e.stopPropagation()
      const newBody = textarea.value.trim()
      if (!newBody) return
      saveBtn.disabled = true
      saveBtn.textContent = "Saving..."

      try {
        const url = this.commentUrlTemplateValue.replace("{id}", comment.id)
        const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
        const response = await fetch(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "Accept": "application/json", "X-CSRF-Token": csrfToken },
          body: JSON.stringify({ body: newBody })
        })
        if (!response.ok) { saveBtn.disabled = false; saveBtn.textContent = "Save"; return }

        const updated = await response.json()
        comment.body = updated.body
        bodyEl.textContent = updated.body
        delete bodyEl.dataset.editing
        btnRow.remove()

        // Update mobile list item body (fallback list)
        const listItem = this.hasCommentsListTarget && this.commentsListTarget.querySelector(`[data-draft-comment-id="${comment.id}"]`)
        if (listItem) {
          const listBody = listItem.querySelector("p:nth-child(2)")
          if (listBody) listBody.textContent = updated.body
        }
      } catch {
        saveBtn.disabled = false
        saveBtn.textContent = "Save"
      }
    })

    btnRow.appendChild(saveBtn)
    btnRow.appendChild(cancelBtn)
    bodyEl.after(btnRow)
  }

  // === Overall Comments ===

  async saveOverallComment() {
    if (!this.hasOverallTextareaTarget) return

    const body = this.overallTextareaTarget.value.trim()
    if (!body) return

    const btn = this.hasOverallSaveBtnTarget ? this.overallSaveBtnTarget : null
    if (btn) { btn.disabled = true; btn.textContent = "Saving..." }
    this._hideOverallError()

    try {
      const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
      const response = await fetch(this.postUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": csrfToken
        },
        body: JSON.stringify({ body })
      })

      if (!response.ok) {
        const data = await response.json()
        if (data.error === "login_required") {
          window.location.href = data.login_url
          return
        }
        this._showOverallError(data.messages ? data.messages.join(", ") : "Something went wrong. Please try again.")
        return
      }

      const comment = await response.json()
      this._appendOverallCard(comment)
      this.overallTextareaTarget.value = ""
      // Reset autosize height
      this.overallTextareaTarget.style.height = "auto"
      this.overallTextareaTarget.dispatchEvent(new Event("input"))
    } catch {
      this._showOverallError("Could not save comment. Check your connection.")
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "Save" }
    }
  }

  _appendOverallCard(comment) {
    if (!this.hasOverallThreadTarget) return

    const card = document.createElement("div")
    card.className = "flex gap-3 text-sm"
    card.setAttribute("data-overall-comment-id", comment.id)
    card.setAttribute("data-overall-comment-user", comment.user_id)

    const inner = document.createElement("div")
    inner.className = "flex-1 min-w-0"

    const header = document.createElement("div")
    header.className = "flex items-baseline gap-2 mb-0.5"
    const authorSpan = document.createElement("span")
    authorSpan.className = "font-medium text-earth-dark"
    authorSpan.textContent = comment.author_name
    const timeEl = document.createElement("time")
    timeEl.className = "text-xs text-hills"
    timeEl.setAttribute("datetime", comment.created_at)
    timeEl.textContent = "just now"
    header.appendChild(authorSpan)
    header.appendChild(timeEl)
    inner.appendChild(header)

    const bodyEl = document.createElement("p")
    bodyEl.className = "text-earth whitespace-pre-wrap break-words overall-comment-body"
    bodyEl.textContent = comment.body
    inner.appendChild(bodyEl)

    // Add edit/delete if current user owns this comment
    if (this.hasCurrentUserIdValue && comment.user_id === this.currentUserIdValue) {
      const actions = document.createElement("div")
      actions.className = "mt-1 flex gap-2 overall-comment-actions"

      const editBtn = document.createElement("button")
      editBtn.type = "button"
      editBtn.className = "text-xs text-hills hover:text-earth-dark"
      editBtn.textContent = "Edit"
      editBtn.setAttribute("data-action", "draft-review#editOverallComment")
      editBtn.setAttribute("data-comment-id", comment.id)
      actions.appendChild(editBtn)

      const deleteBtn = document.createElement("button")
      deleteBtn.type = "button"
      deleteBtn.className = "text-xs text-hills hover:text-bridge"
      deleteBtn.textContent = "Delete"
      deleteBtn.setAttribute("data-action", "draft-review#deleteOverallComment")
      deleteBtn.setAttribute("data-comment-id", comment.id)
      actions.appendChild(deleteBtn)

      inner.appendChild(actions)
    }

    card.appendChild(inner)
    this.overallThreadTarget.appendChild(card)
  }

  async editOverallComment(event) {
    const commentId = event.currentTarget.getAttribute("data-comment-id")
    const card = this.overallThreadTarget.querySelector(`[data-overall-comment-id="${commentId}"]`)
    if (!card) return

    const bodyEl = card.querySelector(".overall-comment-body")
    const actionsEl = card.querySelector(".overall-comment-actions")
    if (!bodyEl || bodyEl.dataset.editing === "true") return
    bodyEl.dataset.editing = "true"

    const originalText = bodyEl.textContent
    if (actionsEl) actionsEl.style.display = "none"

    const textarea = document.createElement("textarea")
    textarea.value = originalText
    textarea.className = "w-full text-sm border border-fog-dark/30 rounded-md px-2 py-1 text-earth-dark resize-none"
    textarea.style.minHeight = "50px"
    bodyEl.textContent = ""
    bodyEl.appendChild(textarea)
    textarea.focus()

    const btnRow = document.createElement("div")
    btnRow.className = "flex gap-2 mt-1"

    const saveBtn = document.createElement("button")
    saveBtn.type = "button"
    saveBtn.textContent = "Save"
    saveBtn.className = "text-xs px-2 py-0.5 bg-bridge text-white rounded"

    const cancelBtn = document.createElement("button")
    cancelBtn.type = "button"
    cancelBtn.textContent = "Cancel"
    cancelBtn.className = "text-xs px-2 py-0.5 border border-fog-dark/30 text-hills rounded"

    const revert = () => {
      bodyEl.textContent = originalText
      delete bodyEl.dataset.editing
      btnRow.remove()
      if (actionsEl) actionsEl.style.display = ""
    }

    cancelBtn.addEventListener("click", revert)

    saveBtn.addEventListener("click", async () => {
      const newBody = textarea.value.trim()
      if (!newBody) return
      saveBtn.disabled = true
      saveBtn.textContent = "Saving..."

      try {
        const url = this.commentUrlTemplateValue.replace("{id}", commentId)
        const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
        const response = await fetch(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "Accept": "application/json", "X-CSRF-Token": csrfToken },
          body: JSON.stringify({ body: newBody })
        })
        if (!response.ok) { saveBtn.disabled = false; saveBtn.textContent = "Save"; return }

        const updated = await response.json()
        bodyEl.textContent = updated.body
        delete bodyEl.dataset.editing
        btnRow.remove()
        if (actionsEl) actionsEl.style.display = ""
      } catch {
        saveBtn.disabled = false
        saveBtn.textContent = "Save"
      }
    })

    btnRow.appendChild(saveBtn)
    btnRow.appendChild(cancelBtn)
    bodyEl.after(btnRow)
  }

  async deleteOverallComment(event) {
    const commentId = event.currentTarget.getAttribute("data-comment-id")
    const card = this.overallThreadTarget.querySelector(`[data-overall-comment-id="${commentId}"]`)
    if (!card) return

    try {
      const url = this.commentUrlTemplateValue.replace("{id}", commentId)
      const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
      const response = await fetch(url, {
        method: "DELETE",
        headers: { "Accept": "application/json", "X-CSRF-Token": csrfToken }
      })
      if (!response.ok) {
        this._showOverallError("Could not delete comment. Please try again.")
        return
      }
      card.remove()
    } catch {
      this._showOverallError("Could not delete comment. Please try again.")
    }
  }

  _showOverallError(message) {
    if (this.hasOverallErrorTarget) {
      this.overallErrorTarget.textContent = message
      this.overallErrorTarget.classList.remove("hidden")
    }
  }

  _hideOverallError() {
    if (this.hasOverallErrorTarget) {
      this.overallErrorTarget.classList.add("hidden")
    }
  }

  // === Mobile fallback: bottom list (kept for no-JS, hidden when inline cards render) ===

  addCommentToList(comment) {
    if (!this.hasCommentsListTarget) return
    // Overall comments are shown in the banner, not the mobile list
    if (!comment.highlighted_text) return
    const container = this.commentsListTarget

    let heading = container.querySelector("h3")
    if (!heading) {
      heading = document.createElement("h3")
      heading.className = "text-lg font-semibold text-earth-dark mb-4"
      heading.textContent = "Inline Comments (1)"
      container.appendChild(heading)

      const list = document.createElement("div")
      list.className = "space-y-4"
      container.appendChild(list)
    } else {
      this._updateMobileCount()
    }

    const list = container.querySelector("div.space-y-4") || container
    const card = document.createElement("div")
    card.className = "border-l-2 pl-4 py-2"
    card.style.borderColor = "rgba(176, 74, 50, 0.4)"
    card.setAttribute("data-draft-comment-id", comment.id)

    const quote = document.createElement("p")
    quote.className = "text-sm italic mb-1"
    quote.style.color = "#6B7280"
    const highlightPreview = comment.highlighted_text.length > 80
      ? comment.highlighted_text.substring(0, 80) + "..."
      : comment.highlighted_text
    quote.textContent = `"${highlightPreview}"`
    card.appendChild(quote)

    const body = document.createElement("p")
    body.className = "mb-1"
    body.style.color = "#1F2937"
    body.textContent = comment.body
    card.appendChild(body)

    const meta = document.createElement("p")
    meta.className = "text-xs"
    meta.style.color = "#6B7280"
    const author = document.createElement("span")
    author.className = "font-medium"
    author.textContent = comment.author_name
    meta.appendChild(author)
    meta.appendChild(document.createTextNode(" \u00b7 just now"))
    card.appendChild(meta)

    list.appendChild(card)
  }

  _updateMobileCount() {
    if (!this.hasCommentsListTarget) return
    const heading = this.commentsListTarget.querySelector("h3")
    if (!heading) return
    const items = this.commentsListTarget.querySelectorAll("[data-draft-comment-id]")
    heading.textContent = `Inline Comments (${items.length})`
  }
}
