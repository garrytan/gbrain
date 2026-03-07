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
 * Find text nodes containing searchText within a container, using TreeWalker
 * to concatenate all text nodes for cross-node matching.
 *
 * Returns segments array to support matches that span across element boundaries
 * (e.g., text crossing <a>, <strong>, <em> tags).
 *
 * @param {Element} container - DOM element to search within
 * @param {string} searchText - text to find
 * @returns {{ node: Text, startOffset: number, endOffset: number, segments: Array<{node: Text, startOffset: number, endOffset: number}> } | null}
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

  const matchEnd = idx + searchText.length
  const segments = []

  for (let i = 0; i < nodes.length; i++) {
    const nodeStart = nodes[i].start
    const nodeEnd = nodeStart + nodes[i].node.textContent.length
    if (nodeEnd <= idx) continue
    if (nodeStart >= matchEnd) break
    segments.push({
      node: nodes[i].node,
      startOffset: Math.max(0, idx - nodeStart),
      endOffset: Math.min(nodes[i].node.textContent.length, matchEnd - nodeStart)
    })
  }

  if (segments.length === 0) return null

  // Backward compatible: first segment's props + segments array
  return {
    node: segments[0].node,
    startOffset: segments[0].startOffset,
    endOffset: segments[0].endOffset,
    segments
  }
}

// ── Highlight wrapping ────────────────────────────────────

/**
 * Wrap text with <mark> elements for highlight display.
 * Handles cross-element selections by wrapping each text node segment individually.
 *
 * @param {Text} textNode - the text node containing the match (first segment)
 * @param {number} startOffset - start offset within textNode
 * @param {number} endOffset - end offset within textNode
 * @param {number|string} commentId - comment ID for data attribute
 * @param {{ onClick?: Function, segments?: Array<{node: Text, startOffset: number, endOffset: number}> }} options
 * @returns {Element|null} the first created mark element, or null on failure
 */
export function wrapWithMark(textNode, startOffset, endOffset, commentId, { onClick, segments } = {}) {
  const segs = segments || [{ node: textNode, startOffset, endOffset }]
  const marks = []

  for (const seg of segs) {
    try {
      const range = document.createRange()
      range.setStart(seg.node, seg.startOffset)
      range.setEnd(seg.node, seg.endOffset)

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
      marks.push(mark)
    } catch {
      // Skip segments that fail (e.g., already wrapped)
    }
  }

  return marks[0] || null
}

// ── Annotation card building ──────────────────────────────

/**
 * Build a margin annotation card DOM element for a comment.
 *
 * @param {Object} comment - { id, body, highlighted_text, author_name, avatar_url, created_at }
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

  // Author row (avatar + name)
  const authorRow = document.createElement("div")
  Object.assign(authorRow.style, { display: "flex", alignItems: "center", gap: "6px", marginBottom: "2px" })
  if (comment.avatar_url) {
    const avatar = document.createElement("img")
    avatar.src = comment.avatar_url
    Object.assign(avatar.style, { width: "20px", height: "20px", borderRadius: "50%", objectFit: "cover", flexShrink: "0" })
    avatar.alt = authorName
    authorRow.appendChild(avatar)
  } else {
    const fallback = document.createElement("div")
    Object.assign(fallback.style, { width: "20px", height: "20px", borderRadius: "50%", backgroundColor: "#F3F4F6", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: "0" })
    fallback.innerHTML = `<svg style="width:10px;height:10px;color:#9CA3AF" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/></svg>`
    authorRow.appendChild(fallback)
  }
  const author = document.createElement("span")
  Object.assign(author.style, { fontWeight: "600", color: "#1F2937", fontSize: "12px" })
  author.textContent = authorName
  authorRow.appendChild(author)
  card.appendChild(authorRow)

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
