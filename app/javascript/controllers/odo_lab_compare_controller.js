import { Controller } from "@hotwired/stimulus"
import { escapeHtml } from "utils/escape_html"

// A/B comparison and keyboard navigation controller for Voice Lab.
// Handles shift+click compare mode, side-by-side rendering,
// arrow key sidebar navigation, and keyboard shortcuts.
export default class extends Controller {
  static values = {
    statusUrl: String,
    runId: Number
  }
  static targets = ["singleRunView", "comparePanel", "sidebarItem"]
  static outlets = ["odo-lab-modal"]

  connect() {
    this._handleKeydown = this._handleKeydown.bind(this)
    document.addEventListener("keydown", this._handleKeydown)
  }

  disconnect() {
    if (this._handleKeydown) document.removeEventListener("keydown", this._handleKeydown)
  }

  // ── Keyboard navigation ──

  _handleKeydown(event) {
    const tag = event.target.tagName
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
    if (document.querySelector("dialog[open]")) return

    // Cmd+N: open sample modal
    if ((event.metaKey || event.ctrlKey) && event.key === "n") {
      event.preventDefault()
      if (this.hasOdoLabModalOutlet) this.odoLabModalOutlet.openSampleModal()
      return
    }
    // Cmd+E: open eval modal
    if ((event.metaKey || event.ctrlKey) && event.key === "e") {
      event.preventDefault()
      if (this.hasOdoLabModalOutlet) this.odoLabModalOutlet.openEvalModal()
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

  resetFocus() {
    this._visibleSidebarItems().forEach(item => {
      const link = item.querySelector("a")
      if (link) { link.style.outline = ""; link.style.outlineOffset = "" }
    })
    this.focusedSidebarIndex = -1
  }

  // ── A/B Compare Mode ──

  handleSidebarClick(event) {
    if (!event.shiftKey) return
    const item = event.target.closest("[data-run-id]")
    if (!item) return
    event.preventDefault()
    const runId = parseInt(item.dataset.runId)
    this.enterCompareMode(runId)
  }

  async enterCompareMode(secondRunId) {
    const firstRunId = this.compareRunA || this.runIdValue
    if (!firstRunId || firstRunId === secondRunId) return

    this.compareMode = true
    this.compareRunA = firstRunId
    this.compareRunB = secondRunId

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

    if (this.hasSingleRunViewTarget) this.singleRunViewTarget.style.display = "none"
    if (this.hasComparePanelTarget) {
      this.comparePanelTarget.style.display = ""
      this.comparePanelTarget.innerHTML = `<div style="text-align: center; padding: 40px; color: var(--hills);">Loading comparison...</div>`
    }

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

    this.sidebarItemTargets.forEach(item => {
      const link = item.querySelector("a")
      if (!link) return
      link.style.background = ""
      link.style.color = ""
    })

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
            #${data.id} · ${escapeHtml(data.voice_name || "—")}
          </div>
          <div style="font-size: 11px; color: var(--hills);">
            <span style="color: ${statusColor}; font-weight: 600;">${escapeHtml(data.status)}</span>
            · ${isSample ? "Sample" : "Eval"}
            ${isSample ? ` · ${escapeHtml(data.channel || "")}` : ` · ${escapeHtml(data.eval_suite || "")} ${escapeHtml(data.eval_tier || "")}`}
          </div>
        </div>`

      if (isSample && data.status === "completed") {
        html += `<div style="border-left: 3px solid var(--bridge); padding: 12px 16px; background: white; border-radius: 0 6px 6px 0; margin-bottom: 12px;">`
        if (data.output_title) html += `<div style="font-size: 16px; font-weight: 700; color: var(--earth-dark); margin-bottom: 6px;">${escapeHtml(data.output_title)}</div>`
        html += `<div style="white-space: pre-wrap; color: var(--earth-dark); line-height: 1.6; font-size: 13px; max-height: 400px; overflow-y: auto;">${escapeHtml(data.output_body || "")}</div>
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
        html += `<div style="margin-top: 8px; padding: 8px 12px; background: #FFF5F5; border: 1px solid #FED7D7; border-radius: 6px; font-size: 12px; color: #C62828;">${escapeHtml(data.error_message)}</div>`
      }

      return html
    }

    const renderDeltaBar = (dA, dB) => {
      const scoresA = dA.run_type === "eval" ? (dA.scores?.averages || {}) : (dA.scores?.auto_eval || {})
      const scoresB = dB.run_type === "eval" ? (dB.scores?.averages || {}) : (dB.scores?.auto_eval || {})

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
          <div style="font-size: 10px; color: var(--hills); text-transform: uppercase;">${escapeHtml(label)}</div>
          <div style="font-size: 14px; font-weight: 700; color: ${color}; font-family: monospace;">${arrow} ${delta > 0 ? "+" : ""}${delta}%</div>
        </div>`
      }).join("")
    }

    this.comparePanelTarget.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px;">
        <div style="font-size: 14px; font-weight: 700; color: var(--earth-dark);">A/B Comparison</div>
        <button class="lab-exit-compare-btn" style="font-size: 12px; padding: 4px 12px; border: 1px solid var(--fog-dark); border-radius: 4px; background: white; cursor: pointer; color: var(--hills);">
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

    this.comparePanelTarget.querySelector(".lab-exit-compare-btn")?.addEventListener("click", () => this.exitCompareMode())
  }

  // Simple score bars for compare view (no baseline needed)
  renderScoreBars(scores) {
    const entries = Object.entries(scores).filter(([, v]) => typeof v === "number")
    return entries.map(([key, val]) => {
      const pct = Math.round(val * 100)
      const color = pct >= 70 ? "#2E7D32" : (pct >= 50 ? "#F57F17" : "#C62828")
      return `<div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px;">
        <span style="width: 180px; font-size: 12px; color: var(--earth-dark);">${escapeHtml(key.replace(/_/g, " "))}</span>
        <div style="flex: 1; height: 6px; background: var(--fog); border-radius: 3px; overflow: hidden;">
          <div style="width: ${pct}%; height: 100%; background: ${color}; border-radius: 3px; transition: width 0.5s;"></div>
        </div>
        <span style="font-size: 12px; font-family: monospace; color: ${color}; min-width: 40px; text-align: right;">${pct}%</span>
      </div>`
    }).join("")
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
}
