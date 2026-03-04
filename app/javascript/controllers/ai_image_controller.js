import { Controller } from "@hotwired/stimulus"
import { ParallelGenerator } from "utils/parallel_generation"
import { insertAtPosition } from "utils/textarea_insert"

// ─────────────────────────────────────────────────────────────────────
// AI Image Controller
//
// Modal interaction model:
//
//   MODAL OPEN (instant)
//     ├── Custom textarea (top) ── Generate → ParallelGenerator
//     │     └── Grays out AI concepts section during generation
//     ├── "or choose an AI suggestion" divider
//     └── AI concepts (bottom) ── Generate Selected → ParallelGenerator
//           └── Grays out custom section during generation
//
// The two paths are mutually exclusive (only one generator at a time).
// generateDirect() uses a separate full-modal spinner for {{media_suggestion_prompt}} tags.
// ─────────────────────────────────────────────────────────────────────

export default class extends Controller {
  static targets = [
    "button", "modal", "modalTitle", "sectionPreview",
    "conceptsContainer", "progressContainer", "progressText", "elapsed",
    "errorContainer", "generateBtn",
    // Custom prompt section
    "customPromptSection", "customTextarea", "customGenerateBtn", "customProgressContainer",
    // Layout
    "divider", "aiConceptsSection", "conceptsLoading"
  ]
  static values = {
    conceptsUrl: String,
    conceptStatusUrl: String,
    generateUrl: String,
    statusUrl: String,
    renderCardUrl: String,
    postId: String
  }

  connect() {
    this.failedConcepts = new Set()
    this.selectedConcepts = new Set()
    this.elapsedTimer = null
    this.pollTimer = null
    this.sectionText = null
    this.generator = null
    this._customGenerating = false

    // Listen for section-image:generate events from the section image controller
    this._onSectionGenerate = (e) => {
      this.sectionText = e.detail.sectionText
      this._sectionInsertPosition = e.detail.insertPosition
      this.generate()
    }
    document.addEventListener("section-image:generate", this._onSectionGenerate)

    // Listen for direct generation (from {{media_suggestion_prompt:...}} tags)
    this._onDirectGenerate = (e) => {
      this.generateDirect(e.detail)
    }
    document.addEventListener("section-image:generate-direct", this._onDirectGenerate)

    // Backdrop click to close modal (bind once to avoid listener leak)
    this._onBackdropClick = (e) => {
      if (e.target === this.modalTarget) this.closeModal()
    }
    this.modalTarget.addEventListener("click", this._onBackdropClick)
  }

  disconnect() {
    this.stopTimers()
    if (this.generator) this.generator.cancel()
    if (this._onSectionGenerate) {
      document.removeEventListener("section-image:generate", this._onSectionGenerate)
    }
    if (this._onDirectGenerate) {
      document.removeEventListener("section-image:generate-direct", this._onDirectGenerate)
    }
    if (this._onBackdropClick) {
      this.modalTarget.removeEventListener("click", this._onBackdropClick)
    }
  }

  // Wire up auto-resize + button enable when textarea target connects
  customTextareaTargetConnected() {
    this.customTextareaTarget.addEventListener("input", () => {
      this._autoResize(this.customTextareaTarget)
      this._updateCustomGenerateButton()
    })
  }

  stopTimers() {
    if (this.elapsedTimer) clearInterval(this.elapsedTimer)
    if (this.pollTimer) clearTimeout(this.pollTimer)
  }

  csrfToken() {
    return document.querySelector('meta[name="csrf-token"]')?.content
  }

  // ─────────────────────────────────────────────────────────
  // Generator guard — prevents two generators running at once
  // ─────────────────────────────────────────────────────────

  _isGenerating() {
    if (!this.generator) return false
    const states = Array.from(this.generator.states.values())
    return states.some(s => s.status !== "complete" && s.status !== "error")
  }

