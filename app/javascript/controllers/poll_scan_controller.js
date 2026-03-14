import { Controller } from "@hotwired/stimulus"

// Polls import status endpoint while a ballotpedia import is in progress.
// Incrementally renders result cards as each URL completes.
//
// Usage:
//   <div data-controller="poll-scan"
//        data-poll-scan-url-value="/admin/ballotpedia_imports/1/import_status"
//        data-poll-scan-active-value="true"
//        data-poll-scan-total-value="68"
//        data-poll-scan-rendered-value="0">
//     <span data-poll-scan-target="statusBadge">...</span>
//     <span data-poll-scan-target="progress">...</span>
//     <div data-poll-scan-target="failedSection">...</div>
//     <div data-poll-scan-target="failedContainer">...</div>
//     <div data-poll-scan-target="passedSection">...</div>
//     <div data-poll-scan-target="passedContainer">...</div>
//   </div>
//
export default class extends Controller {
  static values = {
    url: String,
    active: { type: Boolean, default: false },
    total: { type: Number, default: 0 },
    rendered: { type: Number, default: 0 }
  }

  static targets = [
    "button", "spinner", "progress",
    "statusBadge", "summaryStats", "errorMessage",
    "failedSection", "failedContainer", "failedCount",
    "passedSection", "passedContainer", "passedCount"
  ]

  connect() {
    this.failedTotal = this.hasFailedCountTarget ? parseInt(this.failedCountTarget.textContent || "0") : 0
    this.passedTotal = this.hasPassedCountTarget ? parseInt(this.passedCountTarget.textContent || "0") : 0
    if (this.activeValue) {
      this.startPolling()
    }
  }

  disconnect() {
    this.stopPolling()
  }

  startPolling() {
    this.poll()
    this.interval = setInterval(() => this.poll(), 2000)
  }

  stopPolling() {
    if (this.interval) {
      clearInterval(this.interval)
      this.interval = null
    }
  }

  async poll() {
    try {
      const response = await fetch(this.urlValue, {
        headers: { "Accept": "application/json" }
      })
      if (!response.ok) return

      const data = await response.json()
      const results = data.results || []
      const completed = results.length

      // Update progress counter
      if (this.hasProgressTarget && this.totalValue > 0) {
        this.progressTarget.textContent = `${completed} of ${this.totalValue} URLs`
      }

      // Render any new results
      if (completed > this.renderedValue) {
        const newResults = results.slice(this.renderedValue)
        newResults.forEach(r => this.renderResult(r))
        this.renderedValue = completed
      }

      // Update summary stats
      if (this.hasSummaryStatsTarget) {
        this.summaryStatsTarget.innerHTML =
          `<strong>${data.races_created || 0}</strong> races · ` +
          `<strong>${data.candidates_created || 0}</strong> candidates · ` +
          `<strong>${data.measures_created || 0}</strong> measures · ` +
          `<strong>${this.totalValue}</strong> URL(s)`
      }

      // Handle completion
      if (data.status === "complete" || data.status === "failed") {
        this.stopPolling()
        this.renderFinalStatus(data)
      }
    } catch (e) {
      // Network error — keep polling
    }
  }

  renderResult(result) {
    if (result.status === "failed") {
      this.renderFailedResult(result)
    } else {
      this.renderPassedResult(result)
    }
  }

  renderFailedResult(result) {
    // Show the section
    if (this.hasFailedSectionTarget) this.failedSectionTarget.style.display = ""

    // Update count
    this.failedTotal++
    if (this.hasFailedCountTarget) this.failedCountTarget.textContent = this.failedTotal

    const title = this.esc(result.page_title || result.url)
    const error = this.esc(result.error || "Unknown error")
    const html = `<div class="card mb-2" style="border-color: #fecaca; background: #fef2f2;">
      <div style="padding: 8px 12px; display: flex; align-items: center; gap: 8px;">
        <span class="badge badge-danger" style="flex-shrink: 0;">Failed</span>
        <span class="text-sm" style="word-break: break-all; color: #991b1b;">${title}</span>
      </div>
      <div style="padding: 4px 12px 8px; font-size: 12px; color: #991b1b;">${error}</div>
    </div>`

    if (this.hasFailedContainerTarget) this.failedContainerTarget.insertAdjacentHTML("beforeend", html)
  }

