import { Controller } from "@hotwired/stimulus"

// Ballot selector: click-card-to-select, tracks completion progress, gates submit.
export default class extends Controller {
  static targets = ["card", "submit", "progress"]
  static values = { total: Number }

  connect() {
    this.updateProgress()
  }

  select(event) {
    // The native radio input handles state; we re-render selection styles + progress.
    this.updateProgress()
  }

  updateProgress() {
    const form = this.element
    const groups = new Set()
    form.querySelectorAll("input[type=radio]:checked").forEach((input) => {
      groups.add(input.name)
    })
    const selected = groups.size
    if (this.hasProgressTarget) {
      this.progressTarget.textContent = `${selected} of ${this.totalValue} categories selected`
    }
    if (this.hasSubmitTarget) {
      this.submitTarget.disabled = selected < this.totalValue
    }
  }

  // External photo URL 404'd — hide the broken image and reveal the initials fallback.
  photoErrored(event) {
    const img = event.target
    img.style.display = "none"
    const fallback = img.nextElementSibling
    if (fallback) {
      fallback.classList.remove("hidden")
      fallback.classList.add("flex")
    }
  }

  // Prevent "Learn more" link clicks from also selecting the card.
  stopPropagation(event) {
    event.stopPropagation()
  }
}
