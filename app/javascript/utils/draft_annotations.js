// Shared utilities for draft review annotations.
// Used by both the Stimulus controller (via importmap) and admin preview (via IIFE bundle).
//
// Architecture:
//   Stimulus controller (draft_review_controller.js)
//     └─ import { findTextNode, ... } from "utils/draft_annotations"
//
//   Admin preview (preview.html.erb)
//     └─ <script src="draft_annotations.js"></script>  (IIFE → window.DraftAnnotations)
//     └─ DraftAnnotations.findTextNode(container, text)

// ── TreeWalker text matching ──────────────────────────────

/**
 * Find a text node containing searchText within a container, using TreeWalker
 * to concatenate all text nodes for cross-node matching.
 *
 * @param {Element} container - DOM element to search within
 * @param {string} searchText - text to find
 * @returns {{ node: Text, startOffset: number, endOffset: number } | null}
 */
export function findTextNode(container, searchText) {
  if (!searchText || !container) return null

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null, false)
  const nodes = []
  let fullText = ""
  let node
  while ((node = walker.nextNode())) {
    nodes.push({ node, start: fullText.length })
    fullText += node.textContent
  }

  const idx = fullText.indexOf(searchText)
  if (idx === -1) return null

  for (let i = 0; i < nodes.length; i++) {
    const nodeStart = nodes[i].start
    const nodeEnd = nodeStart + nodes[i].node.textContent.length
    if (idx >= nodeStart && idx < nodeEnd) {
      return {
        node: nodes[i].node,
        startOffset: idx - nodeStart,
        endOffset: Math.min(idx - nodeStart + searchText.length, nodes[i].node.textContent.length)
      }
    }
  }

  return null
}

// ── Highlight wrapping ────────────────────────────────────

/**
 * Wrap a text range with a <mark> element for highlight display.
 *
 * @param {Text} textNode - the text node containing the match
 * @param {number} startOffset - start offset within textNode
 * @param {number} endOffset - end offset within textNode
 * @param {number|string} commentId - comment ID for data attribute
 * @param {{ onClick?: Function }} options - optional click handler
 * @returns {Element|null} the created mark element, or null on failure
 */
export function wrapWithMark(textNode, startOffset, endOffset, commentId, { onClick } = {}) {
  try {
    const range = document.createRange()
    range.setStart(textNode, startOffset)
    range.setEnd(textNode, endOffset)

    const mark = document.createElement("mark")
    mark.className = "draft-highlight"
    mark.setAttribute("data-draft-comment-id", commentId)
    mark.style.background = "rgba(176, 74, 50, 0.12)"
    mark.style.borderBottom = "2px solid rgba(176, 74, 50, 0.4)"
    mark.style.cursor = "pointer"

    if (onClick) {
      mark.addEventListener("click", onClick)
    }

    range.surroundContents(mark)
    return mark
  } catch {
    // Range manipulation can fail if selection crosses element boundaries
    return null
  }
}

// ── Annotation card building ──────────────────────────────

/**
 * Build a margin annotation card DOM element for a comment.
 *
 * @param {Object} comment - { id, body, highlighted_text, author_name, created_at }
 * @param {{ onCardClick?: Function, onHighlightHover?: Function }} options
 * @returns {Element} the card element (not yet appended to DOM)
 */
