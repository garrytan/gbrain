import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["value"]
  static values = {
    namePlaceholder: { type: String, default: "e.g. John Smith" },
    emailPlaceholder: { type: String, default: "e.g. spam@evil.com" }
  }

  updatePlaceholder(event) {
    this.valueTarget.placeholder = event.target.value === "name_block"
      ? this.namePlaceholderValue
      : this.emailPlaceholderValue
  }
}
