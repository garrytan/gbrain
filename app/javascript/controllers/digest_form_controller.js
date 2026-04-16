import { Controller } from "@hotwired/stimulus"

// Updates the subscriber count label when the digest frequency select changes.
// Counts are baked into data-values at render time by the server.
export default class extends Controller {
  static targets = ["subscriberCount"]
  static values = { daily: String, weekly: String }

  frequencyChanged(event) {
    const freq = event.target.value
    const labels = { daily: "daily subscribers", weekly: "weekly subscribers (includes daily)" }
    const counts = { daily: this.dailyValue, weekly: this.weeklyValue }
    if (this.hasSubscriberCountTarget) {
      this.subscriberCountTarget.textContent = `~${counts[freq] || "?"} ${labels[freq] || freq + " subscribers"}`
    }
  }
}
