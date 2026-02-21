import { Controller } from "@hotwired/stimulus"

// Manages text-selection-triggered image generation for article sections.
//
// On mouseup in body textarea:
//   - If selection >= 10 chars, show flyout (desktop) or bar (mobile)
//   - On "Generate" click: dispatch event to ai_image_controller with section text
//
// Flyout: speech bubble to the right of textarea (desktop >= 768px)
// Bar: fixed bottom bar (mobile < 768px)

const MIN_SELECTION_LENGTH = 10

// Pure function: find {{media_suggestion_prompt:...}} tag surrounding cursor position
export function findSurroundingTag(text, pos) {
  const pattern = /\{\{media_suggestion_prompt:(.*?)\}\}/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (pos >= start && pos <= end) {
      return {
        start,
        end,
        prompt: match[1],
        fullTag: match[0]
      }
    }
  }
  return null
}

export default class extends Controller {
  static targets = ["textarea", "flyout", "mobileBar"]

  connect() {
    this._mirror = null
    this._selectedText = ""
    this._insertPosition = 0
    this._mediaSuggestionPrompt = null

    this._onMouseup = this._handleMouseup.bind(this)
    this._onKeydown = this._handleKeydown.bind(this)
    this._onClickOutside = this._handleClickOutside.bind(this)
    this._onCursorMove = this._handleCursorMove.bind(this)

    if (this.hasTextareaTarget) {
      this.textareaTarget.addEventListener("mouseup", this._onMouseup)
      this.textareaTarget.addEventListener("keydown", this._onKeydown)
      this.textareaTarget.addEventListener("click", this._onCursorMove)
      this.textareaTarget.addEventListener("keyup", this._onCursorMove)
    }

    document.addEventListener("click", this._onClickOutside)
    this._createMirror()
  }

  disconnect() {
    if (this.hasTextareaTarget) {
      this.textareaTarget.removeEventListener("mouseup", this._onMouseup)
      this.textareaTarget.removeEventListener("keydown", this._onKeydown)
      this.textareaTarget.removeEventListener("click", this._onCursorMove)
      this.textareaTarget.removeEventListener("keyup", this._onCursorMove)
    }
    document.removeEventListener("click", this._onClickOutside)
    if (this._mirror) this._mirror.remove()
  }

  // ─── Event handlers ───

  _handleMouseup() {
    // Defer to let browser finalize selection
    requestAnimationFrame(() => this._checkSelection())
  }

  _handleKeydown(e) {
    if (e.key === "Escape") this._dismiss()
  }

  _handleClickOutside(e) {
    if (this.hasTextareaTarget && this.textareaTarget.contains(e.target)) return
    if (this.hasFlyoutTarget && this.flyoutTarget.contains(e.target)) return
    if (this.hasMobileBarTarget && this.mobileBarTarget.contains(e.target)) return
    this._dismiss()
  }

  // ─── Cursor-in-tag detection ───

  _handleCursorMove() {
    const textarea = this.hasTextareaTarget ? this.textareaTarget : null
    if (!textarea) return

    // Only check for tags when there's no selection (cursor is a point)
    if (textarea.selectionStart !== textarea.selectionEnd) return

    const tag = findSurroundingTag(textarea.value, textarea.selectionStart)
    if (tag && tag.prompt) {
      this._mediaSuggestionPrompt = tag.prompt
      this._tagStart = tag.start
      this._tagEnd = tag.end
      this._tagFullTag = tag.fullTag
      this._selectedText = tag.prompt
      this._insertPosition = tag.start
      this._positionAndShowFlyout(tag.prompt)
    } else {
      this._mediaSuggestionPrompt = null
    }
  }

  // ─── Selection detection ───

  _checkSelection() {
    const textarea = this.hasTextareaTarget ? this.textareaTarget : null
    if (!textarea) return

    const start = textarea.selectionStart
    const end = textarea.selectionEnd
    const text = textarea.value.substring(start, end).trim()

    if (text.length < MIN_SELECTION_LENGTH) {
      this._dismiss()
      return
    }

    this._mediaSuggestionPrompt = null
    this._selectedText = text
    this._insertPosition = start

    if (this._isMobile()) {
      this._showMobileBar()
    } else {
      this._showFlyout()
    }
  }

  _isMobile() {
    return window.innerWidth < 768
  }

  // ─── Desktop flyout ───

