import { Controller } from "@hotwired/stimulus"

// Handles the "Generate/Regenerate groups" dialog with group size + custom instructions.
export default class extends Controller {
  static targets = ["dialog", "groupSizeInput", "customInstructionsInput"]
  static values = { generateUrl: String }

  open() {
    this.dialogTarget.showModal()
  }

  close() {
    this.dialogTarget.close()
  }

  submit(event) {
    event.preventDefault()
    const form = document.createElement("form")
    form.method = "POST"
    form.action = this.generateUrlValue

    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
    if (csrfToken) {
      const csrfInput = document.createElement("input")
      csrfInput.type = "hidden"
      csrfInput.name = "authenticity_token"
      csrfInput.value = csrfToken
      form.appendChild(csrfInput)
    }

    const sizeInput = document.createElement("input")
    sizeInput.type = "hidden"
    sizeInput.name = "group_size"
    sizeInput.value = this.groupSizeInputTarget.value
    form.appendChild(sizeInput)

    const instrInput = document.createElement("input")
    instrInput.type = "hidden"
    instrInput.name = "custom_instructions"
    instrInput.value = this.customInstructionsInputTarget.value
    form.appendChild(instrInput)

    document.body.appendChild(form)
    form.submit()
  }
}
