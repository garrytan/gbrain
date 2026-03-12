import { Controller } from "@hotwired/stimulus"
import { createConsumer } from "@rails/actioncable"

// Voice Lab controller — polls for Quick Sample and Eval Run status.
// Uses ActionCable for real-time log streaming from eval subprocess.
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
    "statusCard", "outputCard", "evalResults", "errorBanner",
    "channelSelect", "targetUserRow", "logPanel", "logContent",
    "sampleModal", "evalModal", "runList", "filterTab", "sidebarItem",
    "resultsTab", "debugTab", "resultsPanel", "debugPanel",
    "singleRunView", "comparePanel"
  ]

  connect() {
    if (this.runIdValue && this.isInProgress()) {
      this.startedAt = this.startedAtValue ? new Date(this.startedAtValue).getTime() : Date.now()
      this.poll()
      this.pollInterval = setInterval(() => this.poll(), 2000)
      this.elapsedInterval = setInterval(() => this.updateElapsed(), 1000)
      // Use HTTP polling for log content (reliable, offset-based dedup).
      // ActionCable provides the "done" signal for immediate completion detection.
      if (this.logUrlValue) this.startLogPolling()
      this.subscribeToLog()
    }
    // Render stored eval results on page load (completed run)
    if (this.hasEvalResultsTarget) {
      const evalData = this.evalResultsTarget.dataset.evalData
      if (evalData) {
        try {
          this.showEvalResults(JSON.parse(evalData))
        } catch (e) { /* ignore parse errors */ }
      }
    }
    if (this.hasChannelSelectTarget) {
      this.toggleTargetUser()
    }
    // Keyboard navigation
    this._handleKeydown = this._handleKeydown.bind(this)
    document.addEventListener("keydown", this._handleKeydown)
    // Auto-open sample modal when arriving from "Test in Lab" button
    if (this.prefillVoiceIdValue) {
      this.prefillSampleModal({ voiceId: this.prefillVoiceIdValue })
      this.openSampleModal()
    }
  }

  disconnect() {
    if (this.pollInterval) clearInterval(this.pollInterval)
    if (this.elapsedInterval) clearInterval(this.elapsedInterval)
    if (this.logPollInterval) clearInterval(this.logPollInterval)
    this.unsubscribeLog()
    if (this.autoEvalPollInterval) clearInterval(this.autoEvalPollInterval)
    if (this._handleKeydown) document.removeEventListener("keydown", this._handleKeydown)
  }

  isInProgress() {
    return ["pending", "generating", "running"].includes(this.runStatusValue)
  }

  // ── ActionCable log streaming ──

  subscribeToLog() {
    if (!this.hasLogContentTarget) return
    if (!this.logContentTarget.textContent.trim()) {
      this.logContentTarget.textContent = "Waiting for eval output...\n"
      this.logWaiting = true
      this.logPanelTarget.style.display = "block"
    }
    this.cable = createConsumer()
    this.logSubscription = this.cable.subscriptions.create(
      { channel: "VoiceLabLogChannel", run_id: this.runIdValue },
      {
        received: (data) => {
          if (data.done) {
            this.logDone = true
            // Do one final poll to get any remaining content
            this.pollLog()
          }
        }
      }
    )
  }

  unsubscribeLog() {
    if (this.logSubscription) {
      this.logSubscription.unsubscribe()
      this.logSubscription = null
    }
    if (this.cable) {
      this.cable.disconnect()
      this.cable = null
    }
  }

  // HTTP polling for log content — reliable offset-based incremental reads
  startLogPolling() {
    if (this.logPollInterval) return
    this.logPollOffset = 0
    this.logPollInterval = setInterval(() => this.pollLog(), 1500)
  }

  async pollLog() {
    if (!this.runIdValue || !this.logUrlValue) return
    try {
      const url = `${this.logUrlValue}?run_id=${this.runIdValue}&offset=${this.logPollOffset}`
      const resp = await fetch(url, { headers: { "Accept": "application/json" } })
      if (!resp.ok) return
      const data = await resp.json()
      if (data.content) {
        // Clear placeholder on first real content
        if (this.logWaiting) {
          this.logContentTarget.textContent = ""
          this.logWaiting = false
        }
        this.appendLog(data.content)
        this.logPollOffset = data.offset
      }
      if (data.done) {
        this.logDone = true
        if (this.logPollInterval) { clearInterval(this.logPollInterval); this.logPollInterval = null }
      }
    } catch (e) { /* ignore */ }
  }

  copyLog(event) {
    if (!this.hasLogContentTarget) return
    const text = this.logContentTarget.textContent
    navigator.clipboard.writeText(text).then(() => {
      const btn = event.currentTarget
      const original = btn.textContent
      btn.textContent = "Copied!"
      setTimeout(() => { btn.textContent = original }, 1500)
    })
  }

  appendLog(text) {
    if (!this.hasLogContentTarget || !this.hasLogPanelTarget) return
    const el = this.logContentTarget
    // Check if user has scrolled up before appending
    const wasAtBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < 30
    el.textContent += text
    this.logPanelTarget.style.display = "block"
    // Only auto-scroll if user hasn't scrolled up
    if (wasAtBottom) {
      el.scrollTop = el.scrollHeight
    }
  }

  async poll() {
    try {
      const url = `${this.statusUrlValue}?run_id=${this.runIdValue}`
      const response = await fetch(url, { headers: { "Accept": "application/json" } })
      if (!response.ok) return

      const data = await response.json()
      this.runStatusValue = data.status
      this.latestData = data

      // Use server-provided started_at for accurate elapsed time
      if (data.started_at && !this.serverStartedAt) {
        this.serverStartedAt = new Date(data.started_at).getTime()
        this.startedAt = this.serverStartedAt
      }

      if (data.status === "completed") {
        this.stopPolling()
        this.showFinalLog(data)
        if (data.run_type === "sample") {
          this.showSampleOutput(data)
          this.showAutoEval(data)
          // Start polling for auto-eval scores (runs ~10s after generation completes)
          if (!data.scores?.auto_eval || data.scores.auto_eval.status === "running") {
            this.startAutoEvalPolling()
          }
        } else {
          this.showEvalResults(data)
        }
        if (!this.userTabOverride) this.activateTab("results")
      } else if (data.status === "failed") {
        this.stopPolling()
        this.showFinalLog(data)
        // Show rich eval results even on failure (e.g. 17/18 passed still has valuable data)
        if (data.scores && data.scores.test_cases && data.run_type === "eval") {
          this.showEvalResults(data)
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
    if (this.logPollInterval) { clearInterval(this.logPollInterval); this.logPollInterval = null }
    // Keep the cable subscription open briefly to catch final messages,
    // then disconnect after a short delay
    setTimeout(() => this.unsubscribeLog(), 3000)
    if (this.hasStatusCardTarget) this.statusCardTarget.style.display = "none"
  }

  // If the log panel is empty after completion (ActionCable missed it or wasn't connected),
  // fall back to the stored generation_response from the DB.
  showFinalLog(data) {
    if (!this.hasLogContentTarget || !this.hasLogPanelTarget) return
    // If we already have log content from ActionCable, keep it
    if (this.logContentTarget.textContent.trim()) return
    // Fall back to stored output
    if (data.generation_response) {
      this.logContentTarget.textContent = data.generation_response
      this.logPanelTarget.style.display = "block"
    }
  }

  // ── Rich status card ──

  updateStatusCard(data) {
    if (!this.hasStatusCardTarget) return
    this.statusCardTarget.style.display = "block"

    const isSample = data.run_type === "sample"
    const elapsed = this.formatElapsed()
    const statusLabel = this.statusLabel(data.status)

    // Step progress: pending=1, generating/running=2, completed=3
    const stepNum = data.status === "pending" ? 1 : 2
    const steps = isSample
      ? ["Queued", "Generating", "Complete"]
      : ["Queued", "Running Eval", "Complete"]

    // Estimate
    const estimate = isSample
      ? (data.est_seconds ? `~${data.est_seconds}s` : "")
      : (data.est_minutes ? `~${data.est_minutes}min` : "")

    // Model badge
    const modelDisplay = data.model_name
      ? this.shortModelName(data.model_name)
      : (data.model_tier_label || data.model_tier || "")

    // Build the card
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
          <span class="lab-detail-value">${this.escapeHtml(data.voice_name || "—")}</span>
        </div>
        ${isSample ? `
        <div class="lab-status-row">
          <span class="lab-detail-label">Channel</span>
          <span class="lab-detail-value">${this.escapeHtml(data.channel || "—")}</span>
        </div>
        ${data.context_name ? `
        <div class="lab-status-row">
          <span class="lab-detail-label">Context</span>
          <span class="lab-detail-value">${this.escapeHtml(data.context_name)}</span>
        </div>` : ""}
        ${data.concept ? `
        <div class="lab-status-row">
          <span class="lab-detail-label">Concept</span>
          <span class="lab-detail-value lab-detail-concept">${this.escapeHtml(data.concept)}</span>
        </div>` : ""}
        ` : `
        <div class="lab-status-row">
          <span class="lab-detail-label">Suite</span>
          <span class="lab-detail-value">${this.escapeHtml(data.eval_suite || "—")}</span>
        </div>
        <div class="lab-status-row">
          <span class="lab-detail-label">Tier</span>
          <span class="lab-detail-value">${this.escapeHtml(data.eval_tier_label || data.eval_tier || "—")}</span>
        </div>
        `}
        <div class="lab-status-row">
          <span class="lab-detail-label">Model</span>
          <span class="lab-detail-value"><code>${this.escapeHtml(modelDisplay)}</code></span>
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
    // claude-haiku-4-5-20251001 → Haiku 4.5
    // claude-sonnet-4-6 → Sonnet 4.6
    // claude-opus-4-6 → Opus 4.6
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
      data.model_id ? this.escapeHtml(data.model_id) : null,
      data.token_count ? `${data.token_count.toLocaleString()} tokens` : null,
      data.estimated_cost ? `$${this.escapeHtml(String(data.estimated_cost))}` : null
    ].filter(Boolean).join(" · ")

    this.outputCardTarget.innerHTML = `
      <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 8px;">
        Output (${this.escapeHtml(data.channel || "")})
      </div>
      ${data.output_title ? `<div style="font-size: 18px; font-weight: 700; color: var(--earth-dark); margin-bottom: 8px;">${this.escapeHtml(data.output_title)}</div>` : ""}
      <div style="white-space: pre-wrap; color: var(--earth-dark); line-height: 1.7; font-size: 14px; margin-bottom: 12px;">${this.escapeHtml(data.output_body || "")}</div>
      <div style="font-size: 11px; color: var(--hills); font-family: monospace; padding-top: 8px; border-top: 1px solid var(--fog);">${meta}</div>
      <div style="display: flex; gap: 6px; margin-top: 8px;">
        <button class="lab-copy-btn" style="font-size: 12px; padding: 4px 12px; border: 1px solid var(--fog-dark); border-radius: 4px; background: white; cursor: pointer; color: var(--hills);">Copy</button>
        <button class="lab-copy-md-btn" style="font-size: 12px; padding: 4px 12px; border: 1px solid var(--fog-dark); border-radius: 4px; background: white; cursor: pointer; color: var(--hills);">Copy MD</button>
      </div>`

    // Store data for copy methods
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

  // ── Eval results ──

  showEvalResults(data) {
    if (!this.hasEvalResultsTarget) return
    this.evalResultsTarget.style.display = "block"
    const scores = data.scores || {}
    const noResults = data.error_message === "Eval completed but results not found in S3"

    // Rich results (has test_cases array from build_rich_results)
    if (scores.test_cases && scores.test_cases.length > 0) {
      this.renderRichEvalResults(scores, data)
      return
    }

    // Fallback: flat averages (legacy format)
    const duration = data.started_at && data.completed_at
      ? `${Math.round((new Date(data.completed_at) - new Date(data.started_at)) / 1000)}s`
      : "—"
    const averages = scores.averages || scores
    let scoresHtml = ""
    if (typeof averages === "object" && Object.keys(averages).length > 0) {
      scoresHtml = this.renderScoreBars(averages)
    }

    this.evalResultsTarget.innerHTML = `
      <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 12px;">
        Eval Results
      </div>
      ${noResults ? `<div style="color: #F57F17; font-size: 13px; margin-bottom: 12px;">Eval completed but results are not yet available in S3. They may appear shortly.</div>` : ""}
      ${scoresHtml || `<div style="color: var(--hills); font-size: 13px;">No detailed scores available.</div>`}
      <div style="font-size: 11px; color: var(--hills); font-family: monospace; margin-top: 12px; padding-top: 8px; border-top: 1px solid var(--fog);">
        Duration: ${duration} · Cost: ${data.estimated_cost ? "$" + data.estimated_cost : "—"}
      </div>`
  }

  renderRichEvalResults(scores, data) {
    const summary = scores.summary || {}
    const testCases = scores.test_cases || []
    const averages = scores.averages || {}
    const baseline = scores.baseline || {}
    const hasBaseline = Object.keys(baseline).length > 0

    const passCount = summary.passed ?? testCases.filter(t => t.passed).length
    const totalCount = summary.total ?? testCases.length
    const allPassed = passCount === totalCount
    const summaryColor = allPassed ? "#2E7D32" : "#C62828"

    // Summary header
    let html = `
      <div style="margin-bottom: 16px;">
        <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 8px;">
          <span style="font-size: 20px; font-weight: 700; color: ${summaryColor};">${passCount}/${totalCount} passed</span>
          <span style="font-size: 12px; color: var(--hills);">${summary.tier || ""} tier</span>
          ${summary.duration ? `<span style="font-size: 12px; color: var(--hills);">${Math.round(summary.duration)}s</span>` : ""}
          ${scores.git_sha ? `<span style="font-size: 11px; font-family: monospace; color: var(--hills);">${this.escapeHtml(scores.git_sha)}</span>` : ""}
        </div>
      </div>`

    // Aggregate score bars with baseline comparison
    html += `<div style="margin-bottom: 20px; padding: 12px 16px; background: var(--snow); border-radius: 6px; border: 1px solid var(--fog);">
      <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 8px;">
        Average Scores${hasBaseline ? " (vs. baseline)" : ""}
      </div>
      ${this.renderScoreBarsWithBaseline(averages, baseline)}
    </div>`

    // Critique summary (AI-generated recommendations)
    const cs = scores.critique_summary
    if (cs) {
      // Failure analysis first — most actionable
      if (cs.failure_analysis?.length) {
        html += `<div style="margin-bottom: 20px; padding: 16px; background: #FFF5F5; border: 1px solid #FED7D7; border-radius: 6px;">
          <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #C62828; margin-bottom: 12px;">
            &#10007; Failure Analysis
          </div>
          ${cs.failure_analysis.map(f => {
            // Structured format: { test, why, fixes[] }
            if (typeof f === "object" && f.test) {
              let block = `<div style="margin-bottom: 16px; padding: 12px; background: white; border-radius: 4px; border: 1px solid #FECACA;">
                <div style="font-size: 13px; font-weight: 700; color: #991B1B; margin-bottom: 6px;">${this.escapeHtml(f.test)}</div>`
              if (f.why) {
                block += `<div style="font-size: 13px; color: #7F1D1D; margin-bottom: 10px; padding-left: 12px; border-left: 3px solid #EF4444;">
                  <span style="font-weight: 600;">Why:</span> ${this.escapeHtml(f.why)}
                </div>`
              }
              if (f.fixes?.length) {
                block += `<div style="margin-top: 8px;">
                  <div style="font-size: 11px; font-weight: 600; color: #92400E; margin-bottom: 6px;">Suggested Fixes</div>
                  ${f.fixes.map((fix, i) => `<div style="font-size: 12px; color: #78350F; margin-bottom: 4px; padding-left: 12px; display: flex; gap: 6px;">
                    <span style="font-weight: 600; color: #B45309; min-width: 14px;">${i + 1}.</span>
                    <span>${this.escapeHtml(fix)}</span>
                  </div>`).join("")}
                </div>`
              }
              block += `</div>`
              return block
            }
            // Legacy plain string format
            return `<div style="font-size: 13px; color: #7F1D1D; margin-bottom: 6px; padding-left: 12px; border-left: 2px solid #EF4444;">
              ${this.escapeHtml(f)}
            </div>`
          }).join("")}
        </div>`
      }

      const hasRecommendations = cs.recommendations?.length || cs.patterns?.length || cs.strengths?.length
      if (hasRecommendations) {
        html += `<div style="margin-bottom: 20px; padding: 16px; background: #FFFBEB; border: 1px solid #FDE68A; border-radius: 6px;">
          <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #92400E; margin-bottom: 10px;">
            Voice Prompt Recommendations
          </div>
          ${cs.recommendations?.length ? `
            <div style="margin-bottom: 12px;">
              ${cs.recommendations.map(r => `<div style="font-size: 13px; color: #78350F; margin-bottom: 6px; padding-left: 12px; border-left: 2px solid #F59E0B;">
                ${this.escapeHtml(r)}
              </div>`).join("")}
            </div>` : ""}
          ${cs.patterns?.length ? `
            <div style="margin-bottom: 12px;">
              <div style="font-size: 11px; font-weight: 600; color: #92400E; margin-bottom: 4px;">Recurring Patterns</div>
              ${cs.patterns.map(p => `<div style="font-size: 12px; color: #92400E; margin-bottom: 3px; padding-left: 8px;">&bull; ${this.escapeHtml(p)}</div>`).join("")}
            </div>` : ""}
          ${cs.strengths?.length ? `
            <div>
              <div style="font-size: 11px; font-weight: 600; color: #065F46; margin-bottom: 4px;">Strengths (keep doing)</div>
              ${cs.strengths.map(s => `<div style="font-size: 12px; color: #065F46; margin-bottom: 3px; padding-left: 8px;">&#10003; ${this.escapeHtml(s)}</div>`).join("")}
            </div>` : ""}
        </div>`
      }
    }

    // Per-test-case cards — sort failed tests first
    const sortedTests = [...testCases].sort((a, b) => (a.passed === b.passed ? 0 : a.passed ? 1 : -1))
    const failedCount = sortedTests.filter(t => !t.passed).length

    html += `<div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 8px;">
      Test Cases (${testCases.length})${failedCount > 0 ? ` · <span style="color: #C62828;">${failedCount} failed</span>` : ""}
    </div>`

    sortedTests.forEach((tc, idx) => {
      const passed = tc.passed
      const statusIcon = passed ? "&#10003;" : "&#10007;"
      const statusColor = passed ? "#2E7D32" : "#C62828"
      const titleText = tc.title || tc.name || `Test ${idx + 1}`
      const nameText = tc.name ? tc.name.replace(/_/g, " ") : ""
      const tcScores = tc.scores || {}
      const critiques = tc.critiques || {}
      const hasCritiques = Object.keys(critiques).length > 0
      const failures = tc.failures || []
      // Auto-expand failed tests — they're the ones you need to read
      const detailDisplay = passed ? "none" : "block"

      html += `
        <div style="border: 1px solid ${passed ? "var(--fog-dark)" : "#FED7D7"}; border-radius: 6px; margin-bottom: 8px; overflow: hidden; background: ${passed ? "white" : "#FFFAFA"};">
          <div style="display: flex; align-items: center; gap: 8px; padding: 10px 14px; cursor: pointer; user-select: none;"
               onclick="this.parentElement.querySelector('.lab-tc-detail').style.display = this.parentElement.querySelector('.lab-tc-detail').style.display === 'none' ? 'block' : 'none'">
            <span style="font-size: 14px; color: ${statusColor}; font-weight: 700;">${statusIcon}</span>
            <span style="font-size: 13px; font-weight: 600; color: var(--earth-dark); flex: 1;">${this.escapeHtml(titleText)}</span>
            ${Object.entries(tcScores).filter(([k]) => ["pg_approval", "berkeley_reader"].includes(k)).map(([k, v]) => {
              const pct = Math.round(v * 100)
              const c = pct >= 70 ? "#2E7D32" : (pct >= 50 ? "#F57F17" : "#C62828")
              const label = k === "pg_approval" ? "PG" : "BR"
              return `<span style="font-size: 11px; font-family: monospace; color: ${c}; padding: 2px 6px; background: ${pct >= 70 ? "#E8F5E9" : (pct >= 50 ? "#FFF8E1" : "#FFEBEE")}; border-radius: 3px;">${label} ${pct}%</span>`
            }).join("")}
            ${tc.duration_s ? `<span style="font-size: 11px; color: var(--hills);">${tc.duration_s}s</span>` : ""}
            <span style="font-size: 11px; color: var(--hills);">&#9660;</span>
          </div>
          <div class="lab-tc-detail" style="display: ${detailDisplay}; padding: 0 14px 12px; border-top: 1px solid var(--fog);">
            <div style="font-size: 11px; color: var(--hills); margin: 8px 0 4px;">${this.escapeHtml(nameText)}</div>
            ${failures.length > 0 ? `<div style="background: #FFEBEE; padding: 8px 10px; border-radius: 4px; margin-bottom: 8px;">
              ${failures.map(f => `<div style="font-size: 12px; color: #C62828;">${this.escapeHtml(f)}</div>`).join("")}
            </div>` : ""}
            ${Object.keys(tcScores).length > 0 ? `<div style="margin: 8px 0;">${this.renderScoreBars(tcScores)}</div>` : ""}
            ${hasCritiques ? Object.entries(critiques).map(([judge, text]) => `
              <div style="margin-top: 10px;">
                <div style="font-size: 11px; font-weight: 600; color: var(--hills); text-transform: uppercase; margin-bottom: 4px;">${this.escapeHtml(judge.replace(/_/g, " "))}</div>
                <div style="font-size: 13px; color: var(--earth-dark); line-height: 1.6; white-space: pre-wrap;">${this.escapeHtml(text)}</div>
              </div>
            `).join("") : ""}
          </div>
        </div>`
    })

    this.evalResultsTarget.innerHTML = html
  }

  renderScoreBars(scores, filterKeys) {
    const entries = Object.entries(scores).filter(([k, v]) => typeof v === "number")
    if (filterKeys) entries.filter(([k]) => filterKeys.includes(k))
    return entries.map(([key, val]) => {
      const pct = Math.round(val * 100)
      const color = pct >= 70 ? "#2E7D32" : (pct >= 50 ? "#F57F17" : "#C62828")
      return `<div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px;">
        <span style="width: 180px; font-size: 12px; color: var(--earth-dark);">${this.escapeHtml(key.replace(/_/g, " "))}</span>
        <div style="flex: 1; height: 6px; background: var(--fog); border-radius: 3px; overflow: hidden;">
          <div style="width: ${pct}%; height: 100%; background: ${color}; border-radius: 3px; transition: width 0.5s;"></div>
        </div>
        <span style="font-size: 12px; font-family: monospace; color: ${color}; min-width: 40px; text-align: right;">${pct}%</span>
      </div>`
    }).join("")
  }

  renderScoreBarsWithBaseline(averages, baseline) {
    return Object.entries(averages).filter(([k, v]) => typeof v === "number").map(([key, val]) => {
      const pct = Math.round(val * 100)
      const color = pct >= 70 ? "#2E7D32" : (pct >= 50 ? "#F57F17" : "#C62828")
      const bl = baseline[key]
      let deltaHtml = ""
      if (bl && bl.delta != null) {
        const dp = Math.round(bl.delta * 100)
        const dc = dp > 0 ? "#2E7D32" : (dp < 0 ? "#C62828" : "var(--hills)")
        const arrow = dp > 0 ? "&#9650;" : (dp < 0 ? "&#9660;" : "")
        deltaHtml = `<span style="font-size: 11px; font-family: monospace; color: ${dc}; min-width: 60px; text-align: right;">${arrow} ${dp > 0 ? "+" : ""}${dp}%</span>`
      }
      return `<div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px;">
        <span style="width: 180px; font-size: 12px; color: var(--earth-dark);">${this.escapeHtml(key.replace(/_/g, " "))}</span>
        <div style="flex: 1; height: 6px; background: var(--fog); border-radius: 3px; overflow: hidden;">
          <div style="width: ${pct}%; height: 100%; background: ${color}; border-radius: 3px; transition: width 0.5s;"></div>
        </div>
        <span style="font-size: 12px; font-family: monospace; color: ${color}; min-width: 40px; text-align: right;">${pct}%</span>
        ${deltaHtml}
      </div>`
    }).join("")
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
          Run #${data.id} · ${this.escapeHtml(data.voice_name || "—")} · ${this.escapeHtml(data.model_tier || "—")}
          ${data.eval_suite ? ` · ${this.escapeHtml(data.eval_suite)}/${this.escapeHtml(data.eval_tier || "")}` : ""}
          · Started ${startedAt} · Duration ${duration}
        </div>
        <div class="lab-error-message">${this.escapeHtml(data.error_message || "Unknown error")}</div>
      </div>`
  }

  // ── Channel picker ──

  channelChanged() {
    this.toggleTargetUser()
  }

  toggleTargetUser() {
    if (!this.hasTargetUserRowTarget || !this.hasChannelSelectTarget) return
    const isEmail = ["digest", "reply", "welcome"].includes(this.channelSelectTarget.value)
    this.targetUserRowTarget.style.display = isEmail ? "block" : "none"
  }

  escapeHtml(str) {
    const div = document.createElement("div")
    div.textContent = str
    return div.innerHTML
  }

  // ── Auto-eval display ──

  showAutoEval(data) {
    if (!this.hasOutputCardTarget) return
    const autoEval = data.scores?.auto_eval
    if (!autoEval) return

    // Remove existing auto-eval section if any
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
        <div style="font-size: 12px; color: #C62828;">${this.escapeHtml(autoEval.error || "Unknown error")}</div>`
    } else {
      // Completed — show scores
      let html = `<div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 12px;">Auto-Eval Scores</div>`

      const judges = ["pg_approval", "berkeley_reader"]
      judges.forEach(judge => {
        const result = autoEval[judge]
        if (!result) return
        if (result.error) {
          html += `<div style="margin-bottom: 8px; font-size: 12px; color: #C62828;">${this.escapeHtml(judge.replace(/_/g, " "))}: ${this.escapeHtml(result.error)}</div>`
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
            ${result.critique ? `<div style="font-size: 12px; color: var(--earth-dark); line-height: 1.5; padding-left: 128px; margin-top: 4px;">${this.escapeHtml(result.critique)}</div>` : ""}
          </div>`
      })
      container.innerHTML = html
    }

    // Insert after the output card
    this.outputCardTarget.parentElement?.insertBefore(container, this.outputCardTarget.nextSibling)
  }

  startAutoEvalPolling() {
    if (this.autoEvalPollInterval) return
    let attempts = 0
    this.autoEvalPollInterval = setInterval(async () => {
      attempts++
      if (attempts > 30) { // Give up after ~60s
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
          this.showAutoEval(data) // Show running state
        }
      } catch (e) { /* ignore */ }
    }, 2000)
  }

  // ── Modals ──

  openSampleModal() {
    if (this.hasSampleModalTarget) this.sampleModalTarget.showModal()
  }

  closeSampleModal() {
    if (this.hasSampleModalTarget) this.sampleModalTarget.close()
  }

  openEvalModal() {
    if (this.hasEvalModalTarget) this.evalModalTarget.showModal()
  }

  closeEvalModal() {
    if (this.hasEvalModalTarget) this.evalModalTarget.close()
  }

  // ── Clone & Tweak ──

  cloneRun(event) {
    event.preventDefault()
    event.stopPropagation()
    const item = event.currentTarget.closest("[data-run-type]")
    if (!item) return

    const runType = item.dataset.runType
    if (runType === "sample") {
      this.prefillSampleModal(item.dataset)
      this.openSampleModal()
    } else {
      this.prefillEvalModal(item.dataset)
      this.openEvalModal()
    }
  }

  prefillSampleModal(data) {
    if (!this.hasSampleModalTarget) return
    const modal = this.sampleModalTarget
    const setVal = (name, val) => {
      const el = modal.querySelector(`[name="${name}"]`)
      if (el && val) el.value = val
    }
    setVal("channel", data.channel)
    setVal("voice_id", data.voiceId)
    setVal("context_id", data.contextId)
    setVal("concept", data.concept)
    if (data.modelTier) {
      const radio = modal.querySelector(`input[name="model_tier"][value="${data.modelTier}"]`)
      if (radio) radio.checked = true
    }
    this.toggleTargetUser()
  }

  prefillEvalModal(data) {
    if (!this.hasEvalModalTarget) return
    const modal = this.evalModalTarget
    const setVal = (name, val) => {
      const el = modal.querySelector(`[name="${name}"]`)
      if (el && val) el.value = val
    }
    setVal("voice_id", data.voiceId)
    setVal("eval_suite", data.evalSuite)
    if (data.evalTier) {
      const radio = modal.querySelector(`input[name="eval_tier"][value="${data.evalTier}"]`)
      if (radio) radio.checked = true
    }
  }

  // ── Sidebar filter tabs ──

  filterRuns(event) {
    const filter = event.currentTarget.dataset.filter

    // Update tab styles
    this.filterTabTargets.forEach(tab => {
      const isActive = tab.dataset.filter === filter
      tab.style.borderBottom = isActive ? "2px solid var(--earth-dark)" : "none"
      tab.style.fontWeight = isActive ? "600" : "400"
      tab.style.color = isActive ? "var(--earth-dark)" : "#9ca3af"
    })

    // Filter sidebar items
    this.sidebarItemTargets.forEach(item => {
      if (filter === "all") {
        item.style.display = ""
      } else {
        item.style.display = item.dataset.runType === filter ? "" : "none"
      }
    })
    // Reset keyboard focus
    this.focusedSidebarIndex = -1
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

  // ── Keyboard navigation ──

  _handleKeydown(event) {
    // Don't intercept when typing in inputs/textareas or when a dialog is open
    const tag = event.target.tagName
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
    if (document.querySelector("dialog[open]")) return

    // Cmd+N: open sample modal
    if ((event.metaKey || event.ctrlKey) && event.key === "n") {
      event.preventDefault()
      this.openSampleModal()
      return
    }
    // Cmd+E: open eval modal
    if ((event.metaKey || event.ctrlKey) && event.key === "e") {
      event.preventDefault()
      this.openEvalModal()
      return
    }
    // Escape: exit compare mode
    if (event.key === "Escape" && this.compareMode) {
      this.exitCompareMode()
      return
    }
    // Arrow keys for sidebar navigation
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault()
      this._navigateSidebar(event.key === "ArrowDown" ? 1 : -1)
      return
    }
    // Enter: navigate to focused sidebar item
    if (event.key === "Enter" && this.focusedSidebarIndex >= 0) {
      const items = this._visibleSidebarItems()
      if (items[this.focusedSidebarIndex]) {
        const link = items[this.focusedSidebarIndex].querySelector("a")
        if (link) link.click()
      }
      return
    }
  }

  _navigateSidebar(direction) {
    const items = this._visibleSidebarItems()
    if (items.length === 0) return

    if (this.focusedSidebarIndex === undefined || this.focusedSidebarIndex < 0) {
      this.focusedSidebarIndex = direction > 0 ? 0 : items.length - 1
    } else {
      this.focusedSidebarIndex += direction
      if (this.focusedSidebarIndex < 0) this.focusedSidebarIndex = 0
      if (this.focusedSidebarIndex >= items.length) this.focusedSidebarIndex = items.length - 1
    }

    // Highlight focused item
    items.forEach((item, i) => {
      const link = item.querySelector("a")
      if (!link) return
      if (i === this.focusedSidebarIndex) {
        link.style.outline = "2px solid var(--bridge)"
        link.style.outlineOffset = "-2px"
        link.scrollIntoView({ block: "nearest" })
      } else {
        link.style.outline = ""
        link.style.outlineOffset = ""
      }
    })
  }

  _visibleSidebarItems() {
    return this.sidebarItemTargets.filter(item => item.style.display !== "none")
  }

  // ── A/B Compare Mode ──

  handleSidebarClick(event) {
    if (!event.shiftKey) return // Let normal clicks navigate
    const item = event.target.closest("[data-run-id]")
    if (!item) return
    event.preventDefault()
    const runId = parseInt(item.dataset.runId)
    this.enterCompareMode(runId)
  }

  async enterCompareMode(secondRunId) {
    // The first run is the currently selected one (from URL) or the previously compared run A
    const firstRunId = this.compareRunA || this.runIdValue
    if (!firstRunId || firstRunId === secondRunId) return

    this.compareMode = true
    this.compareRunA = firstRunId
    this.compareRunB = secondRunId

    // Highlight both items in sidebar
    this.sidebarItemTargets.forEach(item => {
      const link = item.querySelector("a")
      if (!link) return
      const rid = parseInt(item.dataset.runId)
      if (rid === firstRunId || rid === secondRunId) {
        link.style.background = "#1565C0"
        link.style.color = "white"
      } else {
        link.style.background = ""
        link.style.color = ""
      }
    })

    // Show compare panel, hide single run view
    if (this.hasSingleRunViewTarget) this.singleRunViewTarget.style.display = "none"
    if (this.hasComparePanelTarget) {
      this.comparePanelTarget.style.display = ""
      this.comparePanelTarget.innerHTML = `<div style="text-align: center; padding: 40px; color: var(--hills);">Loading comparison...</div>`
    }

    // Fetch both runs
    try {
      const baseUrl = this.statusUrlValue
      const [respA, respB] = await Promise.all([
        fetch(`${baseUrl}?run_id=${firstRunId}`, { headers: { "Accept": "application/json" } }),
        fetch(`${baseUrl}?run_id=${secondRunId}`, { headers: { "Accept": "application/json" } })
      ])
      if (!respA.ok || !respB.ok) throw new Error("Failed to load run data")
      const dataA = await respA.json()
      const dataB = await respB.json()
      this.renderCompareView(dataA, dataB)
    } catch (e) {
      if (this.hasComparePanelTarget) {
        this.comparePanelTarget.innerHTML = `<div style="text-align: center; padding: 40px; color: #C62828;">Failed to load comparison data.</div>`
      }
    }
  }

  exitCompareMode() {
    this.compareMode = false
    this.compareRunA = null
    this.compareRunB = null

    // Restore sidebar highlights
    this.sidebarItemTargets.forEach(item => {
      const link = item.querySelector("a")
      if (!link) return
      link.style.background = ""
      link.style.color = ""
    })

    // Show single run view, hide compare panel
    if (this.hasSingleRunViewTarget) this.singleRunViewTarget.style.display = ""
    if (this.hasComparePanelTarget) {
      this.comparePanelTarget.style.display = "none"
      this.comparePanelTarget.innerHTML = ""
    }
  }

  renderCompareView(dataA, dataB) {
    if (!this.hasComparePanelTarget) return

    const renderRunColumn = (data) => {
      const isSample = data.run_type === "sample"
      const statusColor = { completed: "#2E7D32", failed: "#C62828", running: "#1565C0", pending: "#F57F17", generating: "#1565C0" }[data.status] || "var(--hills)"
      let html = `
        <div style="margin-bottom: 12px;">
          <div style="font-size: 13px; font-weight: 700; color: var(--earth-dark); margin-bottom: 4px;">
            #${data.id} · ${this.escapeHtml(data.voice_name || "—")}
          </div>
          <div style="font-size: 11px; color: var(--hills);">
            <span style="color: ${statusColor}; font-weight: 600;">${this.escapeHtml(data.status)}</span>
            · ${isSample ? "Sample" : "Eval"}
            ${isSample ? ` · ${this.escapeHtml(data.channel || "")}` : ` · ${this.escapeHtml(data.eval_suite || "")} ${this.escapeHtml(data.eval_tier || "")}`}
          </div>
        </div>`

      if (isSample && data.status === "completed") {
        html += `<div style="border-left: 3px solid var(--bridge); padding: 12px 16px; background: white; border-radius: 0 6px 6px 0; margin-bottom: 12px;">`
        if (data.output_title) html += `<div style="font-size: 16px; font-weight: 700; color: var(--earth-dark); margin-bottom: 6px;">${this.escapeHtml(data.output_title)}</div>`
        html += `<div style="white-space: pre-wrap; color: var(--earth-dark); line-height: 1.6; font-size: 13px; max-height: 400px; overflow-y: auto;">${this.escapeHtml(data.output_body || "")}</div>
        </div>`
        const meta = [
          data.generation_time_ms ? `${(data.generation_time_ms / 1000).toFixed(1)}s` : null,
          data.model_id ? this.shortModelName(data.model_id) : null,
          data.estimated_cost ? `$${data.estimated_cost}` : null
        ].filter(Boolean).join(" · ")
        html += `<div style="font-size: 11px; color: var(--hills); font-family: monospace;">${meta}</div>`
      }

      if (!isSample && data.scores) {
        const scores = data.scores
        const averages = scores.averages || {}
        if (Object.keys(averages).length > 0) {
          html += `<div style="margin-top: 8px;">${this.renderScoreBars(averages)}</div>`
        }
        if (scores.summary) {
          const s = scores.summary
          const color = s.passed === s.total ? "#2E7D32" : "#C62828"
          html += `<div style="font-size: 16px; font-weight: 700; color: ${color}; margin-top: 8px;">${s.passed}/${s.total} passed</div>`
        }
      }

      if (data.status === "failed" && data.error_message) {
        html += `<div style="margin-top: 8px; padding: 8px 12px; background: #FFF5F5; border: 1px solid #FED7D7; border-radius: 6px; font-size: 12px; color: #C62828;">${this.escapeHtml(data.error_message)}</div>`
      }

      return html
    }

    // Build delta bar
    const renderDeltaBar = (dataA, dataB) => {
      const scoresA = dataA.run_type === "eval" ? (dataA.scores?.averages || {}) : (dataA.scores?.auto_eval || {})
      const scoresB = dataB.run_type === "eval" ? (dataB.scores?.averages || {}) : (dataB.scores?.auto_eval || {})

      const allKeys = [...new Set([...Object.keys(scoresA), ...Object.keys(scoresB)])]
        .filter(k => typeof scoresA[k] === "number" || typeof scoresB[k] === "number")
        .filter(k => k !== "status")

      if (allKeys.length === 0) {
        return `<div style="font-size: 12px; color: var(--hills); text-align: center; padding: 20px 0;">No comparable scores</div>`
      }

      return allKeys.map(key => {
        const a = scoresA[key]
        const b = scoresB[key]
        if (typeof a !== "number" || typeof b !== "number") return ""
        const delta = Math.round((a - b) * 100)
        const color = delta > 0 ? "#2E7D32" : (delta < 0 ? "#C62828" : "var(--hills)")
        const arrow = delta > 0 ? "&#9650;" : (delta < 0 ? "&#9660;" : "")
        const label = key.replace(/_/g, " ")
        return `<div style="margin-bottom: 8px; text-align: center;">
          <div style="font-size: 10px; color: var(--hills); text-transform: uppercase;">${this.escapeHtml(label)}</div>
          <div style="font-size: 14px; font-weight: 700; color: ${color}; font-family: monospace;">${arrow} ${delta > 0 ? "+" : ""}${delta}%</div>
        </div>`
      }).join("")
    }

    this.comparePanelTarget.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px;">
        <div style="font-size: 14px; font-weight: 700; color: var(--earth-dark);">A/B Comparison</div>
        <button onclick="this.closest('[data-controller]').__controller?.exitCompareMode()" style="font-size: 12px; padding: 4px 12px; border: 1px solid var(--fog-dark); border-radius: 4px; background: white; cursor: pointer; color: var(--hills);">
          Exit Compare <span style="font-size: 10px; color: #9ca3af; margin-left: 4px;">(Esc)</span>
        </button>
      </div>
      <div style="display: flex; gap: 0;">
        <div style="flex: 1; padding: 16px; min-width: 0;">
          ${renderRunColumn(dataA)}
        </div>
        <div style="width: 120px; padding: 16px 8px; border-left: 1px solid var(--fog-dark); border-right: 1px solid var(--fog-dark); background: var(--snow); flex-shrink: 0;">
          <div style="font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 12px; text-align: center;">Delta (A-B)</div>
          ${renderDeltaBar(dataA, dataB)}
        </div>
        <div style="flex: 1; padding: 16px; min-width: 0;">
          ${renderRunColumn(dataB)}
        </div>
      </div>`

    // Store reference for exit button (Stimulus can't easily bind onclick in innerHTML)
    this.comparePanelTarget.querySelector("button")?.addEventListener("click", () => this.exitCompareMode())
  }
}
