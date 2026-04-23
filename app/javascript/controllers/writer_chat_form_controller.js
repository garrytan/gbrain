import { Controller } from "@hotwired/stimulus"

// Writer Chat input form:
//   - Enter submits, Shift+Enter inserts newline
//   - Textarea clears and refocuses on turbo:submit-end success
//   - No submit button: the "Thinking…" bubble is the in-flight feedback
export default class extends Controller {
  static targets = ["input"]

  keydown(event) {
    if (event.key !== "Enter") return
    if (event.shiftKey || event.ctrlKey || event.metaKey) return
    if (this.hasInputTarget && this.inputTarget.disabled) return
    if (this.hasInputTarget && !this.inputTarget.value.trim()) return
    event.preventDefault()
    this.element.requestSubmit()
  }

  // Disable the input while the POST is in flight so Enter doesn't double-submit.
  submitStart() {
    if (this.hasInputTarget) this.inputTarget.disabled = true
  }

  submitEnd(event) {
    if (this.hasInputTarget) this.inputTarget.disabled = false
    if (event.detail?.success && this.hasInputTarget) {
      this.inputTarget.value = ""
      // Tell autosize to shrink. A programmatic value= does not fire 'input',
      // so the textarea would keep its prior multi-line height otherwise.
      this.inputTarget.dispatchEvent(new Event("autosize:update"))
      this.inputTarget.focus()
    }
  }
}
