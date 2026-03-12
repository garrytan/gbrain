import { Controller } from "@hotwired/stimulus"
import { escapeHtml } from "utils/escape_html"

// Voice Lab coordinator controller — polls for Quick Sample and Eval Run status.
// Delegates to child controllers via Stimulus outlets:
//   odo-lab-log:     ActionCable + HTTP log streaming
//   odo-lab-eval:    Eval results rendering
//   odo-lab-modal:   Modal open/close/prefill
//   odo-lab-compare: A/B comparison + keyboard navigation
export default class extends Controller {
  static values = {
    statusUrl: String,
    logUrl: String,
    runId: Number,
    runType: String,
    runStatus: String,
    startedAt: String,
    prefillVoiceId: String
  }
  static targets = [
    "statusCard", "outputCard", "errorBanner",
    "runList", "filterTab", "sidebarItem",
    "resultsTab", "debugTab", "resultsPanel", "debugPanel"
  ]
  static outlets = ["odo-lab-log", "odo-lab-eval", "odo-lab-modal", "odo-lab-compare"]

  connect() {
    if (this.runIdValue && this.isInProgress()) {
      this.startedAt = this.startedAtValue ? new Date(this.startedAtValue).getTime() : Date.now()
      this.poll()
      this.pollInterval = setInterval(() => this.poll(), 2000)
      this.elapsedInterval = setInterval(() => this.updateElapsed(), 1000)
      // Delegate log streaming to log controller
      if (this.hasOdoLabLogOutlet) this.odoLabLogOutlet.startStreaming()
    }
  }

  // Stimulus callback: modal outlet connected after connect() finishes
  odoLabModalOutletConnected(outlet) {
    if (this.prefillVoiceIdValue) {
      outlet.prefillSampleModal({ voiceId: this.prefillVoiceIdValue })
      outlet.openSampleModal()
    }
  }

  disconnect() {
    if (this.pollInterval) clearInterval(this.pollInterval)
    if (this.elapsedInterval) clearInterval(this.elapsedInterval)
    if (this.autoEvalPollInterval) clearInterval(this.autoEvalPollInterval)
  }

  isInProgress() {
    return ["pending", "generating", "running"].includes(this.runStatusValue)
  }

  // ── Status polling ──

  async poll() {
    try {
      const url = `${this.statusUrlValue}?run_id=${this.runIdValue}`
      const response = await fetch(url, { headers: { "Accept": "application/json" } })
      if (!response.ok) return

      const data = await response.json()
      this.runStatusValue = data.status
      this.latestData = data

      if (data.started_at && !this.serverStartedAt) {
        this.serverStartedAt = new Date(data.started_at).getTime()
        this.startedAt = this.serverStartedAt
      }

      if (data.status === "completed") {
        this.stopPolling()
        if (this.hasOdoLabLogOutlet) this.odoLabLogOutlet.showFinalLog(data)
        if (data.run_type === "sample") {
          this.showSampleOutput(data)
          this.showAutoEval(data)
          if (!data.scores?.auto_eval || data.scores.auto_eval.status === "running") {
            this.startAutoEvalPolling()
          }
        } else {
          if (this.hasOdoLabEvalOutlet) this.odoLabEvalOutlet.showEvalResults(data)
        }
        if (!this.userTabOverride) this.activateTab("results")
      } else if (data.status === "failed") {
        this.stopPolling()
        if (this.hasOdoLabLogOutlet) this.odoLabLogOutlet.showFinalLog(data)
        if (data.scores && data.scores.test_cases && data.run_type === "eval") {
          if (this.hasOdoLabEvalOutlet) this.odoLabEvalOutlet.showEvalResults(data)
        }
        this.showError(data)
        if (!this.userTabOverride) this.activateTab("results")
      } else {
        this.updateStatusCard(data)
      }
    } catch (e) {
      // Silently ignore polling errors
    }
  }

  stopPolling() {
    if (this.pollInterval) { clearInterval(this.pollInterval); this.pollInterval = null }
    if (this.elapsedInterval) { clearInterval(this.elapsedInterval); this.elapsedInterval = null }
    if (this.hasOdoLabLogOutlet) this.odoLabLogOutlet.stopStreaming()
    if (this.hasStatusCardTarget) this.statusCardTarget.style.display = "none"
  }

  // ── Rich status card ──

