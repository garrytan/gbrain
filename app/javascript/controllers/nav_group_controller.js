import { Controller } from "@hotwired/stimulus"

// Collapsible nav group for admin sidebar.
//
// ┌─────────────────────────────────┐
// │ ▸ Group Label          chevron  │  ← toggle button
// ├─────────────────────────────────┤
// │   Nav Item 1                    │  ← items target (hidden when collapsed)
// │   Nav Item 2                    │
// │   Nav Item 3                    │
// └─────────────────────────────────┘
//
// Values:
//   key       - localStorage key for persisting open/closed state
//   forceOpen - boolean, set from ERB when group contains the active page
//
// Targets:
//   items   - the div containing the nav links (toggled hidden/visible)
//   chevron - the chevron SVG (rotated when open)

export default class extends Controller {
  static targets = ["items", "chevron"]
  static values = {
    key: String,
    forceOpen: Boolean,
  }

  connect() {
    const shouldOpen = this.forceOpenValue || this._loadState()
    if (shouldOpen) {
      this._expand(false)
    } else {
      this._collapse(false)
    }
  }

  toggle() {
    if (this.itemsTarget.classList.contains("hidden")) {
      this._expand(true)
    } else {
      this._collapse(true)
    }
  }

  _expand(save) {
    this.itemsTarget.classList.remove("hidden")
    if (this.hasChevronTarget) {
      this.chevronTarget.style.transform = "rotate(90deg)"
    }
    if (save) this._saveState(true)
  }

  _collapse(save) {
    this.itemsTarget.classList.add("hidden")
    if (this.hasChevronTarget) {
      this.chevronTarget.style.transform = "rotate(0deg)"
    }
    if (save) this._saveState(false)
  }

  _loadState() {
    if (!this.keyValue) return false
    try {
      return localStorage.getItem(`admin_nav_${this.keyValue}`) === "open"
    } catch {
      return false
    }
  }

  _saveState(open) {
    if (!this.keyValue) return
    try {
      localStorage.setItem(`admin_nav_${this.keyValue}`, open ? "open" : "closed")
    } catch {
      // localStorage unavailable (private browsing, etc.)
    }
  }
}
