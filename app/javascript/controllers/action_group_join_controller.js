import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["button", "modal", "joinInfo"]
  static values = { id: Number }

  join() {
    const btn = this.buttonTarget
    btn.disabled = true
    btn.textContent = "Joining..."
    btn.classList.add("opacity-50")

    const token = document.querySelector('meta[name="csrf-token"]')?.content

    fetch(`/action_groups/${this.idValue}/join`, {
      method: "POST",
      headers: {
        "X-CSRF-Token": token,
        "Accept": "application/json"
      }
    })
      .then(response => response.json())
      .then(data => {
        this.joinInfoTarget.textContent = data.join_info
        this.modalTarget.classList.remove("hidden")

        // Swap button to "Joined" badge with join info
        btn.outerHTML = `<span class="inline-flex items-center gap-1.5 text-base font-medium text-bridge">
          <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd"/></svg>
          Joined
        </span>
        <p class="text-earth text-base mt-2">${data.join_info}</p>`
      })
      .catch(() => {
        btn.disabled = false
        btn.textContent = "Join"
        btn.classList.remove("opacity-50")
      })
  }

  closeModal() {
    this.modalTarget.classList.add("hidden")
  }
}
