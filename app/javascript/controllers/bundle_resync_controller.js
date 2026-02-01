import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = {
    url: String
  }

  static targets = ["button", "status"]

  async resync(event) {
    event.preventDefault()

    // Disable button and show loading state
    this.buttonTarget.disabled = true
    this.buttonTarget.textContent = "Queueing..."

    try {
      const response = await fetch(this.urlValue, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        }
      })

      if (!response.ok) throw new Error("Failed to queue resync")

      const data = await response.json()

      this.buttonTarget.textContent = "Queued"
      this.buttonTarget.classList.remove("btn-primary")
      this.buttonTarget.classList.add("btn-secondary")

      if (this.hasStatusTarget) {
        this.statusTarget.textContent = "Resync job queued. Refresh page in a few minutes to see updates."
        this.statusTarget.classList.remove("hidden")
      }
    } catch (e) {
      this.buttonTarget.disabled = false
      this.buttonTarget.textContent = "Resync Bundle"
      alert("Failed to queue resync: " + e.message)
    }
  }
}
