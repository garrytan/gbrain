import { Controller } from "@hotwired/stimulus"

// Merge target user search.
//
// Flow:
//   Type in input → 300ms debounce → search users
//       │
//       ▼
//   Click result → POST merge_preview → loads Turbo Frame
//
// Prefill flow (from linked email conflict redirect):
//   connect() → prefillValue set → auto-load preview
//
export default class extends Controller {
  static targets = ["input", "results"]
  static values = { url: String, previewUrl: String, prefill: String }

  connect() {
    this.debounceTimer = null
    if (this.hasPrefillValue && this.prefillValue) {
      this.loadPreview(this.prefillValue)
    }
  }

  disconnect() {
    clearTimeout(this.debounceTimer)
  }

  search() {
    clearTimeout(this.debounceTimer)
    const query = this.inputTarget.value.trim()

    if (query.length < 2) {
      this.resultsTarget.innerHTML = ""
      return
    }

    this.debounceTimer = setTimeout(() => this.fetchResults(query), 300)
  }

  async fetchResults(query) {
    try {
      const url = `${this.urlValue}?q=${encodeURIComponent(query)}`
      const response = await fetch(url, { headers: { Accept: "application/json" } })
      const data = await response.json()
      this.renderResults(data.results)
    } catch (e) {
      // Silently fail
    }
  }

  renderResults(results) {
    if (results.length === 0) {
      this.resultsTarget.innerHTML = `<div class="text-sm text-slate-400 py-2">No matching users</div>`
      return
    }

    const statusBadge = (status) => {
      const map = {
        active: ["Member", "badge-success"],
        applied: ["Applied", "badge-warning"],
        approved: ["Approved", "badge-info"],
      }
      const [label, cls] = map[status] || ["—", "badge-neutral"]
      return `<span class="badge ${cls}">${label}</span>`
    }

    const items = results.map(r => `
      <button type="button" data-action="click->merge-search#selectTarget"
              data-target-id="${r.id}"
              class="block w-full text-left px-3 py-2 hover:bg-slate-50 border-b border-slate-100 last:border-0 transition-colors cursor-pointer">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-sm font-medium">${this.escapeHtml(r.name)}</div>
            <div class="text-xs text-slate-500">${this.escapeHtml(r.email)}</div>
          </div>
          ${statusBadge(r.membership_status)}
        </div>
      </button>
    `).join("")

    this.resultsTarget.innerHTML = `<div class="border border-slate-200 rounded mt-1 bg-white max-h-64 overflow-y-auto">${items}</div>`
  }

  async selectTarget(event) {
    const targetId = event.currentTarget.dataset.targetId
    this.resultsTarget.innerHTML = ""
    await this.loadPreview(targetId)
  }

  async loadPreview(targetId) {
    this.resultsTarget.innerHTML = `<div class="text-sm text-slate-400 py-2">Loading preview...</div>`

    const csrfToken = document.querySelector("meta[name=csrf-token]")?.content

    try {
      const response = await fetch(this.previewUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-CSRF-Token": csrfToken,
          "Turbo-Frame": "merge_preview",
        },
        body: `target_id=${targetId}`,
      })
      const html = await response.text()
      const frame = document.getElementById("merge_preview")
      if (frame) {
        frame.innerHTML = html
        // Extract content from turbo-frame tags if present
        const parser = new DOMParser()
        const doc = parser.parseFromString(html, "text/html")
        const innerFrame = doc.querySelector("turbo-frame#merge_preview")
        if (innerFrame) {
          frame.innerHTML = innerFrame.innerHTML
        }
      }
      this.resultsTarget.innerHTML = ""
    } catch (e) {
      this.resultsTarget.innerHTML = `<div class="text-sm text-red-600 py-2">Failed to load preview</div>`
    }
  }

  escapeHtml(str) {
    const div = document.createElement("div")
    div.textContent = str
    return div.innerHTML
  }
}
