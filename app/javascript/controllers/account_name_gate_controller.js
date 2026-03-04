import { Controller } from "@hotwired/stimulus"
import { validateName, renderNameWarning, clearNameWarning } from "lib/name_gate"

export default class extends Controller {
  static targets = ["nameInput", "nameContainer", "nameFlagged"]

  connect() {
    this.originalName = this.hasNameInputTarget ? this.nameInputTarget.value : ""
    this.nameConfirmed = false
    this.nameValidated = false
    this.validatedNameValue = null
  }

  onNameInput() {
    if (this.hasNameContainerTarget) {
      clearNameWarning(this.nameContainerTarget)
    }
    this.nameConfirmed = false
    this.nameValidated = false
    if (this.hasNameFlaggedTarget) {
      this.nameFlaggedTarget.value = ""
    }
  }

  async submit(event) {
    if (!this.hasNameInputTarget) return

    const name = this.nameInputTarget.value.trim()
    // Only gate if name actually changed
    if (name === this.originalName) return

    // Require checkbox confirmation if warning is showing
    if (this.hasNameContainerTarget) {
      const warning = this.nameContainerTarget.querySelector("[data-name-gate-warning]")
      if (warning && !warning.querySelector(".name-gate-confirm")?.checked) {
        event.preventDefault()
        return
      }
    }

    if (!this.nameValidated && !this.nameConfirmed) {
      event.preventDefault()
      const result = await validateName(name)
      this.validatedNameValue = name
      this.nameValidated = true

      if (!result.valid) {
        if (this.hasNameContainerTarget) {
          renderNameWarning(this.nameContainerTarget, result, {
            onConfirm: () => {
              this.nameConfirmed = true
              if (this.hasNameFlaggedTarget) {
                this.nameFlaggedTarget.value = "1"
              }
            }
          })
        }
        return
      }
      // Valid — re-submit the form
      event.target.requestSubmit()
      return
    }
  }
}
