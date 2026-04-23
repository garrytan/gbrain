import { Controller } from "@hotwired/stimulus"

// Post Content autosave. Commits on blur + on Turbo navigation (turbo:before-visit).
// Surfaces inline errors via the errorTarget element.
//
// Debounced so rapid blurs coalesce. Skips save if not dirty.
const DEBOUNCE_MS = 500

export default class extends Controller {
  static targets = ["error"]
  static values = { url: String }

  connect() {
    this.dirty = false
    this.saving = false
    this.debounceTimer = null

    this.onInput = this.onInput.bind(this)
    this.onBlur = this.onBlur.bind(this)
    this.onBeforeVisit = this.onBeforeVisit.bind(this)

    this.element.addEventListener("input", this.onInput, true)
    this.element.addEventListener("blur", this.onBlur, true)
    document.addEventListener("turbo:before-visit", this.onBeforeVisit)
  }

  disconnect() {
    this.element.removeEventListener("input", this.onInput, true)
    this.element.removeEventListener("blur", this.onBlur, true)
    document.removeEventListener("turbo:before-visit", this.onBeforeVisit)
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
  }

  onInput() {
    this.dirty = true
  }

  onBlur() {
    if (!this.dirty) return
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => this.save(), DEBOUNCE_MS)
  }

  onBeforeVisit() {
    if (!this.dirty) return
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.save()
  }

  async save() {
    if (!this.dirty || this.saving) return
    this.saving = true
    const formData = new FormData(this.element)
    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content

    try {
      const response = await fetch(this.urlValue, {
        method: "PATCH",
        headers: {
          "Accept": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: formData,
      })

      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.errors?.join(", ") || `Save failed (${response.status})`)
      }

      this.dirty = false
      this.clearError()
    } catch (error) {
      this.showError(error.message || "Autosave failed")
    } finally {
      this.saving = false
    }
  }

  showError(message) {
    if (this.hasErrorTarget) {
      this.errorTarget.textContent = message
      this.errorTarget.hidden = false
    }
  }

  clearError() {
    if (this.hasErrorTarget) {
      this.errorTarget.textContent = ""
      this.errorTarget.hidden = true
    }
  }
}
