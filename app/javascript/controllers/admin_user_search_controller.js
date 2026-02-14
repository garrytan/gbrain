import { Controller } from "@hotwired/stimulus"

// Admin user typeahead search.
//
// Flow:
//   Type in input (always visible) → 300ms debounce
//       │
//       ▼
//   GET /admin/users/search.json?q=... → render dropdown
//       │
//       ├── Arrow keys navigate results
//       ├── Enter on selection → navigate to /admin/users/:id
//       └── Escape / click outside → close
//
export default class extends Controller {
  static targets = ["input", "results"]
  static values = { url: String }

  connect() {
    this.debounceTimer = null
    this.selectedIndex = -1

    this.boundClickOutside = this.clickOutside.bind(this)
    document.addEventListener("click", this.boundClickOutside)
  }

  disconnect() {
    document.removeEventListener("click", this.boundClickOutside)
    clearTimeout(this.debounceTimer)
  }

  onInput() {
    clearTimeout(this.debounceTimer)
    const query = this.inputTarget.value.trim()

    if (query.length < 2) {
      this.resultsTarget.classList.add("hidden")
      return
    }

    this.debounceTimer = setTimeout(() => this.search(query), 300)
  }

  onKeydown(event) {
    switch (event.key) {
      case "Escape":
        event.preventDefault()
        this.resultsTarget.classList.add("hidden")
        this.selectedIndex = -1
        break
      case "ArrowDown":
        event.preventDefault()
        this.moveSelection(1)
        break
      case "ArrowUp":
        event.preventDefault()
        this.moveSelection(-1)
        break
      case "Enter":
        event.preventDefault()
        this.navigateToSelected()
        break
    }
  }

  async search(query) {
    try {
      const url = `${this.urlValue}?q=${encodeURIComponent(query)}`
      const response = await fetch(url, { headers: { "Accept": "application/json" } })
      const data = await response.json()
      this.renderResults(data.results, query)
    } catch (e) {
      // Silently fail — search is non-critical
    }
  }

  renderResults(results, query) {
    this.selectedIndex = -1

    if (results.length === 0) {
      this.resultsTarget.innerHTML = `
        <div class="px-4 py-3 text-sm text-muted">No users matching "${this.escapeHtml(query)}"</div>
      `
      this.resultsTarget.classList.remove("hidden")
      return
    }

    const statusBadge = (status) => {
      const map = {
        active: ["Member", "badge-success"],
        applied: ["Applied", "badge-warning"],
        approved: ["Approved", "badge-info"],
        draft: ["Draft", "badge-neutral"],
        rejected: ["Rejected", "badge-neutral"],
        expired: ["Expired", "badge-neutral"]
      }
      const [label, cls] = map[status] || ["—", "badge-neutral"]
      return `<span class="badge ${cls}">${label}</span>`
    }

    const items = results.map((r, i) => `
      <a href="${r.url}" data-index="${i}"
         class="search-result block px-4 py-2 hover:bg-fog/50 border-b border-fog last:border-0 transition-colors"
         style="text-decoration: none;">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-sm font-medium text-primary">${this.escapeHtml(r.name)}</div>
            <div class="text-xs text-muted truncate">${this.escapeHtml(r.email)}</div>
          </div>
          ${statusBadge(r.membership_status)}
        </div>
      </a>
    `).join("")

    this.resultsTarget.innerHTML = items
    this.resultsTarget.classList.remove("hidden")
  }

  moveSelection(delta) {
    const items = this.resultsTarget.querySelectorAll(".search-result")
    if (items.length === 0) return

    if (this.selectedIndex >= 0 && this.selectedIndex < items.length) {
      items[this.selectedIndex].classList.remove("bg-fog/50")
    }

    this.selectedIndex += delta
    if (this.selectedIndex < 0) this.selectedIndex = items.length - 1
    if (this.selectedIndex >= items.length) this.selectedIndex = 0

    items[this.selectedIndex].classList.add("bg-fog/50")
    items[this.selectedIndex].scrollIntoView({ block: "nearest" })
  }

  navigateToSelected() {
    const items = this.resultsTarget.querySelectorAll(".search-result")
    if (this.selectedIndex >= 0 && this.selectedIndex < items.length) {
      window.location.href = items[this.selectedIndex].href
    }
  }

  clickOutside(event) {
    if (!this.element.contains(event.target)) {
      this.resultsTarget.classList.add("hidden")
      this.selectedIndex = -1
    }
  }

  escapeHtml(str) {
    const div = document.createElement("div")
    div.textContent = str
    return div.innerHTML
  }
}
