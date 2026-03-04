import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = {
    url: String,
    postUrl: String
  }

  connect() {
    this.startedAt = Date.now()
    this.serverStartTime = null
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

      // Use server's start time for accurate elapsed display (survives page reload)
      if (data.async_job_started_at && !this.serverStartTime) {
        this.serverStartTime = new Date(data.async_job_started_at).getTime()
      }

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
    const startTime = this.serverStartTime || this.startedAt
    const elapsed = Math.floor((Date.now() - startTime) / 1000)
    const el = this.element.querySelector("[data-elapsed]")
    if (el) {
      const mins = Math.floor(elapsed / 60)
      const secs = elapsed % 60
      el.textContent = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
    }
  }
}
