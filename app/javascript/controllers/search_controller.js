import { Controller } from "@hotwired/stimulus"

// Navbar search with typeahead dropdown.
//
// Flow:
//   Click magnifying glass (or Cmd+K / Ctrl+K) → input expands → type query
//       │ (300ms debounce)
//       ▼
//   GET /search.json?q=...&typeahead=true → render dropdown
//       │
//       ├── Arrow keys navigate results
//       ├── Enter on selection → navigate to post
//       ├── Enter with no selection → /search?q=... full results page
//       └── Escape / click outside → close
//
export default class extends Controller {
  static targets = ["toggle", "inputContainer", "input", "results"]
  static values = { url: String }

  connect() {
    this.debounceTimer = null
    this.selectedIndex = -1
    this.isOpen = false

    this.boundClickOutside = this.clickOutside.bind(this)
    document.addEventListener("click", this.boundClickOutside)

    this.boundHandleGlobalKeydown = this.handleGlobalKeydown.bind(this)
    document.addEventListener("keydown", this.boundHandleGlobalKeydown)
  }

  disconnect() {
    document.removeEventListener("click", this.boundClickOutside)
    document.removeEventListener("keydown", this.boundHandleGlobalKeydown)
    clearTimeout(this.debounceTimer)
  }

  handleGlobalKeydown(event) {
    if ((event.metaKey || event.ctrlKey) && event.key === "k") {
      event.preventDefault()
      if (this.isOpen) {
        this.inputTarget.focus()
      } else {
        this.open()
      }
    }
  }

  toggle(event) {
    event.stopPropagation()
    if (this.isOpen) {
      this.close()
    } else {
      this.open()
    }
  }

  open() {
    this.isOpen = true
    this.inputContainerTarget.classList.remove("hidden")
    this.toggleTarget.classList.add("hidden")
    this.inputTarget.focus()
  }

  close() {
    this.isOpen = false
    this.inputContainerTarget.classList.add("hidden")
    this.resultsTarget.classList.add("hidden")
    this.toggleTarget.classList.remove("hidden")
    this.inputTarget.value = ""
    this.selectedIndex = -1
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
        this.close()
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
        if (this.selectedIndex >= 0) {
          this.navigateToSelected()
        } else {
          const q = this.inputTarget.value.trim()
          if (q) window.location.href = `/search?q=${encodeURIComponent(q)}`
        }
        break
    }
  }

  async search(query) {
    try {
      const url = `${this.urlValue}?q=${encodeURIComponent(query)}&typeahead=true`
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
        <div class="px-4 py-3 text-sm text-hills">No results for "${this.escapeHtml(query)}"</div>
      `
      this.resultsTarget.classList.remove("hidden")
      return
    }

    const items = results.map((r, i) => `
      <a href="${r.url}" data-index="${i}"
         class="search-result block px-4 py-3 hover:bg-fog/50 border-b border-fog last:border-0 transition-colors">
        <div class="text-sm font-medium text-earth-dark">${this.escapeHtml(r.title || "Untitled")}</div>
        ${r.snippet ? `<div class="text-xs text-earth mt-0.5 line-clamp-1">${this.escapeHtml(r.snippet)}</div>` : ""}
        ${r.date ? `<div class="text-xs text-hills mt-0.5">${r.date}</div>` : ""}
      </a>
    `).join("")

    const footer = `
      <a href="/search?q=${encodeURIComponent(query)}"
         class="block px-4 py-2 text-sm text-bridge hover:text-bridge-dark text-center border-t border-fog-dark font-medium">
        View all results →
      </a>
    `

    this.resultsTarget.innerHTML = items + footer
    this.resultsTarget.classList.remove("hidden")
  }

  moveSelection(delta) {
    const items = this.resultsTarget.querySelectorAll(".search-result")
    if (items.length === 0) return

    // Remove highlight from current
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
    if (this.isOpen && !this.element.contains(event.target)) {
      this.close()
    }
  }

  escapeHtml(str) {
    const div = document.createElement("div")
    div.textContent = str
    return div.innerHTML
  }
}