  // ─────────────────────────────────────────────────────────
  // Step 1: Open modal + start concept generation in background
  // ─────────────────────────────────────────────────────────

  async generate(event) {
    // Check for section mode via custom event detail
    if (event?.detail?.sectionText) {
      this.sectionText = event.detail.sectionText
    }

    this.buttonTarget.disabled = true
    this.buttonTarget.innerHTML = `<svg class="animate-spin w-3 h-3 mr-1" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" class="opacity-75" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg> Generating concepts...`

    this.openModal()
    this._showInitialLayout()

    // Update header for section mode
    if (this.sectionText && this.hasModalTitleTarget) {
      this.modalTitleTarget.textContent = "Generate Image for Section"
      if (this.hasSectionPreviewTarget) {
        this.sectionPreviewTarget.textContent = this.sectionText.substring(0, 80) + (this.sectionText.length > 80 ? "..." : "")
        this.sectionPreviewTarget.style.display = "block"
      }
    }

    try {
      const body = {}
      if (this.sectionText) body.section_text = this.sectionText

      const res = await fetch(this.conceptsUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": this.csrfToken()
        },
        body: JSON.stringify(body)
      })
      const data = await res.json()

      if (!res.ok) {
        this._showConceptsError(data.error || "Failed to start concept generation")
        return
      }

