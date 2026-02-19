import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["form", "spinner"]

  submit() {
    this.formTarget.style.display = "none"
    this.spinnerTarget.style.display = "flex"
  }

  restoreForm() {
    this.formTarget.style.display = "flex"
    this.spinnerTarget.style.display = "none"
  }
}
