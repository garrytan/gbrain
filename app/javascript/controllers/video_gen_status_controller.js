import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = {
    url: String,
    showUrl: String
  }

  static targets = ["elapsed"]

  connect() {
    this.startedAt = Date.now()
    this.poll()
    this.interval = setInterval(() => this.poll(), 3000)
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

      if (data.async_job_started_at && !this.serverStartTime) {
        this.serverStartTime = new Date(data.async_job_started_at).getTime()
      }

      if (data.status === "completed" || data.status === "failed") {
        clearInterval(this.interval)
        clearInterval(this.elapsedInterval)
        window.location.reload()
      }
    } catch (e) {
      // Network error, keep polling
    }
  }

  updateElapsed() {
    if (!this.hasElapsedTarget) return
    const startTime = this.serverStartTime || this.startedAt
    const elapsed = Math.floor((Date.now() - startTime) / 1000)
    const mins = Math.floor(elapsed / 60)
    const secs = elapsed % 60
    this.elapsedTarget.textContent = mins > 0 ? `Processing... ${mins}m ${secs}s` : `Processing... ${secs}s`
  }
}
