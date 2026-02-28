import { Controller } from "@hotwired/stimulus"

// Manages accept/ignore state for fact-check review items.
// Tracks dirty state and warns on navigation with unsaved changes.
export default class extends Controller {
  static targets = ["item", "decision", "status", "submit", "form"]

  connect() {
    this.dirty = false
    this.boundBeforeUnload = this.beforeUnload.bind(this)
  }

  accept(event) {
    const itemId = event.currentTarget.dataset.itemId
    this.setDecision(itemId, "accepted")
  }

  ignore(event) {
    const itemId = event.currentTarget.dataset.itemId
    this.setDecision(itemId, "ignored")
  }

  setDecision(itemId, decision) {
    // Update hidden input
    const input = this.decisionTargets.find(el => el.dataset.itemId === itemId)
    if (input) input.value = decision

    // Update button styles
    const item = this.itemTargets.find(el => el.dataset.itemId === itemId)
    if (!item) return

    const acceptBtn = item.querySelector('[data-action*="accept"]')
    const ignoreBtn = item.querySelector('[data-action*="ignore"]')

    if (decision === "accepted") {
      acceptBtn.classList.add("ring-2", "ring-green-400", "opacity-100")
      acceptBtn.classList.remove("opacity-60")
      ignoreBtn.classList.add("opacity-60")
      ignoreBtn.classList.remove("ring-2", "ring-gray-400")
      item.classList.add("border-green-400")
    } else {
      ignoreBtn.classList.add("ring-2", "ring-gray-400", "opacity-100")
      ignoreBtn.classList.remove("opacity-60")
      acceptBtn.classList.add("opacity-60")
      acceptBtn.classList.remove("ring-2", "ring-green-400")
      item.classList.add("opacity-60")
      item.classList.remove("border-green-400")
    }

    this.markDirty()
  }

  markDirty() {
    if (!this.dirty) {
      this.dirty = true
      window.addEventListener("beforeunload", this.boundBeforeUnload)
    }

    // Update status text
    const decided = this.decisionTargets.filter(el => el.value !== "").length
    const total = this.decisionTargets.length
    if (this.hasStatusTarget) {
      this.statusTarget.textContent = `${decided} of ${total} items decided`
    }
  }

  beforeUnload(event) {
    event.preventDefault()
    event.returnValue = "You have unsaved fact-check decisions"
  }

  // Clean up beforeunload on form submit
  formTargetConnected(form) {
    form.addEventListener("submit", () => {
      window.removeEventListener("beforeunload", this.boundBeforeUnload)
    })
  }

  disconnect() {
    window.removeEventListener("beforeunload", this.boundBeforeUnload)
  }
}
