import { Controller } from "@hotwired/stimulus"

// Source Manager controller — handles source checkboxes, article discovery, and polling.
// Follows voice_extraction_controller.js polling pattern + story_composer_controller.js [+] buttons.
//
// Discovery pipeline (adapts PostSourceFinderService pattern):
//   User clicks "Search for Articles"
//   → POST /discover_articles (search_source: "all")
//   → DiscoverArticlesJob: parallel Exa + Perplexity → enrich Perplexity URLs
//   → Stimulus polls extraction_status every 2s → renders rich discovery cards
//
export default class extends Controller {
  static values = {
    statusUrl: String,
    toggleUrl: String,
    discoverUrl: String,
    addDiscoveredUrl: String,
    saveIdentityUrl: String,
    hasPending: { type: Boolean, default: false },
    synthesizing: { type: Boolean, default: false }
  }
  static targets = [
    "sourceList", "progress", "discoveryResults", "resynthesizeBtn",
    "searchAllBtn", "identityStatus", "headerStatus", "synthesizeHint"
  ]

  connect() {
    // Poll when analysis or synthesis is in progress
    if (this.hasPendingValue || this.synthesizingValue) {
      this.poll()
      this.pollInterval = setInterval(() => this.poll(), 5000)
    } else if (this.element.dataset.hasDiscoveryResults === "true") {
      // One-time fetch to render existing discovery results via JS
      this.poll()
    }
  }

  disconnect() {
    if (this.pollInterval) clearInterval(this.pollInterval)
  }

  async poll() {
    try {
      const response = await fetch(this.statusUrlValue, { headers: { "Accept": "application/json" } })
      if (!response.ok) return
      const data = await response.json()

      // Reload if synthesis just completed (voice goes back to draft)
      if (this.synthesizingValue && data.voice_status === "draft") {
        window.location.reload()
        return
      }

      // Update source rows
      this.updateSources(data)

      // Update header status (Analyzing... / Synthesizing... / clear)
      this.updateHeaderStatus(data)

      // Update synthesize button enabled state + hint
      this.updateSynthesizeButton(data)

      // Update discovery results + search button status
      const activeStatuses = ["searching", "enriching", "classifying", "crawling_venues"]
      if (activeStatuses.includes(data.discovery_status)) {
        this._discoveryRendered = false // Reset so we render when complete
        const resultCount = Array.isArray(data.discovery_results) ? data.discovery_results.length : 0
        this.updateSearchButton(data.discovery_status, resultCount)
        if (resultCount > 0) {
          this.renderDiscoveryResults(data.discovery_results)
        }
      } else if (data.discovery_status === "complete" && data.discovery_results) {
        // Only render once when discovery completes — avoid DOM thrashing
        if (!this._discoveryRendered) {
          this.renderDiscoveryResults(data.discovery_results)
          this._discoveryRendered = true
        }
        this.enableSearchButton()
      } else if (data.discovery_status === "failed") {
        if (!this._discoveryRendered) {
          const error = data.discovery_results?.error || "Search failed"
          if (this.hasDiscoveryResultsTarget) {
            this.discoveryResultsTarget.innerHTML = `<div style="font-size: 12px; color: #C62828; padding: 8px;">${this.escapeHtml(error)}</div>`
            this.discoveryResultsTarget.style.display = "block"
          }
          this._discoveryRendered = true
        }
        this.enableSearchButton()
      }

      // Clear awaiting flag once the server has a terminal discovery status
      if (data.discovery_status === "complete" || data.discovery_status === "failed") {
        this._awaitingDiscovery = false
      }

      // Stop polling when all work is done
      const discoveryDone = !this._awaitingDiscovery && (!data.discovery_status || data.discovery_status === "complete" || data.discovery_status === "failed")
      const analysisDone = data.all_analyzed && data.voice_status !== "synthesizing"
      if (discoveryDone && (analysisDone || !this.hasPendingValue) && !this.synthesizingValue) {
        clearInterval(this.pollInterval)
        this.pollInterval = null
      }
    } catch (e) {
      // Silently ignore
    }
  }