  renderPassedResult(result) {
    // Show the section
    if (this.hasPassedSectionTarget) this.passedSectionTarget.style.display = ""

    // Update count
    this.passedTotal++
    if (this.hasPassedCountTarget) this.passedCountTarget.textContent = this.passedTotal

    const allItems = [...(result.races || []), ...(result.ballot_measures || [])]
    const newCount = allItems.filter(i => i.import_status === "created").length
    const updatedCount = allItems.filter(i => i.import_status === "updated").length
    const existingCount = allItems.filter(i => i.import_status === "unchanged").length

    const parts = []
    if (newCount > 0) parts.push(`${newCount} new`)
    if (updatedCount > 0) parts.push(`${updatedCount} updated`)
    if (existingCount > 0) parts.push(`${existingCount} existing`)

    const isOpen = newCount > 0 || updatedCount > 0
    const title = this.esc(result.page_title || result.url)
    const url = this.esc(result.url)

    let bodyHtml = `<p class="text-sm text-light mb-2" style="word-break: break-all;">${url}</p>`

    // Elections
    if (result.elections?.length) {
      bodyHtml += `<div class="mb-2"><span class="text-sm font-medium">Elections:</span>`
      for (const el of result.elections) {
        bodyHtml += ` <span class="badge badge-neutral ml-1">${this.esc(el.election_name)}</span>`
      }
      bodyHtml += `</div>`
    }

    // Races
    for (const race of (result.races || [])) {
      bodyHtml += this.renderRaceHtml(race)
    }

    // Ballot measures
    for (const measure of (result.ballot_measures || [])) {
      bodyHtml += this.renderMeasureHtml(measure)
    }

    // Warnings
    if (result.errors?.length) {
      bodyHtml += `<div class="mt-2"><span class="text-sm font-medium" style="color: #b45309;">Warnings:</span>`
      bodyHtml += `<ul style="font-size: 12px; color: #92400e; margin: 4px 0 0 16px;">`
      for (const err of result.errors) {
        bodyHtml += `<li>${this.esc(err)}</li>`
      }
      bodyHtml += `</ul></div>`
    }

    const html = `<details class="card mb-2" ${isOpen ? "open" : ""}>
      <summary style="padding: 8px 12px; cursor: pointer; display: flex; align-items: center; gap: 8px; list-style: none;">
        <span class="disclosure-arrow" style="flex-shrink: 0; color: var(--earth-mid); font-size: 10px;">&#9654;</span>
        <span class="font-medium" style="font-size: 13px;">${title}</span>
        <span class="badge badge-success" style="flex-shrink: 0;">OK</span>
        <span class="text-light" style="font-size: 12px; flex-shrink: 0;">${parts.join(", ")}</span>
      </summary>
      <div style="padding: 8px 12px 12px; border-top: 1px solid var(--fog-dark);">
        ${bodyHtml}
      </div>
    </details>`

    if (this.hasPassedContainerTarget) this.passedContainerTarget.insertAdjacentHTML("beforeend", html)
  }

