import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = { statusUrl: String, synthesisTimeout: { type: Number, default: 120000 }, synthesizing: { type: Boolean, default: false } }
  static targets = ["sourceList", "synthesizeBtn", "samplesInput", "addSamplesBtn", "progress", "steps", "synthesizeArea", "synthesizingStatus", "elapsed"]

  connect() {
    this.startedAt = Date.now()
    this.serverSynthesisStart = null  // Set from server on first poll (survives reload)
    // Detect synthesis-in-progress from server-rendered state
    if (this.synthesizingValue) {
      this.synthesizing = true
      this.synthesizeStartTime = Date.now()  // Fallback until server time arrives
      if (this.hasSynthesizingStatusTarget) {
        this.synthesizingStatusTarget.style.display = "block"
      }
      if (this.hasSynthesizeBtnTarget) {
        this.synthesizeBtnTarget.disabled = true
        this.synthesizeBtnTarget.innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px;"><span class="ve-spinner" style="width:12px;height:12px;border-width:1.5px;"></span>Synthesizing...</span>'
      }
    }
    if (this.statusUrlValue) {
      this.poll()
      this.interval = setInterval(() => this.poll(), 5000)
    }
    this.updateElapsed()
    this.elapsedInterval = setInterval(() => this.updateElapsed(), 1000)
  }

  disconnect() {
    if (this.interval) clearInterval(this.interval)
    if (this.elapsedInterval) clearInterval(this.elapsedInterval)
  }

  async poll() {
    try {
      const response = await fetch(this.statusUrlValue, {
        headers: { "Accept": "application/json" }
      })
      if (!response.ok) return

      const data = await response.json()

      // Use server's synthesis start time for accurate elapsed (survives page reload)
      if (data.synthesis_started_at && !this.serverSynthesisStart) {
        this.serverSynthesisStart = new Date(data.synthesis_started_at).getTime()
        this.synthesizeStartTime = this.serverSynthesisStart
      }

      // If we were synthesizing and voice status changed to draft, synthesis is done — reload
      if (this.synthesizing && data.voice_status === "draft") {
        window.location.reload()
        return
      }

      // Synthesis timeout warning (elapsed display moved to updateElapsed for 1s ticks)
      if (this.synthesizing && this.synthesizeStartTime) {
        const elapsedMs = Date.now() - this.synthesizeStartTime
        if (elapsedMs > this.synthesisTimeoutValue) {
          this.showTimeoutWarning()
          return
        }
      }

      this.updateSourceRows(data)
      this.updateProgress(data)
      this.updateSteps(data)
      this.updateSynthesizeButton(data)
    } catch (e) {
      // Silently ignore polling errors
    }
  }

  updateSourceRows(data) {
    if (!data.sources || data.sources.length === 0) return

    data.sources.forEach(source => {
      const row = this.element.querySelector(`[data-source-id="${source.id}"]`)
      if (!row) return

      // Update data-status attribute (drives CSS styling)
      const oldStatus = row.dataset.status
      row.dataset.status = source.status

      // Update status indicator
      const indicator = row.querySelector('[data-role="status-indicator"]')
      if (indicator) {
        if (source.status === "analyzed") {
          indicator.innerHTML = '<span style="color: #2E7D32; font-size: 15px; font-weight: 700;">&#10003;</span>'
        } else if (source.status === "error") {
          indicator.innerHTML = '<span style="color: #C62828; font-size: 15px; font-weight: 700;">&#10007;</span>'
        } else {
          indicator.innerHTML = '<span class="ve-spinner"></span>'
        }
      }

      // Update title (may improve after URL is fetched)
      const titleEl = row.querySelector('[data-role="source-title"]')
      if (titleEl && source.title) {
        titleEl.textContent = source.title
      }

      // Update detail line (phrases / error / analyzing)
      const detailEl = row.querySelector('[data-role="source-detail"]')
      if (detailEl) {
        if (source.status === "analyzed" && source.signature_phrases && source.signature_phrases.length > 0) {
          detailEl.innerHTML = `<span style="font-size: 11px; color: var(--hills);">${source.signature_phrases.map(p => `"${this.escapeHtml(p)}"`).join(", ")}</span>`
        } else if (source.status === "error" && source.error_message) {
          detailEl.innerHTML = `<span style="font-size: 11px; color: #C62828;">${this.escapeHtml(source.error_message)}</span>`
        } else if (source.status === "analyzed") {
          detailEl.innerHTML = `<span style="font-size: 11px; color: #2E7D32;">Analysis complete</span>`
        } else {
          detailEl.innerHTML = '<span class="ve-analyzing-label">Analyzing...</span>'
        }
      }

      // Update word count
      const wcEl = row.querySelector('[data-role="word-count"]')
      if (wcEl && source.word_count && source.word_count > 0) {
        const formatted = source.word_count.toLocaleString()
        wcEl.innerHTML = `<span style="font-size: 11px; color: var(--hills); background: var(--fog); padding: 2px 8px; border-radius: 3px;">${formatted} words</span>`
      }
    })
  }

  updateProgress(data) {
    if (!data.sources || data.sources.length === 0) return
    if (!this.hasProgressTarget) return

    const analyzed = data.sources.filter(s => s.status === "analyzed").length
    const total = data.sources.length
    this.progressTarget.textContent = `(${analyzed} of ${total} analyzed)`
  }

  updateSteps(data) {
    if (!this.hasStepsTarget) return
    if (!data.sources) return

    const analyzed = data.sources.filter(s => s.status === "analyzed").length
    const total = data.sources.length
    const allDone = total > 0 && analyzed === total
    const hasSources = total > 0
    const currentStep = allDone ? 3 : (hasSources ? 2 : 1)

    // Update step 1
    const step1 = this.stepsTarget.querySelector('[data-step="1"]')
    if (step1) {
      step1.className = `ve-step ${currentStep > 1 ? "done" : "active"}`
      step1.querySelector(".ve-step-num").innerHTML = currentStep > 1 ? "&#10003;" : "1"
    }

    // Update line after step 1
    const lines = this.stepsTarget.querySelectorAll(".ve-step-line")
    if (lines[0]) lines[0].className = `ve-step-line ${currentStep > 1 ? "done" : ""}`
    if (lines[1]) lines[1].className = `ve-step-line ${currentStep > 2 ? "done" : ""}`

    // Update step 2
    const step2 = this.stepsTarget.querySelector('[data-step="2"]')
    if (step2) {
      step2.className = `ve-step ${currentStep === 2 ? "active" : (currentStep > 2 ? "done" : "")}`
      const stepNumSpinner = '<span class="ve-spinner" style="width:12px;height:12px;border-width:1.5px;"></span>'
      step2.querySelector(".ve-step-num").innerHTML = currentStep > 2 ? "&#10003;" : (currentStep === 2 ? stepNumSpinner : "2")
      // Update label — find the text span (not the elapsed span)
      const spans = step2.querySelectorAll(":scope > span")
      const label = spans.length > 1 ? spans[1] : null
      if (label) {
        label.textContent = currentStep === 2 ? `Analyzing (${analyzed}/${total})` : "Analyzing"
      }
    }

    // Update step 3
    const step3 = this.stepsTarget.querySelector('[data-step="3"]')
    if (step3) {
      step3.className = `ve-step ${currentStep === 3 ? "active" : ""}`
      const stepNumSpinner3 = '<span class="ve-spinner" style="width:12px;height:12px;border-width:1.5px;"></span>'
      step3.querySelector(".ve-step-num").innerHTML = currentStep === 3 ? stepNumSpinner3 : "3"
    }

    // Show/hide the spinner next to "Sources" header
    const headerSpinner = this.sourceListTarget.querySelector(".ve-spinner")
    if (headerSpinner && allDone) {
      headerSpinner.remove()
    }

    // Stop polling and elapsed timer when all analyzed (but NOT during synthesis)
    if (allDone && !this.synthesizing && this.interval) {
      clearInterval(this.interval)
      this.interval = null
    }
    if (allDone && !this.synthesizing && this.elapsedInterval) {
      clearInterval(this.elapsedInterval)
      this.elapsedInterval = null
      if (this.hasElapsedTarget) this.elapsedTarget.textContent = ""
    }
  }

  updateSynthesizeButton(data) {
    if (!this.hasSynthesizeBtnTarget) return
    // Keep disabled during synthesis (all_analyzed is true but button should stay locked)
    this.synthesizeBtnTarget.disabled = this.synthesizing || !data.all_analyzed
  }

  disableAddBtn(event) {
    const btn = event.currentTarget
    setTimeout(() => {
      btn.disabled = true
      btn.innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px;"><span class="ve-spinner" style="width:12px;height:12px;border-width:1.5px;"></span>Adding...</span>'
    }, 0)
  }

  disableSynthesizeBtn(event) {
    const btn = event.currentTarget
    setTimeout(() => {
      btn.disabled = true
      btn.innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px;"><span class="ve-spinner" style="width:12px;height:12px;border-width:1.5px;"></span>Synthesizing...</span>'
    }, 0)
    // Show synthesizing status banner
    if (this.hasSynthesizingStatusTarget) {
      this.synthesizingStatusTarget.style.display = "block"
    }
    // Track synthesis start for timeout warning
    this.synthesizeStartTime = Date.now()
    // Resume polling to detect when synthesis completes
    this.synthesizing = true
    if (!this.interval) {
      this.interval = setInterval(() => this.poll(), 5000)
    }
  }

  showTimeoutWarning() {
    if (this.interval) {
      clearInterval(this.interval)
      this.interval = null
    }
    if (this.hasSynthesizingStatusTarget) {
      this.synthesizingStatusTarget.innerHTML = `
        <div style="display: flex; align-items: center; gap: 10px;">
          <span style="color: #E65100; font-size: 16px; font-weight: 700;">&#9888;</span>
          <span><strong>Synthesis is taking longer than expected.</strong> You can reload the page to check if it completed, or wait a bit longer.</span>
        </div>`
      this.synthesizingStatusTarget.style.background = "#FFF3E0"
      this.synthesizingStatusTarget.style.borderColor = "#FFB74D"
    }
  }

  updateElapsed() {
    // Step 2 analysis elapsed time
    if (this.hasElapsedTarget) {
      const elapsed = Math.floor((Date.now() - this.startedAt) / 1000)
      this.elapsedTarget.textContent = this.formatTime(elapsed)
    }
    // Synthesis banner elapsed time (ticks every 1s, independent of poll interval)
    if (this.synthesizing && this.synthesizeStartTime && this.hasSynthesizingStatusTarget) {
      const elapsedMs = Date.now() - this.synthesizeStartTime
      const elapsedEl = this.synthesizingStatusTarget.querySelector('[data-role="synth-elapsed"]')
      if (elapsedEl) elapsedEl.textContent = this.formatTime(Math.floor(elapsedMs / 1000))
    }
  }

  formatTime(seconds) {
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
  }

  escapeHtml(str) {
    const div = document.createElement("div")
    div.textContent = str
    return div.innerHTML
  }
}
