import { Controller } from "@hotwired/stimulus"

// Auto-resize textarea to fit content
// Usage: <textarea data-controller="autoresize">
export default class extends Controller {
  connect() {
    // Resize immediately and again after layout settles
    this.resize()
    requestAnimationFrame(() => this.resize())
    this.element.addEventListener("input", () => this.resize())
  }

  resize() {
    const scrollY = window.scrollY
    // Use 1px instead of "auto" to get true scrollHeight without collapsing
    this.element.style.height = "1px"
    this.element.style.height = this.element.scrollHeight + "px"
    window.scrollTo(0, scrollY)
  }
}
