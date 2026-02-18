import { Controller } from "@hotwired/stimulus"
import autosize from "autosize"

// Auto-resize textarea to fit content
// Usage: <textarea data-controller="autoresize">
export default class extends Controller {
  connect() {
    autosize(this.element)
    // Force update after layout settles — editor flex layout may not be ready on connect
    setTimeout(() => {
      requestAnimationFrame(() => autosize.update(this.element))
    }, 100)
  }

  disconnect() {
    autosize.destroy(this.element)
  }
}