export function buildAnnotationCard(comment, { onCardClick, onHighlightHover } = {}) {
  const card = document.createElement("div")
  card.className = "draft-annotation-card"
  card.setAttribute("data-annotation-id", String(comment.id))
  Object.assign(card.style, {
    position: "absolute",
    left: "0",
    right: "0",
    background: "white",
    border: "1px solid #E5E7EB",
    borderRadius: "6px",
    padding: "8px 10px",
    fontSize: "13px",
    lineHeight: "1.3",
    boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
    cursor: "pointer",
    transition: "border-color 0.15s, box-shadow 0.15s"
  })

  const ht = comment.highlighted_text || ""
  const highlightPreview = ht.length > 60
    ? ht.substring(0, 60) + "..."
    : ht
  const authorName = comment.author_name || "Anonymous"
  const timeStr = comment.created_at ? timeAgo(comment.created_at) : "just now"

  // Quote line (skip for overall comments with no highlighted text)
  if (ht) {
    const quote = document.createElement("span")
    Object.assign(quote.style, { display: "block", fontStyle: "italic", color: "#9CA3AF", fontSize: "11px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginBottom: "3px" })
    quote.textContent = `\u201C${highlightPreview}\u201D`
    card.appendChild(quote)
  }

  // Author
  const author = document.createElement("span")
  Object.assign(author.style, { display: "block", fontWeight: "600", color: "#1F2937", fontSize: "12px" })
  author.textContent = authorName
  card.appendChild(author)

  // Comment body
  const bodyEl = document.createElement("span")
  bodyEl.className = "ann-body"
  Object.assign(bodyEl.style, { display: "block", color: "#374151", fontSize: "13px", marginBottom: "2px" })
  bodyEl.textContent = comment.body
  card.appendChild(bodyEl)

  // Time
  const time = document.createElement("span")
  Object.assign(time.style, { display: "block", color: "#9CA3AF", fontSize: "10px" })
  time.textContent = timeStr
  card.appendChild(time)

  // Click card → scroll to highlight
  if (onCardClick) {
    card.addEventListener("click", onCardClick)
  }

  // Hover states
  card.addEventListener("mouseenter", () => {
    card.style.borderColor = "#B04A32"
    card.style.boxShadow = "0 2px 8px rgba(176, 74, 50, 0.15)"
    if (onHighlightHover) onHighlightHover(true)
  })
  card.addEventListener("mouseleave", () => {
    if (!card.classList.contains("draft-annotation-focused")) {
      card.style.borderColor = "#E5E7EB"
      card.style.boxShadow = "0 1px 3px rgba(0,0,0,0.06)"
    }
    if (onHighlightHover) onHighlightHover(false)
  })

  return card
}

// ── Annotation positioning ────────────────────────────────

/**
 * Position an annotation card vertically aligned with its highlight mark.
 *
 * @param {Element} card - the annotation card element
 * @param {number|string} commentId - comment ID to find the mark
 * @param {Element} bodyEl - the article body container
 * @param {Element} annotationsContainer - the annotations column
 */
export function positionAnnotation(card, commentId, bodyEl, annotationsContainer) {
  const mark = bodyEl.querySelector(`mark[data-draft-comment-id="${commentId}"]`)
  if (!mark) {
    // No highlight found — stack below last annotation
    const cards = annotationsContainer.querySelectorAll(".draft-annotation-card")
    let lastBottom = 0
    cards.forEach(c => {
      if (c === card) return
      const top = parseInt(c.style.top) || 0
      const bottom = top + c.offsetHeight + 8
      if (bottom > lastBottom) lastBottom = bottom
    })
    card.style.top = `${lastBottom}px`
    return
  }

  const bodyRect = bodyEl.getBoundingClientRect()
  const markRect = mark.getBoundingClientRect()
  const targetTop = markRect.top - bodyRect.top

  card.setAttribute("data-ideal-top", String(targetTop))
  card.style.top = `${targetTop}px`
}

/**
 * Resolve overlapping annotation cards by pushing them down.
 *
 * @param {Element} annotationsContainer - container with .draft-annotation-card children
 * @param {Element} bodyEl - the article body (for recalculating mark positions)
 * @param {number} [gap=8] - pixel gap between cards
 */
export function resolveOverlaps(annotationsContainer, bodyEl, gap = 8) {
  const cards = Array.from(annotationsContainer.querySelectorAll(".draft-annotation-card"))
  if (cards.length === 0) return

  // Recalculate ideal-top from current mark positions
  if (bodyEl) {
    const bodyRect = bodyEl.getBoundingClientRect()
    cards.forEach(card => {
      const commentId = card.getAttribute("data-annotation-id")
      const mark = bodyEl.querySelector(`mark[data-draft-comment-id="${commentId}"]`)
      if (mark) {
        const markRect = mark.getBoundingClientRect()
        card.setAttribute("data-ideal-top", String(markRect.top - bodyRect.top))
      }
    })
  }

  // Sort by ideal top
  cards.sort((a, b) => {
    return (parseFloat(a.getAttribute("data-ideal-top")) || 0) -
           (parseFloat(b.getAttribute("data-ideal-top")) || 0)
  })

  // Push down overlapping cards
  let nextAvailableTop = 0
  cards.forEach(card => {
    const idealTop = parseFloat(card.getAttribute("data-ideal-top")) || 0
    const top = Math.max(idealTop, nextAvailableTop)
    card.style.top = `${top}px`
    nextAvailableTop = top + card.offsetHeight + gap
  })
}

// ── Helpers ───────────────────────────────────────────────

/**
 * Format an ISO date string as a relative time (e.g. "5m ago", "2d ago").
 *
 * @param {string} isoString - ISO 8601 date string
 * @returns {string}
 */
export function timeAgo(isoString) {
  try {
    const date = new Date(isoString)
    const now = new Date()
    const seconds = Math.floor((now - date) / 1000)
    if (seconds < 60) return "just now"
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes}m ago`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours}h ago`
    const days = Math.floor(hours / 24)
    if (days < 30) return `${days}d ago`
    return date.toLocaleDateString()
  } catch {
    return "just now"
  }
}
