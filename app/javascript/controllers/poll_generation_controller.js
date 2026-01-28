import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = {
    url: String,
    postUrl: String
  }

  connect() {
    this.startedAt = Date.now()
    this.poll()
    this.interval = setInterval(() => this.poll(), 2000)
    this.updateElapsed()
    this.elapsedInterval = setInterval(() => this.updateElapsed(), 1000)
  }

  disconnect() {
    if (this.interval) clearInterval(this.interval)
    if (this.elapsedInterval) clearInterval(this.elapsedInterval)
  }

  async poll() {
    try {
      const response = await fetch(this.urlValue, {
        headers: { "Accept": "application/json" }
      })
      if (!response.ok) return

      const data = await response.json()

      if (data.status === "generated" || data.status === "edited") {
        clearInterval(this.interval)
        clearInterval(this.elapsedInterval)
        window.location = this.postUrlValue
      } else if (data.status === "failed") {
        clearInterval(this.interval)
        clearInterval(this.elapsedInterval)
        window.location = this.postUrlValue
      }
    } catch (e) {
      // Network error, keep polling
    }
  }

  updateElapsed() {
    const elapsed = Math.floor((Date.now() - this.startedAt) / 1000)
    const el = this.element.querySelector("[data-elapsed]")
    if (el) el.textContent = `${elapsed}s`
  }
}