  updateStatusCard(data) {
    if (!this.hasStatusCardTarget) return
    this.statusCardTarget.style.display = "block"

    const isSample = data.run_type === "sample"
    const elapsed = this.formatElapsed()
    const statusLabel = this.statusLabel(data.status)

    const stepNum = data.status === "pending" ? 1 : 2
    const steps = isSample
      ? ["Queued", "Generating", "Complete"]
      : ["Queued", "Running Eval", "Complete"]

    const estimate = isSample
      ? (data.est_seconds ? `~${data.est_seconds}s` : "")
      : (data.est_minutes ? `~${data.est_minutes}min` : "")

    const modelDisplay = data.model_name
      ? this.shortModelName(data.model_name)
      : (data.model_tier_label || data.model_tier || "")

    this.statusCardTarget.innerHTML = `
      <div class="lab-status-header">
        <div class="lab-status-type">${isSample ? "Quick Sample" : "Eval Run"} <span style="font-weight: 400; color: var(--hills);">#${data.id}</span></div>
        <div class="lab-status-badge lab-status-${data.status}">${statusLabel}</div>
      </div>

      <div class="lab-status-steps">
        ${steps.map((label, i) => {
          const state = i < stepNum ? "done" : (i === stepNum ? "active" : "future")
          return `<div class="lab-step lab-step-${state}">
            <div class="lab-step-dot"></div>
            <span class="lab-step-label">${label}</span>
          </div>`
        }).join('<div class="lab-step-line"></div>')}
      </div>

      <div class="lab-status-details">
        <div class="lab-status-row">
          <span class="lab-detail-label">Voice</span>
          <span class="lab-detail-value">${escapeHtml(data.voice_name || "—")}</span>
        </div>
        ${isSample ? `
        <div class="lab-status-row">
          <span class="lab-detail-label">Channel</span>
          <span class="lab-detail-value">${escapeHtml(data.channel || "—")}</span>
        </div>
        ${data.context_name ? `
        <div class="lab-status-row">
          <span class="lab-detail-label">Context</span>
          <span class="lab-detail-value">${escapeHtml(data.context_name)}</span>
        </div>` : ""}
        ${data.concept ? `
        <div class="lab-status-row">
          <span class="lab-detail-label">Concept</span>
          <span class="lab-detail-value lab-detail-concept">${escapeHtml(data.concept)}</span>
        </div>` : ""}
        ` : `
        <div class="lab-status-row">
          <span class="lab-detail-label">Suite</span>
          <span class="lab-detail-value">${escapeHtml(data.eval_suite || "—")}</span>
        </div>
        <div class="lab-status-row">
          <span class="lab-detail-label">Tier</span>
          <span class="lab-detail-value">${escapeHtml(data.eval_tier_label || data.eval_tier || "—")}</span>
        </div>
        `}
        <div class="lab-status-row">
          <span class="lab-detail-label">Model</span>
          <span class="lab-detail-value"><code>${escapeHtml(modelDisplay)}</code></span>
        </div>
      </div>

      <div class="lab-status-timer">
        <div class="lab-timer-bar">
          <div class="lab-timer-spinner"></div>
          <span class="lab-timer-elapsed" data-odo-lab-elapsed>${elapsed}</span>
          ${estimate ? `<span class="lab-timer-estimate">${estimate} est.</span>` : ""}
        </div>
        ${data.est_cost_tier || data.est_cost_eval ? `
        <div class="lab-timer-cost">~$${isSample ? data.est_cost_tier : data.est_cost_eval} est. cost</div>
        ` : ""}
      </div>
    `
  }

  statusLabel(status) {
    const labels = {
      pending: "Queued",
      generating: "Generating",
      running: "Running",
      completed: "Completed",
      failed: "Failed"
    }
    return labels[status] || status
  }

  shortModelName(model) {
    if (!model) return ""
    const match = model.match(/claude-(\w+)-(\d+)-(\d+)/)
    if (match) {
      const name = match[1].charAt(0).toUpperCase() + match[1].slice(1)
      return `${name} ${match[2]}.${match[3]}`
    }
    return model
  }

  updateElapsed() {
    const el = this.element.querySelector("[data-odo-lab-elapsed]")
    if (!el || !this.startedAt) return
    el.textContent = this.formatElapsed()
  }

  formatElapsed() {
    if (!this.startedAt) return "0s"
    const seconds = Math.floor((Date.now() - this.startedAt) / 1000)
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
  }

  // ── Sample output ──

