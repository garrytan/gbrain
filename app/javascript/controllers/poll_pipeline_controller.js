import { Controller } from "@hotwired/stimulus"

// Polls the pipeline_status endpoint for live progress of the block/mute list
// sync & process pipeline. Manages three UI states: idle (button), running
// (progress panel), and complete/failed (banners).
//
// Pipeline stages:
//   idle → queued → syncing_blocks → syncing_mutes → enriching → classifying → scanning → complete
//                                         ↑ failed ← (any stage)
//
export default class extends Controller {
  static values = {
    url: String,
    initial: { type: Object, default: {} }
  }

  static targets = [
    "button", "progressPanel", "successBanner", "failedBanner",
    "stageLabel", "elapsed", "counts",
    "progressBar", "progressFill", "progressText", "eta",
    "summary", "errorMessage"
  ]

  connect() {
    this.serverStartTime = null
    this.stageStartTime = null

    // Hydrate from server-rendered initial state (no blank gap before first poll)
    const initial = this.initialValue
    if (initial && initial.stage && initial.stage !== "idle") {
      this.updateUI(initial)
    }
  }

  disconnect() {
    this.stopPolling()
    if (this.elapsedInterval) clearInterval(this.elapsedInterval)
  }

  startPolling() {
    if (this.pollInterval) return
    this.poll()
    this.pollInterval = setInterval(() => this.poll(), 2000)
    this.updateElapsed()
    this.elapsedInterval = setInterval(() => this.updateElapsed(), 1000)
  }

  stopPolling() {
    if (this.pollInterval) { clearInterval(this.pollInterval); this.pollInterval = null }
    if (this.elapsedInterval) { clearInterval(this.elapsedInterval); this.elapsedInterval = null }
  }

  async poll() {
    try {
      const response = await fetch(this.urlValue, {
        headers: { "Accept": "application/json" }
      })
      if (!response.ok) return
      const data = await response.json()
      this.updateUI(data)
    } catch (_e) {
      // Network error — keep polling
    }
  }

  updateUI(data) {
    if (data.started_at && !this.serverStartTime) {
      this.serverStartTime = new Date(data.started_at).getTime()
    }
    if (data.stage_started_at) {
      this.stageStartTime = new Date(data.stage_started_at).getTime()
    }

    if (data.stage === "idle") {
      this.showButton()
      this.stopPolling()
      return
    }

    if (data.stage === "complete") {
      this.showSuccess(data)
      this.stopPolling()
      return
    }

    if (data.stage === "failed") {
      this.showFailed(data)
      this.stopPolling()
      return
    }

    // Running state
    this.showProgress()
    this.updateStageLabel(data.stage)
    this.updateCounts(data)
    this.updateProgressBar(data)
    this.updateEta(data)
  }

  // --- Stage label ---

  updateStageLabel(stage) {
    const labels = {
      queued: "Starting pipeline...",
      syncing_blocks: "Syncing blocked accounts from X...",
      syncing_mutes: "Syncing muted accounts from X...",
      enriching: "Enriching accounts (fetching tweets + AI summary)...",
      classifying: "Classifying accounts (AI tagging)...",
      scanning: "Scanning members for matches..."
    }
    if (this.hasStageLabelTarget) {
      this.stageLabelTarget.textContent = labels[stage] || stage
    }
  }

  // --- Counts row ---

  updateCounts(data) {
    if (!this.hasCountsTarget) return
    const parts = []
    if (data.blocks_fetched > 0) parts.push(`${data.blocks_fetched} blocks fetched`)
    if (data.mutes_fetched > 0) parts.push(`${data.mutes_fetched} mutes fetched`)
    if (data.enrich_total > 0) parts.push(`${data.enriched}/${data.enrich_total} enriched`)
    if (data.classify_total > 0) parts.push(`${data.classified}/${data.classify_total} classified`)
    if (data.scan_total > 0) parts.push(`${data.scanned}/${data.scan_total} scanned`)
    this.countsTarget.textContent = parts.join(" · ")
  }

  // --- Progress bar ---

