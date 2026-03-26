import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["button", "form", "phone", "reason", "submitBtn", "error"]
  static values = { id: Number, phone: String }

  showForm() {
    this.buttonTarget.classList.add("hidden")
    this.formTarget.classList.remove("hidden")
    if (this.phoneValue) {
      this.phoneTarget.value = this.phoneValue
    }
    this.phoneTarget.focus()
  }

  hideForm() {
    this.formTarget.classList.add("hidden")
    this.buttonTarget.classList.remove("hidden")
    this.errorTarget.classList.add("hidden")
  }

  submit() {
    const phone = this.phoneTarget.value.trim()
    if (!phone) {
      this.errorTarget.textContent = "Phone number is required"
      this.errorTarget.classList.remove("hidden")
      return
    }

    const btn = this.submitBtnTarget
    btn.disabled = true
    btn.textContent = "Joining..."
    btn.classList.add("opacity-50")
    this.errorTarget.classList.add("hidden")

    const token = document.querySelector('meta[name="csrf-token"]')?.content
    const body = new URLSearchParams({
      phone: phone,
      reason: this.reasonTarget.value.trim()
    })

    fetch(`/action_groups/${this.idValue}/join`, {
      method: "POST",
      headers: {
        "X-CSRF-Token": token,
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body
    })
      .then(response => {
        if (!response.ok) throw new Error("Server error")
        return response.json()
      })
      .then(() => {
        // Reload the page — member now sees joined state + can add topics
        window.location.reload()
      })
      .catch(() => {
        btn.disabled = false
        btn.textContent = "Join Group"
        btn.classList.remove("opacity-50")
        this.errorTarget.textContent = "Something went wrong. Please try again."
        this.errorTarget.classList.remove("hidden")
      })
  }
}
