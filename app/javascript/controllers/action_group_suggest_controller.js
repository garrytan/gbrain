import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["form", "name", "description", "submitBtn", "error", "success"]

  submit() {
    const name = this.nameTarget.value.trim()
    if (!name) {
      this.errorTarget.textContent = "Group name is required"
      this.errorTarget.classList.remove("hidden")
      return
    }

    const btn = this.submitBtnTarget
    btn.disabled = true
    btn.textContent = "Suggesting..."
    btn.classList.add("opacity-50")
    this.errorTarget.classList.add("hidden")

    const token = document.querySelector('meta[name="csrf-token"]')?.content
    const body = new URLSearchParams({
      name: name,
      description: this.descriptionTarget.value.trim()
    })

    fetch("/action_group_suggestions", {
      method: "POST",
      headers: {
        "X-CSRF-Token": token,
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body
    })
      .then(response => {
        if (!response.ok) return response.json().then(d => { throw new Error(d.error) })
        return response.json()
      })
      .then(() => {
        this.formTarget.classList.add("hidden")
        this.successTarget.classList.remove("hidden")
      })
      .catch(err => {
        btn.disabled = false
        btn.textContent = "Suggest"
        btn.classList.remove("opacity-50")
        this.errorTarget.textContent = err.message || "Something went wrong. Please try again."
        this.errorTarget.classList.remove("hidden")
      })
  }
}