  updateProgressBar(data) {
    let current = 0, total = 0
    if (data.stage === "enriching") { current = data.enriched; total = data.enrich_total }
    else if (data.stage === "classifying") { current = data.classified; total = data.classify_total }
    else if (data.stage === "scanning") { current = data.scanned; total = data.scan_total }

    if (total > 0 && this.hasProgressBarTarget) {
      this.progressBarTarget.style.display = ""
      const pct = Math.min(100, Math.round((current / total) * 100))
      this.progressFillTarget.style.width = `${pct}%`
      if (this.hasProgressTextTarget) {
        this.progressTextTarget.textContent = `${current.toLocaleString()} / ${total.toLocaleString()} (${pct}%)`
      }
    } else if (this.hasProgressBarTarget) {
      this.progressBarTarget.style.display = "none"
    }
  }

  // --- ETA ---

  updateEta(data) {
    if (!this.hasEtaTarget || !this.stageStartTime) return
    let current = 0, total = 0
    if (data.stage === "enriching") { current = data.enriched; total = data.enrich_total }
    else if (data.stage === "classifying") { current = data.classified; total = data.classify_total }
    else if (data.stage === "scanning") { current = data.scanned; total = data.scan_total }

    if (current > 0 && total > current) {
      const elapsed = (Date.now() - this.stageStartTime) / 1000
      const rate = current / elapsed
      const remaining = (total - current) / rate
      this.etaTarget.textContent = `~${this.formatTime(Math.round(remaining))} remaining`
    } else {
      this.etaTarget.textContent = ""
    }
  }

  // --- Elapsed timer ---

  updateElapsed() {
    if (!this.hasElapsedTarget || !this.serverStartTime) return
    const elapsed = Math.floor((Date.now() - this.serverStartTime) / 1000)
    this.elapsedTarget.textContent = this.formatTime(elapsed)
  }

  // --- State transitions ---

  showButton() {
    if (this.hasButtonTarget) this.buttonTarget.style.display = ""
    if (this.hasProgressPanelTarget) this.progressPanelTarget.style.display = "none"
    if (this.hasSuccessBannerTarget) this.successBannerTarget.style.display = "none"
    if (this.hasFailedBannerTarget) this.failedBannerTarget.style.display = "none"
  }

  showProgress() {
    if (this.hasButtonTarget) this.buttonTarget.style.display = "none"
    if (this.hasProgressPanelTarget) this.progressPanelTarget.style.display = ""
    if (this.hasSuccessBannerTarget) this.successBannerTarget.style.display = "none"
    if (this.hasFailedBannerTarget) this.failedBannerTarget.style.display = "none"
    if (!this.pollInterval) this.startPolling()
  }

  showSuccess(data) {
    if (this.hasButtonTarget) this.buttonTarget.style.display = ""
    if (this.hasProgressPanelTarget) this.progressPanelTarget.style.display = "none"
    if (this.hasFailedBannerTarget) this.failedBannerTarget.style.display = "none"
    if (this.hasSuccessBannerTarget) {
      this.successBannerTarget.style.display = ""
      if (this.hasSummaryTarget) {
        const parts = []
        if (data.blocks_fetched > 0) parts.push(`${data.blocks_fetched} blocks`)
        if (data.mutes_fetched > 0) parts.push(`${data.mutes_fetched} mutes`)
        if (data.enriched > 0) parts.push(`${data.enriched} enriched`)
        if (data.classified > 0) parts.push(`${data.classified} classified`)
        if (data.scanned > 0) parts.push(`${data.scanned} scanned`)
        this.summaryTarget.textContent = parts.join(" · ")
      }
    }
    setTimeout(() => {
      if (this.hasSuccessBannerTarget) this.successBannerTarget.style.display = "none"
    }, 10000)
  }

  showFailed(data) {
    if (this.hasButtonTarget) this.buttonTarget.style.display = ""
    if (this.hasProgressPanelTarget) this.progressPanelTarget.style.display = "none"
    if (this.hasSuccessBannerTarget) this.successBannerTarget.style.display = "none"
    if (this.hasFailedBannerTarget) {
      this.failedBannerTarget.style.display = ""
      if (this.hasErrorMessageTarget) {
        this.errorMessageTarget.textContent = data.error || "Unknown error"
      }
    }
  }

  // --- Helpers ---

  formatTime(seconds) {
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
  }
}
