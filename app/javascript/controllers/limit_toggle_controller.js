import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["checkbox", "input", "track", "knob"]

  connect() {
    this.sync()
  }

  toggle() {
    this.sync()
  }

  sync() {
    const enabled = this.checkboxTarget.checked
    this.inputTarget.disabled = !enabled
    this.inputTarget.style.opacity = enabled ? "1" : "0.4"
    this.trackTarget.style.background = enabled ? "var(--color-bridge)" : "var(--color-fog-dark)"
    this.knobTarget.style.transform = enabled ? "translateX(18px)" : "translateX(0)"
    if (!enabled) this.inputTarget.value = this.inputTarget.dataset.default || "50"
  }
}
