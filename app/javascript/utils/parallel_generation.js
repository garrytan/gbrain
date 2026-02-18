// ParallelGenerator manages N concurrent image generation requests.
// Tracks per-concept state and fires callbacks for UI updates.

/**
 * @typedef {Object} ConceptState
 * @property {string} concept - The concept prompt text
 * @property {'pending'|'generating'|'polling'|'complete'|'error'} status
 * @property {number} elapsed - Seconds elapsed since generation started
 * @property {number|null} mediaId - ContentMedia ID when complete
 * @property {string|null} error - Error message if failed
 * @property {string|null} cacheKey - Caption cache key if available
 */

export class ParallelGenerator {
  /**
   * @param {Object} options
   * @param {string} options.generateUrl - URL to POST for image generation
   * @param {string} options.statusUrl - URL template for polling status (replace :media_id)
   * @param {string} options.csrfToken - CSRF token for requests
   * @param {string} options.renderCardUrl - URL template for rendering media card (replace :media_id)
   * @param {function(string, ConceptState): void} options.onProgress - Called on each state change
   * @param {function(string, ConceptState): void} options.onComplete - Called when a concept completes
   * @param {function(string, ConceptState): void} options.onError - Called when a concept fails
   * @param {function(): void} [options.onAllDone] - Called when all concepts are done
   */
  constructor(options) {
    this.generateUrl = options.generateUrl
    this.statusUrl = options.statusUrl
    this.csrfToken = options.csrfToken
    this.renderCardUrl = options.renderCardUrl
    this.onProgress = options.onProgress || (() => {})
    this.onComplete = options.onComplete || (() => {})
    this.onError = options.onError || (() => {})
    this.onAllDone = options.onAllDone || (() => {})

    /** @type {Map<string, ConceptState>} */
    this.states = new Map()
    this._timers = new Map()
    this._cancelled = false
  }

  /**
   * Start generating images for all concepts in parallel.
   * @param {string[]} concepts - Array of concept prompt strings
   * @param {string} [sectionText] - Optional section text for section mode
   */
  generateAll(concepts, sectionText) {
    this._cancelled = false

    concepts.forEach(concept => {
      const state = {
        concept,
        status: "pending",
        elapsed: 0,
        mediaId: null,
        error: null,
        cacheKey: null
      }
      this.states.set(concept, state)
    })

    // Fire all in parallel — no throttling
    concepts.forEach(concept => {
      this._generateOne(concept, sectionText)
    })
  }

  /**
   * Cancel all in-flight generations.
   */
  cancel() {
    this._cancelled = true
    this._timers.forEach(timer => clearInterval(timer))
    this._timers.clear()
  }

  /**
   * Get current state for a concept.
   * @param {string} concept
   * @returns {ConceptState|undefined}
   */
  getState(concept) {
    return this.states.get(concept)
  }

  // ─── Private ───

  async _generateOne(concept, sectionText) {
    if (this._cancelled) return

    const state = this.states.get(concept)
    state.status = "generating"
    state.elapsed = 0
    this.onProgress(concept, { ...state })

    // Start elapsed timer
    const startTime = Date.now()
    const timer = setInterval(() => {
      state.elapsed = Math.round((Date.now() - startTime) / 1000)
      this.onProgress(concept, { ...state })
    }, 1000)
    this._timers.set(concept, timer)

    try {
      // POST to generate_image
      const body = { concept }
      if (sectionText) body.section_text = sectionText

      const res = await fetch(this.generateUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": this.csrfToken,
          "Accept": "application/json"
        },
        body: JSON.stringify(body)
      })

      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || `HTTP ${res.status}`)
      }

      const data = await res.json()
      const mediaId = data.media_id
      state.mediaId = mediaId
      state.cacheKey = data.caption_cache_key || null
      state.status = "polling"
      this.onProgress(concept, { ...state })

      // Poll for completion
      await this._pollStatus(concept, mediaId)
    } catch (e) {
      clearInterval(timer)
      this._timers.delete(concept)

      state.status = "error"
      state.error = e.message
      state.elapsed = Math.round((Date.now() - startTime) / 1000)
      this.onError(concept, { ...state })
      this._checkAllDone()
    }
  }

  async _pollStatus(concept, mediaId) {
    if (this._cancelled) return

    const state = this.states.get(concept)
    const url = this.statusUrl.replace(":media_id", mediaId)
    const maxPollTime = 120_000 // 2 minutes max
    const pollStart = Date.now()

    const poll = async () => {
      if (this._cancelled) return

      // Timeout guard — don't poll forever
      if (Date.now() - pollStart > maxPollTime) {
        clearInterval(this._timers.get(concept))
        this._timers.delete(concept)

        state.status = "error"
        state.error = "Generation timed out"
        this.onError(concept, { ...state })
        this._checkAllDone()
        return
      }

      try {
        const res = await fetch(url, {
          headers: { "Accept": "application/json" }
        })
        const data = await res.json()

        // media_status returns processing_status, not status
        const status = data.processing_status || data.status

        if (status === "complete" || status === "downloaded") {
          clearInterval(this._timers.get(concept))
          this._timers.delete(concept)

          state.status = "complete"
          this.onComplete(concept, { ...state })
          this._checkAllDone()
          return
        }

        if (status === "error") {
          clearInterval(this._timers.get(concept))
          this._timers.delete(concept)

          state.status = "error"
          state.error = data.last_error || data.error || "Generation failed"
          if (data.generation_error_type === "content_policy") {
            state.error = "Content policy violation — try a different concept"
          }
          this.onError(concept, { ...state })
          this._checkAllDone()
          return
        }

        // Still processing — poll again in 3s
        setTimeout(poll, 3000)
      } catch (e) {
        // Network error — retry in 5s
        setTimeout(poll, 5000)
      }
    }

    // Start polling after 3s (generation takes at least a few seconds)
    setTimeout(poll, 3000)
  }

  _checkAllDone() {
    const allDone = Array.from(this.states.values()).every(
      s => s.status === "complete" || s.status === "error"
    )
    if (allDone) {
      this.onAllDone()
    }
  }
}