  showSampleOutput(data) {
    if (!this.hasOutputCardTarget) return
    this.outputCardTarget.style.display = "block"
    const meta = [
      data.generation_time_ms ? `${(data.generation_time_ms / 1000).toFixed(1)}s` : null,
      data.model_id ? escapeHtml(data.model_id) : null,
      data.token_count ? `${data.token_count.toLocaleString()} tokens` : null,
      data.estimated_cost ? `$${escapeHtml(String(data.estimated_cost))}` : null
    ].filter(Boolean).join(" · ")

    this.outputCardTarget.innerHTML = `
      <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 8px;">
        Output (${escapeHtml(data.channel || "")})
      </div>
      ${data.output_title ? `<div style="font-size: 18px; font-weight: 700; color: var(--earth-dark); margin-bottom: 8px;">${escapeHtml(data.output_title)}</div>` : ""}
      <div style="white-space: pre-wrap; color: var(--earth-dark); line-height: 1.7; font-size: 14px; margin-bottom: 12px;">${escapeHtml(data.output_body || "")}</div>
      <div style="font-size: 11px; color: var(--hills); font-family: monospace; padding-top: 8px; border-top: 1px solid var(--fog);">${meta}</div>
      <div style="display: flex; gap: 6px; margin-top: 8px;">
        <button class="lab-copy-btn" style="font-size: 12px; padding: 4px 12px; border: 1px solid var(--fog-dark); border-radius: 4px; background: white; cursor: pointer; color: var(--hills);">Copy</button>
        <button class="lab-copy-md-btn" style="font-size: 12px; padding: 4px 12px; border: 1px solid var(--fog-dark); border-radius: 4px; background: white; cursor: pointer; color: var(--hills);">Copy MD</button>
      </div>`

    this._sampleTitle = data.output_title || ""
    this._sampleBody = data.output_body || ""

    const copyBtn = this.outputCardTarget.querySelector(".lab-copy-btn")
    if (copyBtn) {
      copyBtn.addEventListener("click", () => this.copySampleOutput())
    }
    const copyMdBtn = this.outputCardTarget.querySelector(".lab-copy-md-btn")
    if (copyMdBtn) {
      copyMdBtn.addEventListener("click", () => this.copySampleMarkdown())
    }
  }

  // ── Error ──

  showError(data) {
    if (!this.hasErrorBannerTarget) return
    this.errorBannerTarget.style.display = "block"
    const duration = data.started_at && data.completed_at
      ? `${Math.round((new Date(data.completed_at) - new Date(data.started_at)) / 1000)}s`
      : "—"
    const startedAt = data.started_at ? new Date(data.started_at).toLocaleString() : "—"

    this.errorBannerTarget.innerHTML = `
      <div class="lab-error-icon">✗</div>
      <div class="lab-error-content">
        <div class="lab-error-title">${data.run_type === "eval" ? "Eval" : "Generation"} Failed</div>
        <div style="font-size: 11px; color: var(--hills); margin: 4px 0 8px; font-family: monospace;">
          Run #${data.id} · ${escapeHtml(data.voice_name || "—")} · ${escapeHtml(data.model_tier || "—")}
          ${data.eval_suite ? ` · ${escapeHtml(data.eval_suite)}/${escapeHtml(data.eval_tier || "")}` : ""}
          · Started ${startedAt} · Duration ${duration}
        </div>
        <div class="lab-error-message">${escapeHtml(data.error_message || "Unknown error")}</div>
      </div>`
  }

  // ── Auto-eval display ──

  showAutoEval(data) {
    if (!this.hasOutputCardTarget) return
    const autoEval = data.scores?.auto_eval
    if (!autoEval) return

    const existing = this.outputCardTarget.parentElement?.querySelector(".lab-auto-eval")
    if (existing) existing.remove()

    const container = document.createElement("div")
    container.className = "lab-auto-eval"
    container.style.cssText = "margin-top: 16px; padding: 16px; border: 1px solid var(--fog-dark); border-radius: 8px; background: var(--snow);"

    if (autoEval.status === "running") {
      container.innerHTML = `
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 8px;">
          Auto-Eval <span style="color: #1565C0;">running...</span>
        </div>
        <div style="display: flex; align-items: center; gap: 8px; color: var(--hills); font-size: 12px;">
          <div class="lab-timer-spinner" style="width: 12px; height: 12px;"></div>
          Running PG + Berkeley persona judges (~10s)
        </div>`
    } else if (autoEval.status === "failed") {
      container.innerHTML = `
        <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #C62828; margin-bottom: 8px;">
          Auto-Eval Failed
        </div>
        <div style="font-size: 12px; color: #C62828;">${escapeHtml(autoEval.error || "Unknown error")}</div>`
    } else {
      let html = `<div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 12px;">Auto-Eval Scores</div>`

      const judges = ["pg_approval", "berkeley_reader"]
      judges.forEach(judge => {
        const result = autoEval[judge]
        if (!result) return
        if (result.error) {
          html += `<div style="margin-bottom: 8px; font-size: 12px; color: #C62828;">${escapeHtml(judge.replace(/_/g, " "))}: ${escapeHtml(result.error)}</div>`
          return
        }
        const score = result.score
        if (score == null) return
        const pct = Math.round(score * 100)
        const color = pct >= 70 ? "#2E7D32" : (pct >= 50 ? "#F57F17" : "#C62828")
        const label = judge === "pg_approval" ? "PG Approval" : "Berkeley Reader"
        html += `
          <div style="margin-bottom: 12px;">
            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px;">
              <span style="font-size: 12px; font-weight: 600; color: var(--earth-dark); width: 120px;">${label}</span>
              <div style="flex: 1; height: 6px; background: var(--fog); border-radius: 3px; overflow: hidden;">
                <div style="width: ${pct}%; height: 100%; background: ${color}; border-radius: 3px;"></div>
              </div>
              <span style="font-size: 12px; font-family: monospace; font-weight: 600; color: ${color}; min-width: 40px; text-align: right;">${pct}%</span>
            </div>
            ${result.critique ? `<div style="font-size: 12px; color: var(--earth-dark); line-height: 1.5; padding-left: 128px; margin-top: 4px;">${escapeHtml(result.critique)}</div>` : ""}
          </div>`
      })
      container.innerHTML = html
    }

    this.outputCardTarget.parentElement?.insertBefore(container, this.outputCardTarget.nextSibling)
  }

