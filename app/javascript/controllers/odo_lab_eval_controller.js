import { Controller } from "@hotwired/stimulus"
import { escapeHtml } from "utils/escape_html"

// Eval results rendering controller for Voice Lab.
// Handles rich eval result display, score bars, baseline comparison,
// critique summaries, and per-test-case cards.
export default class extends Controller {
  static targets = ["evalResults"]

  connect() {
    if (this.hasEvalResultsTarget) {
      const evalData = this.evalResultsTarget.dataset.evalData
      if (evalData) {
        try {
          this.showEvalResults(JSON.parse(evalData))
        } catch (e) { /* ignore parse errors */ }
      }
    }
  }

  // Called by parent controller via outlet, or on connect for stored results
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
          ${scores.git_sha ? `<span style="font-size: 11px; font-family: monospace; color: var(--hills);">${escapeHtml(scores.git_sha)}</span>` : ""}
        </div>
      </div>`

    // Aggregate score bars with baseline comparison
    html += `<div style="margin-bottom: 20px; padding: 12px 16px; background: var(--snow); border-radius: 6px; border: 1px solid var(--fog);">
      <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: var(--hills); margin-bottom: 8px;">
        Average Scores${hasBaseline ? " (vs. baseline)" : ""}
      </div>
      ${this.renderScoreBars(averages, baseline)}
    </div>`

    // Critique summary (AI-generated recommendations)
    const cs = scores.critique_summary
    if (cs) {
      if (cs.failure_analysis?.length) {
        html += `<div style="margin-bottom: 20px; padding: 16px; background: #FFF5F5; border: 1px solid #FED7D7; border-radius: 6px;">
          <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #C62828; margin-bottom: 12px;">
            &#10007; Failure Analysis
          </div>
          ${cs.failure_analysis.map(f => {
            if (typeof f === "object" && f.test) {
              let block = `<div style="margin-bottom: 16px; padding: 12px; background: white; border-radius: 4px; border: 1px solid #FECACA;">
                <div style="font-size: 13px; font-weight: 700; color: #991B1B; margin-bottom: 6px;">${escapeHtml(f.test)}</div>`
              if (f.why) {
                block += `<div style="font-size: 13px; color: #7F1D1D; margin-bottom: 10px; padding-left: 12px; border-left: 3px solid #EF4444;">
                  <span style="font-weight: 600;">Why:</span> ${escapeHtml(f.why)}
                </div>`
              }
              if (f.fixes?.length) {
                block += `<div style="margin-top: 8px;">
                  <div style="font-size: 11px; font-weight: 600; color: #92400E; margin-bottom: 6px;">Suggested Fixes</div>
                  ${f.fixes.map((fix, i) => `<div style="font-size: 12px; color: #78350F; margin-bottom: 4px; padding-left: 12px; display: flex; gap: 6px;">
                    <span style="font-weight: 600; color: #B45309; min-width: 14px;">${i + 1}.</span>
                    <span>${escapeHtml(fix)}</span>
                  </div>`).join("")}
                </div>`
              }
              block += `</div>`
              return block
            }
            return `<div style="font-size: 13px; color: #7F1D1D; margin-bottom: 6px; padding-left: 12px; border-left: 2px solid #EF4444;">
              ${escapeHtml(f)}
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
                ${escapeHtml(r)}
              </div>`).join("")}
            </div>` : ""}
          ${cs.patterns?.length ? `
            <div style="margin-bottom: 12px;">
              <div style="font-size: 11px; font-weight: 600; color: #92400E; margin-bottom: 4px;">Recurring Patterns</div>
              ${cs.patterns.map(p => `<div style="font-size: 12px; color: #92400E; margin-bottom: 3px; padding-left: 8px;">&bull; ${escapeHtml(p)}</div>`).join("")}
            </div>` : ""}
          ${cs.strengths?.length ? `
            <div>
              <div style="font-size: 11px; font-weight: 600; color: #065F46; margin-bottom: 4px;">Strengths (keep doing)</div>
              ${cs.strengths.map(s => `<div style="font-size: 12px; color: #065F46; margin-bottom: 3px; padding-left: 8px;">&#10003; ${escapeHtml(s)}</div>`).join("")}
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
      const detailDisplay = passed ? "none" : "block"

      html += `
        <div style="border: 1px solid ${passed ? "var(--fog-dark)" : "#FED7D7"}; border-radius: 6px; margin-bottom: 8px; overflow: hidden; background: ${passed ? "white" : "#FFFAFA"};">
          <div style="display: flex; align-items: center; gap: 8px; padding: 10px 14px; cursor: pointer; user-select: none;"
               onclick="this.parentElement.querySelector('.lab-tc-detail').style.display = this.parentElement.querySelector('.lab-tc-detail').style.display === 'none' ? 'block' : 'none'">
            <span style="font-size: 14px; color: ${statusColor}; font-weight: 700;">${statusIcon}</span>
            <span style="font-size: 13px; font-weight: 600; color: var(--earth-dark); flex: 1;">${escapeHtml(titleText)}</span>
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
            <div style="font-size: 11px; color: var(--hills); margin: 8px 0 4px;">${escapeHtml(nameText)}</div>
            ${failures.length > 0 ? `<div style="background: #FFEBEE; padding: 8px 10px; border-radius: 4px; margin-bottom: 8px;">
              ${failures.map(f => `<div style="font-size: 12px; color: #C62828;">${escapeHtml(f)}</div>`).join("")}
            </div>` : ""}
            ${Object.keys(tcScores).length > 0 ? `<div style="margin: 8px 0;">${this.renderScoreBars(tcScores)}</div>` : ""}
            ${hasCritiques ? Object.entries(critiques).map(([judge, text]) => `
              <div style="margin-top: 10px;">
                <div style="font-size: 11px; font-weight: 600; color: var(--hills); text-transform: uppercase; margin-bottom: 4px;">${escapeHtml(judge.replace(/_/g, " "))}</div>
                <div style="font-size: 13px; color: var(--earth-dark); line-height: 1.6; white-space: pre-wrap;">${escapeHtml(text)}</div>
              </div>
            `).join("") : ""}
          </div>
        </div>`
    })

    this.evalResultsTarget.innerHTML = html
  }

  // Unified score bar renderer with optional baseline comparison.
  renderScoreBars(scores, baseline) {
    const entries = Object.entries(scores).filter(([, v]) => typeof v === "number")
    return entries.map(([key, val]) => {
      const pct = Math.round(val * 100)
      const color = pct >= 70 ? "#2E7D32" : (pct >= 50 ? "#F57F17" : "#C62828")

      let deltaHtml = ""
      if (baseline) {
        const bl = baseline[key]
        if (bl && bl.delta != null) {
          const dp = Math.round(bl.delta * 100)
          const dc = dp > 0 ? "#2E7D32" : (dp < 0 ? "#C62828" : "var(--hills)")
          const arrow = dp > 0 ? "&#9650;" : (dp < 0 ? "&#9660;" : "")
          deltaHtml = `<span style="font-size: 11px; font-family: monospace; color: ${dc}; min-width: 60px; text-align: right;">${arrow} ${dp > 0 ? "+" : ""}${dp}%</span>`
        }
      }

      return `<div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px;">
        <span style="width: 180px; font-size: 12px; color: var(--earth-dark);">${escapeHtml(key.replace(/_/g, " "))}</span>
        <div style="flex: 1; height: 6px; background: var(--fog); border-radius: 3px; overflow: hidden;">
          <div style="width: ${pct}%; height: 100%; background: ${color}; border-radius: 3px; transition: width 0.5s;"></div>
        </div>
        <span style="font-size: 12px; font-family: monospace; color: ${color}; min-width: 40px; text-align: right;">${pct}%</span>
        ${deltaHtml}
      </div>`
    }).join("")
  }
}
