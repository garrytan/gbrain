import { Controller } from "@hotwired/stimulus"

// Handles event RSVP form: age validation (21+), elected official toggle,
// press member toggle, and submit gating.
export default class extends Controller {
  static targets = [
    "dobInput", "yesButton",
    "electedCheckbox", "electedDetails", "electedHidden", "electedOffice",
    "pressCheckbox", "pressDetails", "pressHidden", "pressOutlet"
  ]
  static values = { eventDate: String }

  connect() {
    this.validate()
  }

  validate() {
    const canSubmit = this.checkAge() && this.checkElectedValid() && this.checkPressValid()
    if (this.hasYesButtonTarget) {
      this.yesButtonTarget.disabled = !canSubmit
      this.yesButtonTarget.style.opacity = canSubmit ? "1" : "0.5"
    }
  }

  checkAge() {
    if (!this.hasDobInputTarget || !this.eventDateValue) return false
    const val = this.dobInputTarget.value
    if (!val) return false

    const dob = new Date(val + "T00:00:00")
    const eventDate = new Date(this.eventDateValue + "T00:00:00")
    let age = eventDate.getFullYear() - dob.getFullYear()
    const m = eventDate.getMonth() - dob.getMonth()
    if (m < 0 || (m === 0 && eventDate.getDate() < dob.getDate())) age--

    return age >= 21
  }

  checkElectedValid() {
    if (!this.hasElectedCheckboxTarget) return true
    if (!this.electedCheckboxTarget.checked) return true
    if (!this.hasElectedOfficeTarget) return true
    return this.electedOfficeTarget.value.trim() !== ""
  }

  checkPressValid() {
    if (!this.hasPressCheckboxTarget) return true
    if (!this.pressCheckboxTarget.checked) return true
    if (!this.hasPressOutletTarget) return true
    return this.pressOutletTarget.value.trim() !== ""
  }

  toggleElectedOfficial() {
    if (!this.hasElectedDetailsTarget) return
    const checked = this.electedCheckboxTarget.checked
    this.electedDetailsTarget.style.display = checked ? "" : "none"
    if (this.hasElectedHiddenTarget) this.electedHiddenTarget.disabled = checked
    if (!checked && this.hasElectedOfficeTarget) {
      this.electedOfficeTarget.value = ""
      const jurisInput = this.electedDetailsTarget.querySelector("[name='elected_official_jurisdiction']")
      if (jurisInput) jurisInput.value = ""
    }
    this.validate()
  }

  togglePress() {
    if (!this.hasPressDetailsTarget) return
    const checked = this.pressCheckboxTarget.checked
    this.pressDetailsTarget.style.display = checked ? "" : "none"
    if (this.hasPressHiddenTarget) this.pressHiddenTarget.disabled = checked
    if (!checked && this.hasPressOutletTarget) {
      this.pressOutletTarget.value = ""
      const roleInput = this.pressDetailsTarget.querySelector("[name='press_role']")
      if (roleInput) roleInput.value = ""
    }
    this.validate()
  }
}
