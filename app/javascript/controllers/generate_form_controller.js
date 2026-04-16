import { Controller } from "@hotwired/stimulus"

// Shows a loading spinner on generate/submit buttons. Hides the label,
// shows the spinner, disables the button. CSP-safe replacement for the
// inline data-generate-form submit listener.
export default class extends Controller {
  static targets = ["btn", "label", "spinner"]

  submit() {
    if (this.hasBtnTarget) this.btnTarget.disabled = true
    if (this.hasLabelTarget) this.labelTarget.style.display = "none"
    if (this.hasSpinnerTarget) this.spinnerTarget.style.display = "inline-block"
  }
}