  startAutoEvalPolling() {
    if (this.autoEvalPollInterval) return
    let attempts = 0
    this.autoEvalPollInterval = setInterval(async () => {
      attempts++
      if (attempts > 30) {
        clearInterval(this.autoEvalPollInterval)
        this.autoEvalPollInterval = null
        return
      }
      try {
        const url = `${this.statusUrlValue}?run_id=${this.runIdValue}`
        const resp = await fetch(url, { headers: { "Accept": "application/json" } })
        if (!resp.ok) return
        const data = await resp.json()
        const ae = data.scores?.auto_eval
        if (ae && ae.status !== "running") {
          clearInterval(this.autoEvalPollInterval)
          this.autoEvalPollInterval = null
          this.showAutoEval(data)
        } else if (ae?.status === "running") {
          this.showAutoEval(data)
        }
      } catch (e) { /* ignore */ }
    }, 2000)
  }

  // ── Sidebar filter tabs ──

  filterRuns(event) {
    const filter = event.currentTarget.dataset.filter

    this.filterTabTargets.forEach(tab => {
      const isActive = tab.dataset.filter === filter
      tab.style.borderBottom = isActive ? "2px solid var(--earth-dark)" : "none"
      tab.style.fontWeight = isActive ? "600" : "400"
      tab.style.color = isActive ? "var(--earth-dark)" : "#9ca3af"
    })

    this.sidebarItemTargets.forEach(item => {
      if (filter === "all") {
        item.style.display = ""
      } else {
        item.style.display = item.dataset.runType === filter ? "" : "none"
      }
    })
    if (this.hasOdoLabCompareOutlet) this.odoLabCompareOutlet.resetFocus()
  }

  // ── Results/Debug tabs ──

  switchTab(event) {
    const tab = event.currentTarget.dataset.tab
    this.userTabOverride = true
    this.activateTab(tab)
  }

  activateTab(tab) {
    this.activeTab = tab
    const isResults = tab === "results"
    if (this.hasResultsTabTarget) {
      this.resultsTabTarget.style.borderBottom = isResults ? "2px solid var(--earth-dark)" : "2px solid transparent"
      this.resultsTabTarget.style.fontWeight = isResults ? "600" : "400"
      this.resultsTabTarget.style.color = isResults ? "var(--earth-dark)" : "#9ca3af"
    }
    if (this.hasDebugTabTarget) {
      this.debugTabTarget.style.borderBottom = !isResults ? "2px solid var(--earth-dark)" : "2px solid transparent"
      this.debugTabTarget.style.fontWeight = !isResults ? "600" : "400"
      this.debugTabTarget.style.color = !isResults ? "var(--earth-dark)" : "#9ca3af"
    }
    if (this.hasResultsPanelTarget) this.resultsPanelTarget.style.display = isResults ? "" : "none"
    if (this.hasDebugPanelTarget) this.debugPanelTarget.style.display = !isResults ? "" : "none"
  }

  // ── Copy sample output ──

  copySampleOutput(event) {
    const title = this._sampleTitle || this.outputCardTarget?.querySelector("[style*='font-size: 18px']")?.textContent || ""
    const body = this._sampleBody || this.outputCardTarget?.querySelector("[style*='white-space: pre-wrap']")?.textContent || ""
    const text = title ? `${title}\n\n${body}` : body
    this._copyWithFeedback(text, event?.currentTarget)
  }

  copySampleMarkdown(event) {
    const title = this._sampleTitle || this.outputCardTarget?.querySelector("[style*='font-size: 18px']")?.textContent || ""
    const body = this._sampleBody || this.outputCardTarget?.querySelector("[style*='white-space: pre-wrap']")?.textContent || ""
    const md = title ? `# ${title}\n\n${body}` : body
    this._copyWithFeedback(md, event?.currentTarget)
  }

  _copyWithFeedback(text, btn) {
    navigator.clipboard.writeText(text).then(() => {
      if (!btn) return
      const original = btn.textContent
      btn.textContent = "Copied!"
      setTimeout(() => { btn.textContent = original }, 1500)
    })
  }
}
