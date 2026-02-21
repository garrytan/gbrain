import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["input", "submit"]
  static values = { original: String }

  connect() {
    if (this.inputTarget.value.trim()) {
      this.originalValue = this.inputTarget.value.trim()
      this.disableSubmit()
    }
  }

  inputChanged() {
    const current = this.inputTarget.value.trim()
    if (current === this.originalValue) {
      this.disableSubmit()
    } else {
      this.enableSubmit()
    }
  }

  disableSubmit() {
    this.submitTarget.disabled = true
    this.submitTarget.classList.add("opacity-50", "cursor-not-allowed")
    this.submitTarget.classList.remove("hover:bg-bridge-dark", "cursor-pointer")
  }

  enableSubmit() {
    this.submitTarget.disabled = false
    this.submitTarget.classList.remove("opacity-50", "cursor-not-allowed")
    this.submitTarget.classList.add("hover:bg-bridge-dark", "cursor-pointer")
  }
}
