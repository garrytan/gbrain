import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["button", "modal", "conceptsContainer", "progressContainer", "progressText", "elapsed", "errorContainer"]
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
    this.elapsedTimer = null
    this.pollTimer = null
  }

  disconnect() {
    this.stopTimers()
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

  async generate() {
    this.buttonTarget.disabled = true
    this.buttonTarget.innerHTML = `<svg class="animate-spin w-3 h-3 mr-1" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" class="opacity-75" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg> Generating concepts...`

    this.openModal()
    this.showLoading("Brainstorming image concepts...")

    try {
      const res = await fetch(this.conceptsUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": this.csrfToken()
        }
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
  // Step 2: Poll for concepts
  // ─────────────────────────────────────────────────────────

  pollConcepts(cacheKey) {
    let attempts = 0
    const maxAttempts = 90 // 3 min max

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
  // Step 3: Show concept cards
  // ─────────────────────────────────────────────────────────

  showConcepts(concepts, append = false) {
    if (!append) {
      this.conceptsContainerTarget.innerHTML = ""
    }
    this.hideLoading()

    concepts.forEach((concept, i) => {
      const index = append ? this.conceptsContainerTarget.children.length : i
      const card = document.createElement("div")
      card.dataset.conceptIndex = index
      card.style.cssText = "padding: 12px; border: 1px solid var(--fog-dark, #C9C5C0); border-radius: 6px; margin-bottom: 8px; cursor: pointer; transition: border-color 0.2s;"
      card.innerHTML = `
        <div style="font-size: 13px; color: var(--earth, #3C3836); line-height: 1.5; margin-bottom: 8px;">${this.escapeHtml(concept)}</div>
        <button type="button" class="admin-btn admin-btn--secondary text-xs concept-select-btn"
                style="width: 100%; justify-content: center;">
          Select this concept
        </button>
      `
      card.querySelector(".concept-select-btn").addEventListener("click", (e) => {
        e.stopPropagation()
        this.selectConcept(concept, card)
      })
      card.addEventListener("mouseenter", () => {
        if (!card.classList.contains("failed")) {
          card.style.borderColor = "var(--bridge, #B04A32)"
        }
      })
      card.addEventListener("mouseleave", () => {
        if (!card.classList.contains("failed")) {
          card.style.borderColor = "var(--fog-dark, #C9C5C0)"
        }
      })
      this.conceptsContainerTarget.appendChild(card)
    })

    this.conceptsContainerTarget.style.display = "block"
    this.progressContainerTarget.style.display = "none"
  }

  // ─────────────────────────────────────────────────────────
  // Step 4: Select concept and generate image
  // ─────────────────────────────────────────────────────────

  async selectConcept(concept, selectedCard) {
    // Disable all concept buttons
    this.conceptsContainerTarget.querySelectorAll(".concept-select-btn").forEach(btn => {
      btn.disabled = true
      btn.style.opacity = "0.5"
    })

    // Highlight selected card
    selectedCard.style.borderColor = "var(--bridge, #B04A32)"
    selectedCard.style.borderWidth = "2px"

    // Show progress
    this.showProgress("Generating image...")

    try {
      const res = await fetch(this.generateUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": this.csrfToken()
        },
        body: JSON.stringify({ concept: concept })
      })
      const data = await res.json()

      if (!res.ok) {
        this.onGenerationError(data.error || "Failed to start generation", selectedCard)
        return
      }

      this.pollImageStatus(data.media_id, selectedCard)
    } catch (e) {
      this.onGenerationError("Network error: " + e.message, selectedCard)
    }
  }

  // ─────────────────────────────────────────────────────────
  // Step 5: Poll for image generation
  // ─────────────────────────────────────────────────────────

  pollImageStatus(mediaId, selectedCard) {
    const statusUrl = this.statusUrlValue.replace("MEDIA_ID", mediaId)
    let attempts = 0
    const maxAttempts = 180 // 6 min max
    const startTime = Date.now()

    this.startElapsedTimer(startTime)

    const poll = async () => {
      attempts++
      try {
        const res = await fetch(statusUrl, {
          headers: { "Accept": "application/json" }
        })
        const data = await res.json()

        if (data.processing_status === "complete") {
          this.stopTimers()
          this.onGenerationComplete(mediaId)
          return
        } else if (data.processing_status === "error") {
          this.stopTimers()
          const isContentPolicy = data.generation_error_type === "content_policy"
          const errorMsg = isContentPolicy
            ? "Content policy — try another concept"
            : (data.last_error || "Generation failed")
          this.onGenerationError(errorMsg, selectedCard, isContentPolicy)
          return
        } else if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          this.stopTimers()
          this.onGenerationError("Generation timed out", selectedCard)
        }
      } catch (e) {
        if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          this.stopTimers()
          this.onGenerationError("Network error: " + e.message, selectedCard)
        }
      }
    }
    poll()
  }

  // ─────────────────────────────────────────────────────────
  // Completion + Error handlers
  // ─────────────────────────────────────────────────────────

  async onGenerationComplete(mediaId) {
    this.progressTextTarget.textContent = "Done! Loading image..."

    try {
      const renderUrl = this.renderCardUrlValue.replace("MEDIA_ID", mediaId)
      const res = await fetch(renderUrl, {
        headers: { "Accept": "text/html" }
      })
      const html = await res.text()

      // Insert into media gallery grid
      const grid = document.querySelector('[data-image-upload-target="grid"]')
      if (grid) {
        grid.insertAdjacentHTML("afterbegin", html)
      }

      // Update the Source Media count
      const countSpan = document.querySelector('[data-image-upload-target="grid"]')?.closest(".admin-card")?.querySelector(".font-medium span")
      if (countSpan) {
        const match = countSpan.textContent.match(/\((\d+)\)/)
        if (match) {
          countSpan.textContent = `Source Media (${parseInt(match[1]) + 1})`
        }
      }

      this.showToast("Image generated successfully!")
      setTimeout(() => this.closeModal(), 1000)
    } catch (e) {
      this.showToast("Image generated but failed to load preview. Refresh to see it.", true)
      setTimeout(() => this.closeModal(), 2000)
    }
  }

  onGenerationError(message, selectedCard, isContentPolicy = false) {
    // Mark the card as failed
    if (selectedCard) {
      selectedCard.classList.add("failed")
      selectedCard.style.borderColor = "#991b1b"
      selectedCard.style.opacity = "0.7"
      const btn = selectedCard.querySelector(".concept-select-btn")
      if (btn) {
        btn.textContent = message
        btn.disabled = true
        btn.style.color = "#991b1b"
        btn.style.opacity = "1"
      }
      this.failedConcepts.add(selectedCard.dataset.conceptIndex)
    }

    // Hide progress, show concepts for retry
    this.progressContainerTarget.style.display = "none"
    this.conceptsContainerTarget.style.display = "block"

    // Re-enable non-failed concept buttons
    this.conceptsContainerTarget.querySelectorAll("[data-concept-index]").forEach(card => {
      if (!card.classList.contains("failed")) {
        const btn = card.querySelector(".concept-select-btn")
        if (btn) {
          btn.disabled = false
          btn.style.opacity = "1"
        }
        card.style.borderWidth = "1px"
      }
    })

    // If 2+ concepts have failed, auto-generate replacements
    if (this.failedConcepts.size >= 2) {
      this.generateReplacements()
    }
  }

  async generateReplacements() {
    // Show loading below existing concepts
    const loadingDiv = document.createElement("div")
    loadingDiv.id = "replacement-loading"
    loadingDiv.style.cssText = "text-align: center; padding: 12px; color: var(--hills, #7A7570); font-size: 12px;"
    loadingDiv.innerHTML = `<svg class="animate-spin w-4 h-4 inline-block mr-1" fill="none" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" class="opacity-25"></circle><path fill="currentColor" class="opacity-75" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg> Generating replacement concepts...`
    this.conceptsContainerTarget.appendChild(loadingDiv)

    try {
      const res = await fetch(this.conceptsUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": this.csrfToken()
        }
      })
      const data = await res.json()

      if (!res.ok) {
        loadingDiv.remove()
        return
      }

      // Poll for the new concepts
      this.pollReplacementConcepts(data.cache_key, loadingDiv)
    } catch (e) {
      loadingDiv.remove()
    }
  }

  pollReplacementConcepts(cacheKey, loadingDiv) {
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
          loadingDiv.remove()
          this.showConcepts(data.concepts, true)
          return
        } else if (data.status === "error") {
          loadingDiv.remove()
          return
        } else if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          loadingDiv.remove()
        }
      } catch (e) {
        if (attempts < maxAttempts) {
          this.pollTimer = setTimeout(poll, 2000)
        } else {
          loadingDiv.remove()
        }
      }
    }
    poll()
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
    this.modalTarget.close()
    this.resetButton()
    this.failedConcepts.clear()
    this.conceptsContainerTarget.innerHTML = ""
    this.conceptsContainerTarget.style.display = "none"
    this.progressContainerTarget.style.display = "none"
    if (this.hasErrorContainerTarget) {
      this.errorContainerTarget.style.display = "none"
    }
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
  }

  hideLoading() {
    this.progressContainerTarget.style.display = "none"
  }

  showProgress(message) {
    this.conceptsContainerTarget.style.display = "none"
    this.progressContainerTarget.style.display = "flex"
    this.progressTextTarget.textContent = message
  }

  showError(message) {
    this.hideLoading()
    this.conceptsContainerTarget.style.display = "none"
    if (this.hasErrorContainerTarget) {
      this.errorContainerTarget.style.display = "block"
      this.errorContainerTarget.textContent = message
    }
    this.resetButton()
  }

  startElapsedTimer(startTime) {
    if (this.elapsedTimer) clearInterval(this.elapsedTimer)
    this.elapsedTimer = setInterval(() => {
      const seconds = Math.floor((Date.now() - startTime) / 1000)
      if (this.hasElapsedTarget) {
        this.elapsedTarget.textContent = `${seconds}s`
      }
    }, 1000)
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