  updateSources(data) {
    if (!data.sources) return

    data.sources.forEach(source => {
      const row = this.element.querySelector(`[data-source-id="${source.id}"]`)
      if (!row) return
      row.dataset.status = source.status
      row.dataset.excluded = source.included === false ? "true" : "false"

      // Update checkbox
      const checkbox = row.querySelector('input[type="checkbox"]')
      if (checkbox) checkbox.checked = source.included !== false

      // Update status indicator
      const indicator = row.querySelector('[data-role="status-indicator"]')
      if (indicator) {
        if (source.status === "analyzed") {
          indicator.innerHTML = '<span style="color: #2E7D32; font-size: 15px; font-weight: 700;">&#10003;</span>'
        } else if (source.status === "error") {
          indicator.innerHTML = '<span style="color: #C62828; font-size: 15px; font-weight: 700;">&#10007;</span>'
        } else {
          indicator.innerHTML = '<span class="sm-spinner"></span>'
        }
      }

      // Update detail
      const detailEl = row.querySelector('[data-role="source-detail"]')
      if (detailEl) {
        if (source.status === "analyzed" && source.signature_phrases?.length > 0) {
          detailEl.innerHTML = `<span style="font-size: 11px; color: var(--hills);">${source.signature_phrases.map(p => `"${this.escapeHtml(p)}"`).join(", ")}</span>`
        } else if (source.status === "error" && source.error_message) {
          detailEl.innerHTML = `<span style="font-size: 11px; color: #C62828;">${this.escapeHtml(source.error_message)}</span>`
        } else if (source.status !== "analyzed") {
          detailEl.innerHTML = '<span class="sm-analyzing-label">Analyzing...</span>'
        }
      }
    })

    // Update progress
    if (this.hasProgressTarget) {
      const included = data.included_count || data.sources.filter(s => s.included !== false).length
      const analyzed = data.sources.filter(s => s.status === "analyzed").length
      const total = data.sources.length
      this.progressTarget.textContent = `(${included} of ${total} included, ${analyzed} analyzed)`
    }
  }

