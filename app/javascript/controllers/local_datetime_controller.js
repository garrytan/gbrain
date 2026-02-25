import { Controller } from "@hotwired/stimulus"

// Converts UTC datetime values to browser-local time for <input type="datetime-local">.
// On page load: reads data-local-datetime-utc-value (ISO 8601 UTC), converts to local,
// sets input value. On form submit: converts local value back to UTC for the server.
//
// Usage:
//   <input type="datetime-local"
//          data-controller="local-datetime"
//          data-local-datetime-utc-value="2026-02-24T14:00:00Z">
export default class extends Controller {
  static values = { utc: String }

  connect() {
    if (this.utcValue) {
      this.element.value = this.toLocalDatetimeString(this.utcValue)
    }

    // On form submit, convert local value back to UTC
    this.form = this.element.closest("form")
    if (this.form) {
      this.submitHandler = this.convertToUtc.bind(this)
      this.form.addEventListener("submit", this.submitHandler)
    }
  }

  disconnect() {
    if (this.form && this.submitHandler) {
      this.form.removeEventListener("submit", this.submitHandler)
    }
  }

  // Convert ISO 8601 UTC string to datetime-local format (YYYY-MM-DDTHH:MM)
  toLocalDatetimeString(utcString) {
    const date = new Date(utcString)
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, "0")
    const day = String(date.getDate()).padStart(2, "0")
    const hours = String(date.getHours()).padStart(2, "0")
    const minutes = String(date.getMinutes()).padStart(2, "0")
    return `${year}-${month}-${day}T${hours}:${minutes}`
  }

  // Before form submits, convert the local datetime-local value back to UTC
  convertToUtc() {
    const localValue = this.element.value
    if (!localValue) return

    const localDate = new Date(localValue)
    this.element.value = localDate.toISOString()
  }
}