  _positionAndShowFlyout(previewText) {
    if (!this.hasFlyoutTarget) return

    const textarea = this.textareaTarget
    const flyout = this.flyoutTarget

    // Use fixed positioning relative to viewport to avoid overflow clipping
    const textareaRect = textarea.getBoundingClientRect()
    const selectionY = this._measureSelectionViewportY()

    flyout.style.position = "fixed"
    flyout.style.right = "auto"
    flyout.style.left = `${textareaRect.right + 12}px`
    flyout.style.top = `${selectionY}px`
    flyout.style.display = "block"
    flyout.style.opacity = "0"
    flyout.style.transform = "translateX(8px)"

    // Update preview text
    const maxLen = this._isMobile() ? 40 : 60
    const preview = flyout.querySelector("[data-preview]")
    if (preview) {
      preview.textContent = previewText.substring(0, maxLen) + (previewText.length > maxLen ? "..." : "")
    }

    // Animate in
    requestAnimationFrame(() => {
      flyout.style.transition = "opacity 0.15s, transform 0.15s"
      flyout.style.opacity = "1"
      flyout.style.transform = "translateX(0)"
    })

    // Hide mobile bar
    if (this.hasMobileBarTarget) this.mobileBarTarget.style.display = "none"
  }

  _showFlyout() {
    this._positionAndShowFlyout(this._selectedText)
  }

  _measureSelectionViewportY() {
    if (!this._mirror || !this.hasTextareaTarget) return 0

    const textarea = this.textareaTarget
    this._mirror.textContent = textarea.value.substring(0, textarea.selectionStart)

    // Copy textarea styles for accurate measurement
    const styles = window.getComputedStyle(textarea)
    this._mirror.style.width = styles.width
    this._mirror.style.font = styles.font
    this._mirror.style.padding = styles.padding
    this._mirror.style.lineHeight = styles.lineHeight
    this._mirror.style.letterSpacing = styles.letterSpacing
    this._mirror.style.wordWrap = styles.wordWrap
    this._mirror.style.whiteSpace = "pre-wrap"
    this._mirror.style.overflowWrap = "break-word"

    const mirrorHeight = this._mirror.scrollHeight
    const textareaRect = textarea.getBoundingClientRect()

    // Viewport Y = textarea top + text offset within textarea - scroll offset
    return textareaRect.top + mirrorHeight - textarea.scrollTop
  }

  // ─── Mobile bar ───

  _showMobileBar() {
    if (!this.hasMobileBarTarget) return

    const bar = this.mobileBarTarget
    const preview = bar.querySelector("[data-preview]")
    if (preview) {
      preview.textContent = this._selectedText.substring(0, 40) + (this._selectedText.length > 40 ? "..." : "")
    }

    bar.style.display = "flex"
    bar.style.transform = "translateY(100%)"
    requestAnimationFrame(() => {
      bar.style.transition = "transform 0.2s"
      bar.style.transform = "translateY(0)"
    })

    // Add padding to textarea wrapper
    if (this.hasTextareaTarget) {
      this.textareaTarget.parentElement.style.paddingBottom = "56px"
    }

    // Hide desktop flyout
    if (this.hasFlyoutTarget) this.flyoutTarget.style.display = "none"
  }

  // ─── Actions ───

  generateForSection(event) {
    event.preventDefault()

    if (this._mediaSuggestionPrompt) {
      // Direct generation: skip concept brainstorming, use the prompt as-is
      document.dispatchEvent(new CustomEvent("section-image:generate-direct", {
        detail: {
          concept: this._mediaSuggestionPrompt,
          fullTag: this._tagFullTag,
          tagStart: this._tagStart,
          tagEnd: this._tagEnd
        }
      }))
    } else {
      // Normal section mode: brainstorm concepts first
      this.dispatch("generate", {
        detail: {
          sectionText: this._selectedText,
          insertPosition: this._insertPosition
        },
        bubbles: true
      })
    }

    this._dismiss()
  }

  _dismiss() {
    if (this.hasFlyoutTarget) {
      this.flyoutTarget.style.display = "none"
      this.flyoutTarget.style.opacity = "0"
    }
    if (this.hasMobileBarTarget) {
      this.mobileBarTarget.style.display = "none"
      if (this.hasTextareaTarget) {
        this.textareaTarget.parentElement.style.paddingBottom = ""
      }
    }
  }

  // ─── Mirror div for position measurement ───

  _createMirror() {
    if (this._mirror) return

    this._mirror = document.createElement("div")
    this._mirror.style.cssText = "position: absolute; top: -9999px; left: -9999px; visibility: hidden; white-space: pre-wrap; overflow-wrap: break-word;"
    document.body.appendChild(this._mirror)
  }
}