  renderRaceHtml(race) {
    const badge = this.statusBadge(race.import_status)
    let html = `<div style="margin-bottom: 12px;">
      <div style="font-size: 13px; font-weight: 600; margin-bottom: 4px;">
        ${this.esc(race.name)}
        <span class="text-light" style="font-weight: 400;">(${race.candidates_imported || 0} candidates)</span>
        ${badge}
      </div>`

    if (race.extracted) {
      const ext = race.extracted
      const districtVal = ext.district_number == null
        ? `<span style="color: #b45309; font-weight: 600;">null</span>`
        : ext.district_number
      html += `<div style="font-size: 12px; color: var(--earth-mid); margin-bottom: 4px;">
        <span>${this.esc(ext.jurisdiction_code || "")}</span>
        · district: ${districtVal}
        · ${this.esc(ext.election_type || "")}
      </div>`
    }

    if (race.candidates?.length) {
      html += `<div style="margin-left: 12px; font-size: 13px;">`
      for (const c of race.candidates) {
        const incumbentBadge = c.is_incumbent
          ? ` <span class="badge badge-neutral" style="font-size: 10px;">incumbent</span>` : ""
        const party = (c.party && c.party !== "Nonpartisan")
          ? ` <span class="text-light">· ${this.esc(c.party)}</span>` : ""
        const candBadge = this.statusBadge(c.import_status, true)
        html += `<div style="margin-bottom: 2px;">${this.esc(c.name)}${incumbentBadge}${party}${candBadge}</div>`
      }
      html += `</div>`
    }

    html += `</div>`
    return html
  }

  renderMeasureHtml(measure) {
    const statusBadge = measure.status
      ? ` <span class="badge badge-neutral" style="font-size: 10px;">${this.esc(this.humanize(measure.status))}</span>` : ""
    const importBadge = this.statusBadge(measure.import_status)

    let html = `<div style="margin-bottom: 12px;">
      <div style="font-size: 13px; font-weight: 600; margin-bottom: 4px;">
        ${this.esc(measure.identifier || "")}: ${this.esc(measure.title || "")}${statusBadge}${importBadge}
      </div>`

    if (measure.extracted) {
      const ext = measure.extracted
      let extHtml = `<span>${this.esc(ext.jurisdiction_code || "")}</span>`
      if (ext.scope_key) {
        extHtml += ` · ${this.esc(ext.scope_key)} → ${this.esc(ext.scope_value || "")}`
      }
      html += `<div style="font-size: 12px; color: var(--earth-mid); margin-bottom: 4px;">${extHtml}</div>`
    }

    html += `</div>`
    return html
  }

  statusBadge(status, candidateOnly = false) {
    if (status === "created") {
      return ` <span class="badge badge-success" style="font-size: 10px;">New</span>`
    } else if (status === "updated" && !candidateOnly) {
      return ` <span class="badge badge-warning" style="font-size: 10px;">Updated</span>`
    } else if (status === "unchanged") {
      return ` <span class="badge badge-neutral" style="font-size: 10px;">Existing</span>`
    }
    return ""
  }

  renderFinalStatus(data) {
    if (!this.hasStatusBadgeTarget) {
      // Story Finder only has button/spinner targets — reload to show new clusters
      if (data.status === "complete" || data.status === "failed") {
        window.location.reload()
      }
      return
    }

    if (data.status === "complete") {
      this.statusBadgeTarget.innerHTML = `<span class="badge badge-success">Complete</span>`
    } else if (data.status === "failed") {
      this.statusBadgeTarget.innerHTML = `<span class="badge badge-danger">Failed</span>`
      if (data.error_message && this.hasErrorMessageTarget) {
        this.errorMessageTarget.innerHTML = `<div class="card mb-4" style="padding: 12px; background: #fef2f2; border-color: #fecaca;">
          <p class="text-sm" style="color: #991b1b;"><strong>Error:</strong> ${this.esc(data.error_message)}</p>
        </div>`
      }
    }
  }

  // Escape HTML to prevent XSS
  esc(str) {
    if (!str) return ""
    const div = document.createElement("div")
    div.textContent = String(str)
    return div.innerHTML
  }

  // "on_ballot" → "On ballot"
  humanize(str) {
    if (!str) return ""
    return str.replace(/_/g, " ").replace(/^\w/, c => c.toUpperCase())
  }
}
