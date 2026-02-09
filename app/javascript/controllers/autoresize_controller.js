import { Controller } from "@hotwired/stimulus"
import autosize from "autosize"

// Auto-resize textarea to fit content
// Usage: <textarea data-controller="autoresize">
export default class extends Controller {
  connect() {
    autosize(this.element)
  }

  disconnect() {
    autosize.destroy(this.element)
  }
}
