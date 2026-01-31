import { Controller } from "@hotwired/stimulus"

// Auto-resize textarea to fit content
// Usage: <textarea data-controller="autoresize">
export default class extends Controller {
  connect() {
    this.resize()
    this.element.addEventListener("input", () => this.resize())
  }

  resize() {
    this.element.style.height = "auto"
    this.element.style.height = this.element.scrollHeight + "px"
  }
}