  // Auto-save writer identity fields on blur
  async saveIdentity(event) {
    if (!this.saveIdentityUrlValue) return

    // Debounce: cancel any pending save
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => this._doSaveIdentity(), 300)
  }

  async _doSaveIdentity() {
    const form = this.element.querySelector('[data-role="identity-form"]')
    if (!form) return

    const body = {
      writing_voice: {
        writer_name: form.querySelector('[name="writing_voice[writer_name]"]')?.value || "",
        writer_aliases_text: form.querySelector('[name="writing_voice[writer_aliases_text]"]')?.value || "",
        writer_x_username: form.querySelector('[name="writing_voice[writer_x_username]"]')?.value || ""
      }
    }

    try {
      const response = await fetch(this.saveIdentityUrlValue, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: JSON.stringify(body)
      })
      if (response.ok) {
        if (this.hasIdentityStatusTarget) {
          this.identityStatusTarget.textContent = "Saved"
          this.identityStatusTarget.style.opacity = "1"
          setTimeout(() => { this.identityStatusTarget.style.opacity = "0" }, 1500)
        }
        // Enable/disable search button based on writer name
        const writerName = form.querySelector('[name="writing_voice[writer_name]"]')?.value?.trim()
        if (this.hasSearchAllBtnTarget) {
          this.searchAllBtnTarget.disabled = !writerName
        }
        // Update hint text next to button
        const hint = this.searchAllBtnTarget?.parentElement?.querySelector('span')
        if (hint) {
          hint.textContent = writerName
            ? `Searching for articles by "${writerName}"`
            : "Set writer name above to enable search"
        }
      }
    } catch (e) {
      // Silently ignore — fields stay in DOM until next page load
    }
  }

  // Toggle source inclusion via AJAX
  async toggleSource(event) {
    const checkbox = event.currentTarget
    const sourceId = checkbox.dataset.sourceId
    const row = checkbox.closest('.sm-source-row')

    try {
      const response = await fetch(this.toggleUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: JSON.stringify({ source_id: sourceId })
      })
      const data = await response.json()
      checkbox.checked = data.included
      if (row) row.dataset.excluded = data.included ? "false" : "true"
    } catch (e) {
      checkbox.checked = !checkbox.checked // Revert on error
    }
  }

  // Search All — single button triggers parallel Exa + Perplexity search
  searchAll() {
    this._discoveryRendered = false // Reset so new results render
    this._awaitingDiscovery = true // Prevent polling from stopping before job writes status
    this.startSearch("all")
    if (this.hasSearchAllBtnTarget) {
      this.searchAllBtnTarget.disabled = true
      this.searchAllBtnTarget.textContent = "Searching..."
    }
    // Show loading state in discovery area
    if (this.hasDiscoveryResultsTarget) {
      this.discoveryResultsTarget.innerHTML =
        '<div class="sm-analyzing-label" style="padding: 12px;">Searching for articles...</div>'
      this.discoveryResultsTarget.style.display = "block"
    }
  }

  async startSearch(source) {
    try {
      await fetch(this.discoverUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: JSON.stringify({ search_source: source })
      })
      // Start polling for results
      if (!this.pollInterval) {
        this.pollInterval = setInterval(() => this.poll(), 2000)
      }
    } catch (e) {
      this._awaitingDiscovery = false
      this.enableSearchButton()
    }
  }

  // Update search button with progress count during discovery
  updateSearchButton(status, resultCount) {
    if (!this.hasSearchAllBtnTarget) return
    const statusLabels = {
      searching: resultCount > 0 ? `Searching... ${resultCount} found` : "Searching...",
      enriching: `Enriching ${resultCount} results...`,
      classifying: `Classifying ${resultCount} results...`,
      crawling_venues: `Crawling venues for more articles...`
    }
    this.searchAllBtnTarget.textContent = statusLabels[status] || "Searching..."
  }

  enableSearchButton() {
    if (this.hasSearchAllBtnTarget) {
      this.searchAllBtnTarget.disabled = false
      this.searchAllBtnTarget.textContent = "Search for Articles"
    }
  }

  updateHeaderStatus(data) {
    if (!this.hasHeaderStatusTarget) return
    if (data.voice_status === "synthesizing") {
      this.headerStatusTarget.innerHTML =
        '<span class="sm-spinner"></span> <span style="font-size: 12px; color: var(--bridge); font-weight: 400;">Synthesizing...</span>'
    } else if (!data.all_analyzed && data.sources?.some(s => s.status !== "analyzed" && s.status !== "error")) {
      this.headerStatusTarget.innerHTML =
        '<span class="sm-spinner" style="width: 12px; height: 12px; border-width: 1.5px;"></span> <span style="font-size: 12px; color: var(--bridge); font-weight: 400;">Analyzing...</span>'
    } else {
      this.headerStatusTarget.innerHTML = ""
    }
  }

  updateSynthesizeButton(data) {
    if (!this.hasResynthesizeBtnTarget) return
    const canSynthesize = data.all_analyzed && (data.included_count || 0) > 0
    this.resynthesizeBtnTarget.disabled = !canSynthesize
    // Update hint text
    if (this.hasSynthesizeHintTarget) {
      const count = data.included_count || 0
      let hint = "~$0.50 estimated (Opus)"
      if (!data.all_analyzed) {
        hint += " · Waiting for analysis to complete..."
      } else if (count > 0) {
        hint += ` · Synthesizing from ${count} source${count === 1 ? "" : "s"}`
      } else {
        hint += " · No sources included"
      }
      this.synthesizeHintTarget.textContent = hint
    }
  }

  renderDiscoveryResults(results) {
    if (!this.hasDiscoveryResultsTarget) return
    if (!Array.isArray(results) || results.length === 0) {
      this.discoveryResultsTarget.innerHTML = '<div style="font-size: 12px; color: var(--hills); padding: 8px;">No results found.</div>'
      this.discoveryResultsTarget.style.display = "block"
      return
    }

    // Build set of existing source URLs for dedup
    const existingSources = new Set()
    this.element.querySelectorAll('.sm-source-row').forEach(row => {
      const url = row.dataset.sourceUrl
      if (url) existingSources.add(this.normalizeUrl(url))
    })

    // Group results: search results first, then venue results grouped by domain
    const searchResults = results.filter(r => !r.source?.startsWith("venue:"))
    const venueResults = results.filter(r => r.source?.startsWith("venue:"))

    // Group venue results by domain
    const venueGroups = {}
    venueResults.forEach(r => {
      const venueDomain = r.source?.replace("venue:", "") || r.domain
      if (!venueGroups[venueDomain]) venueGroups[venueDomain] = []
      venueGroups[venueDomain].push(r)
    })

    // Result count header
    let html = `<div style="font-size: 12px; color: var(--earth-light); margin-bottom: 10px;">
      Found ${results.length} article${results.length === 1 ? "" : "s"}
    </div>`

    html += searchResults.map(r => this.renderDiscoveryCard(r, existingSources)).join("")

    // Render venue groups with headers
    for (const [domain, items] of Object.entries(venueGroups)) {
      html += `<div class="sm-discovery-venue-header">
        ${items.length} more from ${this.escapeHtml(domain)}
      </div>`
      html += items.map(r => this.renderDiscoveryCard(r, existingSources)).join("")
    }

    this.discoveryResultsTarget.innerHTML = html
    this.discoveryResultsTarget.style.display = "block"
  }

  renderDiscoveryCard(r, existingSources) {
    const domain = r.domain || this.extractDomain(r.url)
    const dateStr = r.published_date ? new Date(r.published_date).toLocaleDateString() : ""
    const isAdded = existingSources.has(this.normalizeUrl(r.url))

    const addBtn = isAdded
      ? '<span class="sm-discovery-added">&#10003;</span>'
      : `<button type="button" class="sm-discovery-add-btn" data-action="click->voice-source-manager#addDiscoveredUrl" title="Add to writing samples"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2"><line x1="7" y1="1" x2="7" y2="13"/><line x1="1" y1="7" x2="13" y2="7"/></svg></button>`

    // Attribution badge (pill style matching Story Finder)
    const attrBadge = this.attributionBadge(r.attribution)

    // Classification reason as italic description
    const reason = r.classification_reason
      ? `<span class="sm-discovery-reason">${this.escapeHtml(r.classification_reason)}</span>` : ""

    // Snippet (clean prose, no raw HTML/markdown)
    const snippet = r.snippet
      ? `<div class="sm-discovery-snippet">${this.escapeHtml(r.snippet)}</div>` : ""

    return `<div class="sm-discovery-card" data-url="${this.escapeHtml(r.url || "")}" data-added="${isAdded}">
      ${addBtn}
      <div style="flex: 1; min-width: 0;">
        <a href="${this.escapeHtml(r.url || "")}" target="_blank" rel="noopener" class="sm-discovery-title">
          ${this.escapeHtml(r.title || r.url || "")}
        </a>
        <div class="sm-discovery-meta">
          <span class="sm-discovery-domain">${this.escapeHtml(domain)}</span>
          ${dateStr ? `<span>&middot;</span><span>${dateStr}</span>` : ""}
          ${r.author ? `<span>&middot;</span><span>by ${this.escapeHtml(r.author)}</span>` : ""}
          ${attrBadge}
          ${reason}
        </div>
        ${snippet}
      </div>
    </div>`
  }

  attributionBadge(attr) {
    if (!attr) return ""
    if (attr.match) {
      return '<span class="sm-discovery-badge sm-discovery-badge-match">&#10003; Byline match</span>'
    } else if (attr.confident) {
      return `<span class="sm-discovery-badge sm-discovery-badge-diff">&#10007; ${this.escapeHtml(attr.reason || "Different author")}</span>`
    }
    return '<span class="sm-discovery-badge sm-discovery-badge-unknown">? No byline</span>'
  }

  // Add a discovered URL as a source (no page reload)
  async addDiscoveredUrl(event) {
    const btn = event.currentTarget
    const row = btn.closest('.sm-discovery-card')
    const url = row?.dataset.url
    if (!url) return

    btn.disabled = true
    btn.innerHTML = '<span class="sm-spinner" style="width: 12px; height: 12px; border-width: 1.5px;"></span>'

    try {
      const response = await fetch(this.addDiscoveredUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: JSON.stringify({ urls: [url] })
      })
      const data = await response.json()
      if (data.added > 0) {
        // Update discovery card to show added state
        btn.outerHTML = '<span class="sm-discovery-added">&#10003;</span>'
        row.dataset.added = "true"
        row.style.opacity = "0.45"

        // Insert source row(s) into the sources list
        if (data.sources) {
          data.sources.forEach(src => this.insertSourceRow(src))
        }

        // Mark that we have pending analyses so poll doesn't stop early
        this.hasPendingValue = true

        // Start polling to track analysis progress
        if (!this.pollInterval) {
          this.pollInterval = setInterval(() => this.poll(), 5000)
        }
      } else {
        btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2"><line x1="7" y1="1" x2="7" y2="13"/><line x1="1" y1="7" x2="13" y2="7"/></svg>'
        btn.disabled = false
      }
    } catch (e) {
      btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2"><line x1="7" y1="1" x2="7" y2="13"/><line x1="1" y1="7" x2="13" y2="7"/></svg>'
      btn.disabled = false
    }
  }

  // Insert a new source row into the sources list
  insertSourceRow(src) {
    const sourceList = this.element.querySelector('[data-role="source-list"]')
    if (!sourceList) return

    const title = this.escapeHtml(src.title || src.url || "")
    const rowHtml = `<div class="sm-source-row"
         data-source-id="${src.id}"
         data-source-url="${this.escapeHtml(src.url || "")}"
         data-status="pending"
         data-excluded="false"
         style="display: flex; align-items: center; gap: 10px; padding: 10px 14px; background: white; border: 1px solid var(--fog-dark); border-radius: 6px; animation: sm-fade-in 0.3s ease-out;">
      <input type="checkbox" checked
             data-source-id="${src.id}"
             data-action="change->voice-source-manager#toggleSource"
             style="flex-shrink: 0; cursor: pointer;">
      <div data-role="status-indicator" style="flex-shrink: 0; width: 18px; display: flex; justify-content: center;">
        <span class="sm-spinner"></span>
      </div>
      <div style="flex: 1; min-width: 0;">
        <div data-role="source-title" style="font-size: 13px; color: var(--earth-dark); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
          ${title}
        </div>
        <div data-role="source-detail" style="margin-top: 2px;">
          <span class="sm-analyzing-label">Analyzing...</span>
        </div>
      </div>
      <div data-role="word-count" style="flex-shrink: 0;"></div>
    </div>`

    sourceList.insertAdjacentHTML("beforeend", rowHtml)

    // Show source header if hidden (first source added)
    const sourceHeader = this.element.querySelector('[data-role="source-header"]')
    if (sourceHeader) sourceHeader.style.display = ""

    // Update header status to show analyzing
    if (this.hasHeaderStatusTarget) {
      this.headerStatusTarget.innerHTML =
        '<span class="sm-spinner" style="width: 12px; height: 12px; border-width: 1.5px;"></span> <span style="font-size: 12px; color: var(--bridge); font-weight: 400;">Analyzing...</span>'
    }

    // Disable synthesize button while new source analyzes
    if (this.hasResynthesizeBtnTarget) {
      this.resynthesizeBtnTarget.disabled = true
    }
  }

  normalizeUrl(url) {
    try {
      const u = new URL(url)
      return u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/$/, '')
    } catch { return url }
  }

  extractDomain(url) {
    try { return new URL(url).hostname.replace(/^www\./, '') }
    catch { return url }
  }

  escapeHtml(str) {
    const div = document.createElement("div")
    div.textContent = str
    return div.innerHTML
  }
}
