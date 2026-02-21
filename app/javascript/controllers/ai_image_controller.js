import { Controller } from "@hotwired/stimulus"
import { ParallelGenerator } from "utils/parallel_generation"
import { insertAtPosition } from "utils/textarea_insert"

export default class extends Controller {
  static targets = ["button", "modal", "modalTitle", "sectionPreview", "conceptsContainer", "progressContainer", "progressText", "elapsed", "errorContainer", "generateBtn"]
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
  }

  stopTimers() {
    if (this.elapsedTimer) clearInterval(this.elapsedTimer)
    if (this.pollTimer) clearTimeout(this.pollTimer)
  }

  csrfToken() {
    return document.querySelector('meta[name="csrf-token"]')?.content
  }

  // ─────────────────────────────────────────────────────────
  // Step 1: Generate concepts
  // ─────────────────────────────────────────────────────────

  async generate(event) {
    // Check for section mode via custom event detail
    if (event?.detail?.sectionText) {
      this.sectionText = event.detail.sectionText
    }

    this.buttonTarget.disabled = true
    this.buttonTarget.innerHTML = `<svg class="animate-spin w-3 h-3 mr-1" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" class="opacity-75" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg> Generating concepts...`

    this.openModal()
    this.showLoading("Brainstorming image concepts...")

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
        this.showError(data.error || "Failed to start concept generation")
        return
      }

      this.pollConcepts(data.cache_key)
    } catch (e) {
      this.showError("Network error: " + e.message)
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

    // Use ParallelGenerator with a single concept
    this.generator = new ParallelGenerator({
      generateUrl: this.generateUrlValue,
      statusUrl: this.statusUrlValue.replace("MEDIA_ID", ":media_id"),
      csrfToken: this.csrfToken(),
      renderCardUrl: this.renderCardUrlValue.replace("MEDIA_ID", ":media_id"),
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
          this.showError(data.error || "Concept generation failed")
          return
        } else if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          this.showError("Concept generation timed out. Please try again.")
        }
      } catch (e) {
        if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          this.showError("Network error: " + e.message)
        }
      }
    }
    poll()
  }

  // ─────────────────────────────────────────────────────────
  // Step 3: Show concept cards with checkboxes
  // ─────────────────────────────────────────────────────────

  showConcepts(concepts) {
    this.conceptsContainerTarget.innerHTML = ""
    this.selectedConcepts.clear()
    this.hideLoading()

    // Generated concept cards with checkboxes
    concepts.forEach((concept) => {
      const card = this._createConceptCard(concept)
      this.conceptsContainerTarget.appendChild(card)
    })

    // Custom prompt textarea card
    const customCard = this._createCustomPromptCard()
    this.conceptsContainerTarget.appendChild(customCard)

    this.conceptsContainerTarget.style.display = "block"
    this.progressContainerTarget.style.display = "none"

    // Show generate button
    if (this.hasGenerateBtnTarget) {
      this.generateBtnTarget.style.display = "block"
      this._updateGenerateButton()
    }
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

  _createCustomPromptCard() {
    const card = document.createElement("div")
    card.style.cssText = "padding: 10px 12px; border: 1px solid var(--fog-dark, #C9C5C0); border-radius: 6px; margin-bottom: 8px; display: flex; align-items: flex-start; gap: 10px;"

    const checkbox = document.createElement("input")
    checkbox.type = "checkbox"
    checkbox.style.cssText = "accent-color: var(--bridge, #B04A32); margin-top: 2px; flex-shrink: 0; cursor: pointer;"

    const wrapper = document.createElement("div")
    wrapper.style.cssText = "flex: 1;"

    const label = document.createElement("div")
    label.style.cssText = "font-size: 11px; font-weight: 500; color: var(--hills, #7A7570); margin-bottom: 4px;"
    label.textContent = "Custom prompt"

    const textarea = document.createElement("textarea")
    textarea.rows = 2
    textarea.placeholder = "Write your own image concept..."
    textarea.style.cssText = "width: 100%; padding: 6px 8px; font-size: 12px; border: 1px solid var(--fog-dark, #C9C5C0); border-radius: 4px; resize: vertical; font-family: 'Source Sans 3', -apple-system, sans-serif; box-sizing: border-box;"

    wrapper.appendChild(label)
    wrapper.appendChild(textarea)
    card.appendChild(checkbox)
    card.appendChild(wrapper)

    // Auto-check when typing, uncheck when empty
    textarea.addEventListener("input", () => {
      const hasText = textarea.value.trim().length > 0
      checkbox.checked = hasText
      if (hasText) {
        this.selectedConcepts.add("__custom__")
        card.style.borderColor = "var(--bridge, #B04A32)"
        card.style.background = "rgba(176, 74, 50, 0.04)"
      } else {
        this.selectedConcepts.delete("__custom__")
        card.style.borderColor = "var(--fog-dark, #C9C5C0)"
        card.style.background = ""
      }
      this._updateGenerateButton()
    })

    checkbox.addEventListener("change", () => {
      if (checkbox.checked && textarea.value.trim().length > 0) {
        this.selectedConcepts.add("__custom__")
        card.style.borderColor = "var(--bridge, #B04A32)"
        card.style.background = "rgba(176, 74, 50, 0.04)"
      } else {
        checkbox.checked = false
        this.selectedConcepts.delete("__custom__")
        card.style.borderColor = "var(--fog-dark, #C9C5C0)"
        card.style.background = ""
      }
      this._updateGenerateButton()
    })

    this._customTextarea = textarea
    this._customCard = card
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
    const concepts = this._getSelectedConcepts()
    if (concepts.length === 0) return

    // Disable cards and button
    this.generateBtnTarget.disabled = true
    this.generateBtnTarget.style.opacity = "0.5"
    this.conceptsContainerTarget.querySelectorAll("input[type=checkbox]").forEach(cb => cb.disabled = true)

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
    const concepts = []
    this.selectedConcepts.forEach(c => {
      if (c === "__custom__") {
        const text = this._customTextarea?.value?.trim()
        if (text) concepts.push(text)
      } else {
        concepts.push(c)
      }
    })
    return concepts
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
    }
  }

  _findCardForConcept(concept) {
    // Check generated concept cards (direct children of container)
    const cards = this.conceptsContainerTarget.children
    for (const card of cards) {
      if (card._concept === concept) return card
    }
    // Check if this matches the custom prompt text
    if (this._customTextarea && this._customTextarea.value.trim() === concept) {
      return this._customCard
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
    this.modalTarget.addEventListener("click", (e) => {
      if (e.target === this.modalTarget) this.closeModal()
    })
  }

  closeModal() {
    this.stopTimers()
    if (this.generator) this.generator.cancel()
    this.modalTarget.close()
    this.resetButton()
    this.failedConcepts.clear()
    this.selectedConcepts.clear()
    this.sectionText = null
    this._customTextarea = null
    this._customCard = null
    this.conceptsContainerTarget.innerHTML = ""
    this.conceptsContainerTarget.style.display = "none"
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
  // UI helpers
  // ─────────────────────────────────────────────────────────

  showLoading(message) {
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
