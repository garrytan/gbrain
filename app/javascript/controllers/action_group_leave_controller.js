import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = { id: Number }
  static targets = ["button"]

  leave() {
    const btn = this.buttonTarget
    btn.disabled = true
    btn.textContent = "Leaving..."

    const token = document.querySelector('meta[name="csrf-token"]')?.content

    fetch(`/action_groups/${this.idValue}/leave`, {
      method: "DELETE",
      headers: {
        "X-CSRF-Token": token,
        "Accept": "application/json",
      },
    })
      .then((response) => {
        if (!response.ok) throw new Error("Server error")
        window.location.reload()
      })
      .catch(() => {
        btn.disabled = false
        btn.textContent = "Leave"
      })
  }
}