      this.pollConcepts(data.cache_key)
    } catch (e) {
      this._showConceptsError("Network error: " + e.message)
    }
  }

  // ─────────────────────────────────────────────────────────
  // Direct generation (from {{media_suggestion_prompt:...}} tags)
  // Skips concept brainstorming, uses the prompt as a single concept
  // ─────────────────────────────────────────────────────────

  generateDirect({ concept, fullTag, tagStart, tagEnd }) {
    this._directTag = fullTag
    this._directTagStart = tagStart
    this._directTagEnd = tagEnd

    this.buttonTarget.disabled = true
    this.buttonTarget.innerHTML = `<svg class="animate-spin w-3 h-3 mr-1" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" class="opacity-75" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg> Generating image...`

    this.openModal()
    this.showLoading("Generating image from suggestion prompt...")

    if (this.hasModalTitleTarget) {
      this.modalTitleTarget.textContent = "Generating from Suggestion"
    }

    this.generator = this._createSingleConceptGenerator(concept, {
      onProgress: (_concept, state) => {
        this.progressTextTarget.textContent = `Generating... ${state.elapsed}s`
      },
      onComplete: (_concept, state) => {
        if (state.mediaId) {
          this._insertMediaCard(state.mediaId)
          this._onDirectComplete(state.mediaId, state.cacheKey)
        }
      },
      onError: (_concept, state) => {
        this.showError(state.error || "Image generation failed")
      },
      onAllDone: () => {
        const states = this.generator ? Array.from(this.generator.states.values()) : []
        const completed = states.filter(s => s.status === "complete").length
        if (completed > 0) {
          this.showToast("Image generated from suggestion")
          setTimeout(() => this.closeModal(), 2000)
        }
      }
    })

    this.generator.generateAll([concept], null)
  }

  async _onDirectComplete(mediaId, cacheKey) {
    const textarea = document.getElementById("post-body-textarea")
    if (!textarea) return

    // Poll for caption
    let caption = null
    if (cacheKey) {
      caption = await this._pollCaption(cacheKey, 30000)
    }

    const embedTag = caption
      ? `{{media:${mediaId}|${caption}}}`
      : `{{media:${mediaId}}}`

    // Re-find the tag by string match (not stale positions)
    const currentText = textarea.value
    const tagIndex = currentText.indexOf(this._directTag)
    if (tagIndex === -1) return // Tag was edited/removed — don't replace

    // Replace the tag with the embed
    const before = currentText.substring(0, tagIndex)
    const after = currentText.substring(tagIndex + this._directTag.length)
    textarea.value = before + embedTag + after

    // Trigger input event so other controllers notice
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
  }

  // ─────────────────────────────────────────────────────────
  // Custom prompt generation (top textarea → immediate generate)
  // ─────────────────────────────────────────────────────────

  generateCustom() {
    if (this._isGenerating()) return

    const text = this.customTextareaTarget.value.trim()
    if (!text) return

    this._customGenerating = true

    // Disable custom textarea and button
    this.customTextareaTarget.readOnly = true
    this.customGenerateBtnTarget.disabled = true
    this.customGenerateBtnTarget.innerHTML = `<svg class="animate-spin" style="width:14px;height:14px;display:inline-block;vertical-align:middle;margin-right:4px;" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" class="opacity-75" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg> Generating...`

    // Show progress below textarea
    if (this.hasCustomProgressContainerTarget) {
      this.customProgressContainerTarget.style.display = "flex"
    }

    // Gray out AI concepts section
    if (this.hasAiConceptsSectionTarget) {
      this.aiConceptsSectionTarget.style.opacity = "0.4"
      this.aiConceptsSectionTarget.style.pointerEvents = "none"
    }

    this.generator = this._createSingleConceptGenerator(text, {
      onProgress: (_concept, state) => {
        if (this.hasCustomProgressContainerTarget) {
          const span = this.customProgressContainerTarget.querySelector("span")
          if (span) span.textContent = `Generating... ${state.elapsed}s`
        }
      },
      onComplete: (_concept, state) => {
        if (state.mediaId) {
          this._insertMediaCard(state.mediaId)
          if (this.sectionText && this._sectionInsertPosition != null) {
            this._pollCaptionAndInsert(state.mediaId, state.cacheKey)
          }
        }
      },
      onError: (_concept, state) => {
        this._resetCustomGenerating()
        this.showError(state.error || "Image generation failed")
      },
      onAllDone: () => {
        const states = this.generator ? Array.from(this.generator.states.values()) : []
        const completed = states.filter(s => s.status === "complete").length
        if (completed > 0) {
          this.showToast("Image generated")
          setTimeout(() => this.closeModal(), 2000)
        } else {
          this._resetCustomGenerating()
        }
      }
    })

    this.generator.generateAll([text], this.sectionText)
  }

  _resetCustomGenerating() {
    this._customGenerating = false
    if (this.hasCustomTextareaTarget) {
      this.customTextareaTarget.readOnly = false
    }
    this._updateCustomGenerateButton()
    if (this.hasCustomGenerateBtnTarget) {
      this.customGenerateBtnTarget.textContent = "Generate"
    }
    if (this.hasCustomProgressContainerTarget) {
      this.customProgressContainerTarget.style.display = "none"
    }
    // Re-enable AI concepts
    if (this.hasAiConceptsSectionTarget) {
      this.aiConceptsSectionTarget.style.opacity = "1"
      this.aiConceptsSectionTarget.style.pointerEvents = "auto"
    }
  }

  // ─────────────────────────────────────────────────────────
  // Shared helper: create a ParallelGenerator for a single concept
  // Used by both generateDirect() and generateCustom() to DRY callbacks
  // ─────────────────────────────────────────────────────────

  _createSingleConceptGenerator(concept, { onProgress, onComplete, onError, onAllDone }) {
    return new ParallelGenerator({
      generateUrl: this.generateUrlValue,
      statusUrl: this.statusUrlValue.replace("MEDIA_ID", ":media_id"),
      csrfToken: this.csrfToken(),
      renderCardUrl: this.renderCardUrlValue.replace("MEDIA_ID", ":media_id"),
      onProgress,
      onComplete,
      onError,
      onAllDone
    })
  }

  // ─────────────────────────────────────────────────────────
  // Step 2: Poll for concepts
  // ─────────────────────────────────────────────────────────

  pollConcepts(cacheKey) {
    let attempts = 0
    const maxAttempts = 90

    const poll = async () => {
      attempts++
      try {
        const res = await fetch(`${this.conceptStatusUrlValue}?cache_key=${encodeURIComponent(cacheKey)}`, {
          headers: { "Accept": "application/json" }
        })
        const data = await res.json()

        if (data.status === "ready" && data.concepts) {
          this.showConcepts(data.concepts)
          return
        } else if (data.status === "error") {
          this._showConceptsError(data.error || "Concept generation failed")
          return
        } else if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          this._showConceptsError("Concept generation timed out. Please try again.")
        }
      } catch (e) {
        if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          this._showConceptsError("Network error: " + e.message)
        }
      }
    }
    poll()
  }

  // ─────────────────────────────────────────────────────────
  // Step 3: Show concept cards with checkboxes
  // ─────────────────────────────────────────────────────────

  showConcepts(concepts) {
    // Hide loading indicator
    if (this.hasConceptsLoadingTarget) this.conceptsLoadingTarget.style.display = "none"

    this.conceptsContainerTarget.innerHTML = ""
    this.selectedConcepts.clear()

    // Add concept cards with staggered fade-in
    concepts.forEach((concept, index) => {
      const card = this._createConceptCard(concept)
      card.style.opacity = "0"
      card.style.transform = "translateY(8px)"
      this.conceptsContainerTarget.appendChild(card)

      setTimeout(() => {
        card.style.transition = "opacity 0.2s ease, transform 0.2s ease"
        card.style.opacity = "1"
        card.style.transform = "translateY(0)"
      }, index * 150)
    })

    this.conceptsContainerTarget.style.display = "block"

    // Show generate button after last card animates in
    if (this.hasGenerateBtnTarget) {
      setTimeout(() => {
        this.generateBtnTarget.style.display = "block"
        this._updateGenerateButton()
      }, concepts.length * 150)
    }

    this.resetButton()
  }

  _createConceptCard(concept) {
    const card = document.createElement("div")
    card.style.cssText = "padding: 10px 12px; border: 1px solid var(--fog-dark, #C9C5C0); border-radius: 6px; margin-bottom: 8px; cursor: pointer; transition: border-color 0.15s, background 0.15s; display: flex; align-items: flex-start; gap: 10px;"

    const checkbox = document.createElement("input")
    checkbox.type = "checkbox"
    checkbox.style.cssText = "accent-color: var(--bridge, #B04A32); margin-top: 2px; flex-shrink: 0; cursor: pointer;"

    const text = document.createElement("div")
    text.style.cssText = "font-size: 13px; color: var(--earth, #3C3836); line-height: 1.5; flex: 1;"
    text.textContent = concept

    card.appendChild(checkbox)
    card.appendChild(text)

    const toggle = () => {
      checkbox.checked = !checkbox.checked
      this._onCheckboxChange(concept, checkbox.checked, card)
    }

    // Click anywhere on card toggles checkbox
    card.addEventListener("click", (e) => {
      if (e.target === checkbox) {
        // Native checkbox click — just update state
        this._onCheckboxChange(concept, checkbox.checked, card)
        return
      }
      toggle()
    })

    card.addEventListener("mouseenter", () => {
      if (!card.dataset.generating) card.style.borderColor = "var(--bridge, #B04A32)"
    })
    card.addEventListener("mouseleave", () => {
      if (!card.dataset.generating) {
        card.style.borderColor = checkbox.checked ? "var(--bridge, #B04A32)" : "var(--fog-dark, #C9C5C0)"
      }
    })

    card._concept = concept
    card._checkbox = checkbox
    return card
  }

  _onCheckboxChange(concept, checked, card) {
    if (checked) {
      this.selectedConcepts.add(concept)
      card.style.borderColor = "var(--bridge, #B04A32)"
      card.style.background = "rgba(176, 74, 50, 0.04)"
    } else {
      this.selectedConcepts.delete(concept)
      card.style.borderColor = "var(--fog-dark, #C9C5C0)"
      card.style.background = ""
    }
    this._updateGenerateButton()
  }

  _updateGenerateButton() {
    if (!this.hasGenerateBtnTarget) return
    const count = this.selectedConcepts.size
    this.generateBtnTarget.textContent = `Generate Selected (${count})`
    this.generateBtnTarget.disabled = count === 0
    this.generateBtnTarget.style.opacity = count === 0 ? "0.5" : "1"
    this.generateBtnTarget.style.cursor = count === 0 ? "default" : "pointer"
  }

  // ─────────────────────────────────────────────────────────
  // Step 4: Generate selected concepts in parallel
  // ─────────────────────────────────────────────────────────

  generateSelected() {
    if (this._isGenerating()) return

    const concepts = this._getSelectedConcepts()
    if (concepts.length === 0) return

    // Disable cards and button
    this.generateBtnTarget.disabled = true
    this.generateBtnTarget.style.opacity = "0.5"
    this.conceptsContainerTarget.querySelectorAll("input[type=checkbox]").forEach(cb => cb.disabled = true)

    // Gray out custom prompt section
    if (this.hasCustomPromptSectionTarget) {
      this.customPromptSectionTarget.style.opacity = "0.4"
      this.customPromptSectionTarget.style.pointerEvents = "none"
    }

    // Create parallel generator
    this.generator = new ParallelGenerator({
      generateUrl: this.generateUrlValue,
      statusUrl: this.statusUrlValue.replace("MEDIA_ID", ":media_id"),
      csrfToken: this.csrfToken(),
      renderCardUrl: this.renderCardUrlValue.replace("MEDIA_ID", ":media_id"),
      onProgress: (concept, state) => this._onConceptProgress(concept, state),
      onComplete: (concept, state) => this._onConceptComplete(concept, state),
      onError: (concept, state) => this._onConceptError(concept, state),
      onAllDone: () => this._onAllDone()
    })

    this.generator.generateAll(concepts, this.sectionText)
  }

  _getSelectedConcepts() {
    return Array.from(this.selectedConcepts)
  }

  // ─────────────────────────────────────────────────────────
  // Parallel generation callbacks
  // ─────────────────────────────────────────────────────────

  _onConceptProgress(concept, state) {
    const card = this._findCardForConcept(concept)
    if (!card) return

    card.dataset.generating = "true"
    card.style.borderColor = "var(--bridge, #B04A32)"

    // Add or update status line
    let statusEl = card.querySelector(".concept-status")
    if (!statusEl) {
      statusEl = document.createElement("div")
      statusEl.className = "concept-status"
      statusEl.style.cssText = "font-size: 11px; color: var(--hills, #7A7570); margin-top: 6px; display: flex; align-items: center; gap: 6px;"
      card.appendChild(statusEl)
    }

    if (state.status === "generating" || state.status === "polling") {
      statusEl.innerHTML = `<svg class="animate-spin" style="width:12px;height:12px;" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" class="opacity-75" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg> ${state.elapsed}s`
    }
  }

  _onConceptComplete(concept, state) {
    const card = this._findCardForConcept(concept)
    if (card) {
      delete card.dataset.generating
      card.style.borderColor = "#2E7D32"
      card.style.background = "rgba(46, 125, 50, 0.04)"
      const statusEl = card.querySelector(".concept-status")
      if (statusEl) {
        statusEl.innerHTML = `<span style="color: #2E7D32;">✓</span> Done (${state.elapsed}s)`
        statusEl.style.color = "#2E7D32"
      }
    }

    // Insert rendered card into gallery
    if (state.mediaId) {
      this._insertMediaCard(state.mediaId)

      // In section mode, poll for caption then insert embed at stored position
      if (this.sectionText && this._sectionInsertPosition != null) {
        this._pollCaptionAndInsert(state.mediaId, state.cacheKey)
      }
    }
  }

  _onConceptError(concept, state) {
    const card = this._findCardForConcept(concept)
    if (card) {
      delete card.dataset.generating
      card.style.borderColor = "#991b1b"
      card.style.background = "rgba(153, 27, 27, 0.04)"
      card.style.opacity = "0.7"
      const statusEl = card.querySelector(".concept-status")
      if (statusEl) {
        statusEl.innerHTML = `<span style="color: #991b1b;">✗</span> ${this.escapeHtml(state.error || "Failed")}`
        statusEl.style.color = "#991b1b"
      }
    }
  }

  _onAllDone() {
    const states = this.generator ? Array.from(this.generator.states.values()) : []
    const completed = states.filter(s => s.status === "complete").length
    const total = states.length

    if (completed > 0) {
      this.showToast(`${completed}/${total} image${total > 1 ? "s" : ""} generated`)
      setTimeout(() => this.closeModal(), 2000)
    } else {
      // All failed — re-enable UI for retry
      this.generateBtnTarget.disabled = false
      this.generateBtnTarget.style.opacity = "1"
      this.conceptsContainerTarget.querySelectorAll("input[type=checkbox]").forEach(cb => cb.disabled = false)
      // Re-enable custom prompt section
      if (this.hasCustomPromptSectionTarget) {
        this.customPromptSectionTarget.style.opacity = "1"
        this.customPromptSectionTarget.style.pointerEvents = "auto"
      }
    }
  }

  _findCardForConcept(concept) {
    const cards = this.conceptsContainerTarget.children
    for (const card of cards) {
      if (card._concept === concept) return card
    }
    return null
  }

  async _pollCaptionAndInsert(mediaId, cacheKey) {
    const textarea = document.getElementById("post-body-textarea")
    if (!textarea) return

    // Poll for caption (up to ~30s) before inserting
    let caption = null
    if (cacheKey) {
      caption = await this._pollCaption(cacheKey, 30000)
    }

    const embedTag = caption
      ? `{{media:${mediaId}|${caption}}}`
      : `{{media:${mediaId}}}`

    // Ensure exactly \n\n before and after the embed
    const pos = this._sectionInsertPosition
    const text = textarea.value

    let prefix = ""
    if (pos > 0) {
      const before = text.substring(Math.max(0, pos - 2), pos)
      if (before.endsWith("\n\n")) prefix = ""
      else if (before.endsWith("\n")) prefix = "\n"
      else prefix = "\n\n"
    }

    let suffix = ""
    if (pos < text.length) {
      const after = text.substring(pos, pos + 2)
      if (after.startsWith("\n\n")) suffix = ""
      else if (after.startsWith("\n")) suffix = "\n"
      else suffix = "\n\n"
    } else {
      suffix = "\n"
    }

    const embed = `${prefix}${embedTag}${suffix}`
    insertAtPosition(textarea, embed, pos)
    this._sectionInsertPosition += embed.length
  }

  async _pollCaption(cacheKey, maxWait) {
    const url = `/admin/posts/${this.postIdValue}/caption_status?cache_key=${encodeURIComponent(cacheKey)}`
    const start = Date.now()
    const delays = [2000, 3000, 5000, 5000, 5000, 5000, 5000]

    for (const delay of delays) {
      if (Date.now() - start > maxWait) break
      await new Promise(r => setTimeout(r, delay))

      try {
        const res = await fetch(url, { headers: { "Accept": "application/json" } })
        const data = await res.json()

        if (data.status === "ready" && data.caption) {
          return data.caption
        } else if (data.status === "error") {
          return null
        }
      } catch {
        // Network error, continue polling
      }
    }

    return null
  }

  async _insertMediaCard(mediaId) {
    try {
      const renderUrl = this.renderCardUrlValue.replace("MEDIA_ID", mediaId)
      const res = await fetch(renderUrl, { headers: { "Accept": "text/html" } })
      const html = await res.text()

      const grid = document.querySelector('[data-image-upload-target="grid"]')
      if (grid) {
        grid.insertAdjacentHTML("afterbegin", html)
      }

      // Update count
      const countSpan = grid?.closest(".admin-card")?.querySelector(".font-medium span")
      if (countSpan) {
        const match = countSpan.textContent.match(/\((\d+)\)/)
        if (match) countSpan.textContent = `Source Media (${parseInt(match[1]) + 1})`
      }
    } catch {
      // Non-critical — user can refresh
    }
  }

  // ─────────────────────────────────────────────────────────
  // Modal management
  // ─────────────────────────────────────────────────────────

  openModal() {
    this.modalTarget.showModal()
  }

  closeModal() {
    this.stopTimers()
    if (this.generator) this.generator.cancel()
    this.modalTarget.close()
    this.resetButton()
    this.failedConcepts.clear()
    this.selectedConcepts.clear()
    this.sectionText = null
    this._customGenerating = false

    // Reset custom prompt section
    if (this.hasCustomTextareaTarget) {
      this.customTextareaTarget.value = ""
      this.customTextareaTarget.readOnly = false
      this.customTextareaTarget.style.height = "auto"
    }
    if (this.hasCustomGenerateBtnTarget) {
      this.customGenerateBtnTarget.textContent = "Generate"
      this.customGenerateBtnTarget.disabled = true
      this.customGenerateBtnTarget.style.opacity = "0.5"
    }
    if (this.hasCustomProgressContainerTarget) {
      this.customProgressContainerTarget.style.display = "none"
    }
    if (this.hasCustomPromptSectionTarget) {
      this.customPromptSectionTarget.style.display = "none"
      this.customPromptSectionTarget.style.opacity = "1"
      this.customPromptSectionTarget.style.pointerEvents = "auto"
    }

    // Reset AI concepts section
    this.conceptsContainerTarget.innerHTML = ""
    this.conceptsContainerTarget.style.display = "none"
    if (this.hasAiConceptsSectionTarget) {
      this.aiConceptsSectionTarget.style.display = "none"
      this.aiConceptsSectionTarget.style.opacity = "1"
      this.aiConceptsSectionTarget.style.pointerEvents = "auto"
    }
    if (this.hasConceptsLoadingTarget) this.conceptsLoadingTarget.style.display = "none"
    if (this.hasDividerTarget) this.dividerTarget.style.display = "none"

    this.progressContainerTarget.style.display = "none"
    if (this.hasErrorContainerTarget) this.errorContainerTarget.style.display = "none"
    if (this.hasGenerateBtnTarget) this.generateBtnTarget.style.display = "none"
    if (this.hasModalTitleTarget) this.modalTitleTarget.textContent = "Generate Image with AI"
    if (this.hasSectionPreviewTarget) this.sectionPreviewTarget.style.display = "none"
  }

  resetButton() {
    this.buttonTarget.disabled = false
    this.buttonTarget.innerHTML = `<svg class="w-3 h-3 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg> Generate Image`
  }

  // ─────────────────────────────────────────────────────────
  // Layout helpers
  // ─────────────────────────────────────────────────────────

  _showInitialLayout() {
    // Hide full-modal progress container (used by generateDirect)
    this.progressContainerTarget.style.display = "none"
    if (this.hasErrorContainerTarget) this.errorContainerTarget.style.display = "none"

    // Show custom prompt section
    if (this.hasCustomPromptSectionTarget) {
      this.customPromptSectionTarget.style.display = "block"
      this.customTextareaTarget.value = ""
      this.customTextareaTarget.readOnly = false
      this.customTextareaTarget.style.height = "auto"
      this._updateCustomGenerateButton()
    }

    // Show divider
    if (this.hasDividerTarget) this.dividerTarget.style.display = "block"

    // Show AI concepts section with loading indicator
    if (this.hasAiConceptsSectionTarget) this.aiConceptsSectionTarget.style.display = "block"
    if (this.hasConceptsLoadingTarget) this.conceptsLoadingTarget.style.display = "flex"

    // Hide concepts container and generate button (not ready yet)
    this.conceptsContainerTarget.style.display = "none"
    this.conceptsContainerTarget.innerHTML = ""
    if (this.hasGenerateBtnTarget) this.generateBtnTarget.style.display = "none"
  }

  _showConceptsError(message) {
    // Show error inline in concepts area (non-fatal — custom textarea stays functional)
    if (this.hasConceptsLoadingTarget) this.conceptsLoadingTarget.style.display = "none"
    this.conceptsContainerTarget.innerHTML = `<div style="font-size: 12px; color: #991b1b; padding: 8px 0;">Could not load AI suggestions: ${this.escapeHtml(message)}</div>`
    this.conceptsContainerTarget.style.display = "block"
    this.resetButton()
  }

  // ─────────────────────────────────────────────────────────
  // Auto-resize + custom button helpers
  // ─────────────────────────────────────────────────────────

  _autoResize(textarea) {
    textarea.style.height = "auto"
    textarea.style.height = textarea.scrollHeight + "px"
    // If exceeds max-height, switch to scrollable
    if (textarea.scrollHeight > 200) {
      textarea.style.overflowY = "auto"
    } else {
      textarea.style.overflowY = "hidden"
    }
  }

  _updateCustomGenerateButton() {
    if (!this.hasCustomGenerateBtnTarget) return
    const hasText = this.hasCustomTextareaTarget && this.customTextareaTarget.value.trim().length > 0
    const disabled = !hasText || this._customGenerating
    this.customGenerateBtnTarget.disabled = disabled
    this.customGenerateBtnTarget.style.opacity = disabled ? "0.5" : "1"
    this.customGenerateBtnTarget.style.cursor = disabled ? "default" : "pointer"
  }

  // ─────────────────────────────────────────────────────────
  // UI helpers
  // ─────────────────────────────────────────────────────────

  showLoading(message) {
    // Hide new layout elements (used when generateDirect takes over the full modal)
    if (this.hasCustomPromptSectionTarget) this.customPromptSectionTarget.style.display = "none"
    if (this.hasDividerTarget) this.dividerTarget.style.display = "none"
    if (this.hasAiConceptsSectionTarget) this.aiConceptsSectionTarget.style.display = "none"

    this.conceptsContainerTarget.style.display = "none"
    this.progressContainerTarget.style.display = "flex"
    this.progressTextTarget.textContent = message
    if (this.hasElapsedTarget) this.elapsedTarget.textContent = ""
    if (this.hasErrorContainerTarget) this.errorContainerTarget.style.display = "none"
    if (this.hasGenerateBtnTarget) this.generateBtnTarget.style.display = "none"
  }

  hideLoading() {
    this.progressContainerTarget.style.display = "none"
  }

  showError(message) {
    this.hideLoading()
    this.conceptsContainerTarget.style.display = "none"
    if (this.hasErrorContainerTarget) {
      this.errorContainerTarget.style.display = "block"
      this.errorContainerTarget.textContent = message
    }
    if (this.hasGenerateBtnTarget) this.generateBtnTarget.style.display = "none"
    this.resetButton()
  }

  showToast(message, isError = false) {
    const toast = document.createElement("div")
    toast.style.cssText = `position: fixed; bottom: 20px; right: 20px; background: ${isError ? "#991b1b" : "#166534"}; color: white; padding: 12px 20px; border-radius: 6px; font-size: 14px; z-index: 10000; box-shadow: 0 4px 12px rgba(0,0,0,0.15);`
    toast.textContent = message
    document.body.appendChild(toast)
    setTimeout(() => toast.remove(), 4000)
  }

  escapeHtml(text) {
    const div = document.createElement("div")
    div.textContent = text
    return div.innerHTML
  }
}
