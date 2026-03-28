import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["input", "hint", "button"]

  connect() {
    this.update()
  }

  update() {
    const inputValue = this.inputTarget.value
    if (!inputValue) {
      this.hintTarget.textContent = "Will publish immediately"
      this.buttonTarget.value = "Publish"
      return
    }

    const selectedTime = new Date(inputValue)
    const now = new Date()

    // Add 1 minute buffer - if within 1 minute of now, treat as immediate
    const bufferMs = 60 * 1000
    const isImmediate = selectedTime.getTime() <= now.getTime() + bufferMs

    if (isImmediate) {
      this.hintTarget.textContent = "Will publish immediately"
      this.buttonTarget.value = "Publish"
    } else {
      const formatter = new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
      })
      this.hintTarget.textContent = `Will be scheduled for ${formatter.format(selectedTime)}`
      this.buttonTarget.value = "Schedule"
    }
  }
}
