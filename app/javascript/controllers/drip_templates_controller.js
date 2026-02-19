import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["dialog", "subject1", "body1", "subject2", "body2", "subject3", "body3", "subjectConfirmation", "bodyConfirmation"]

  open() {
    const dialog = document.getElementById("drip-templates-dialog")
    if (dialog) dialog.showModal()
  }

  close() {
    const dialog = document.getElementById("drip-templates-dialog")
    if (dialog) dialog.close()
  }

  reset(event) {
    const step = event.params.step
    const button = event.currentTarget
    const defaultSubject = button.dataset.defaultSubject
    const defaultBody = button.dataset.defaultBody

    const subjectTarget = this[`subject${step}Target`]
    const bodyTarget = this[`body${step}Target`]

    if (subjectTarget) subjectTarget.value = defaultSubject
    if (bodyTarget) bodyTarget.value = defaultBody
  }
}
