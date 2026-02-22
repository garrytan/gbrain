import { Controller } from "@hotwired/stimulus"

// Polls scan_status endpoint while a news scan is in progress.
// Replaces the Scan Now button with a spinner, reloads page on completion.
//
// Usage:
//   <div data-controller="poll-scan"
//        data-poll-scan-url-value="/admin/channels/123/scan_status"
//        data-poll-scan-active-value="true">
//     <span data-poll-scan-target="button">...</span>
//     <span data-poll-scan-target="spinner" class="hidden">...</span>
//   </div>
//
export default class extends Controller {
  static values = {
    url: String,
    active: { type: Boolean, default: false }
  }

  static targets = ["button", "spinner"]

  connect() {
    if (this.activeValue) {
      this.startPolling()
    }
  }

  disconnect() {
    this.stopPolling()
  }

  startPolling() {
    this.showSpinner()
    this.poll()
    this.interval = setInterval(() => this.poll(), 2000)
  }

  stopPolling() {
    if (this.interval) {
      clearInterval(this.interval)
      this.interval = null
    }
  }

  showSpinner() {
    if (this.hasButtonTarget) this.buttonTarget.classList.add("hidden")
    if (this.hasSpinnerTarget) this.spinnerTarget.classList.remove("hidden")
  }

  async poll() {
    try {
      const response = await fetch(this.urlValue, {
        headers: { "Accept": "application/json" }
      })
      if (!response.ok) return

      const data = await response.json()

      if (data.status === "complete" || data.status === "failed" || data.status === "none") {
        this.stopPolling()
        window.location.reload()
      }
    } catch (e) {
      // Network error — keep polling
    }
  }
}
