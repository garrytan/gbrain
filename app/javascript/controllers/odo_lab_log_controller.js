import { Controller } from "@hotwired/stimulus"
import { createConsumer } from "@rails/actioncable"

// Log streaming controller for Voice Lab.
// Handles ActionCable subscription + HTTP polling for eval subprocess output.
export default class extends Controller {
  static values = {
    logUrl: String,
    runId: Number
  }
  static targets = ["logPanel", "logContent"]

  // Called by parent odo-lab controller via outlet when a run is in progress
  startStreaming() {
    if (!this.hasLogContentTarget) return
    if (!this.logContentTarget.textContent.trim()) {
      this.logContentTarget.textContent = "Waiting for eval output...\n"
      this.logWaiting = true
      this.logPanelTarget.style.display = "block"
    }
    this.subscribeToLog()
    if (this.logUrlValue) this.startLogPolling()
  }

  stopStreaming() {
    if (this.logPollInterval) { clearInterval(this.logPollInterval); this.logPollInterval = null }
    // Keep the cable subscription open briefly to catch final messages
    setTimeout(() => this.unsubscribeLog(), 3000)
  }

  disconnect() {
    if (this.logPollInterval) clearInterval(this.logPollInterval)
    this.unsubscribeLog()
  }

  // ── ActionCable ──

  subscribeToLog() {
    this.cable = createConsumer()
    this.logSubscription = this.cable.subscriptions.create(
      { channel: "VoiceLabLogChannel", run_id: this.runIdValue },
      {
        received: (data) => {
          if (data.done) {
            this.logDone = true
            this.pollLog()
          }
        }
      }
    )
  }

  unsubscribeLog() {
    if (this.logSubscription) {
      this.logSubscription.unsubscribe()
      this.logSubscription = null
    }
    if (this.cable) {
      this.cable.disconnect()
      this.cable = null
    }
  }

  // ── HTTP polling ──

  startLogPolling() {
    if (this.logPollInterval) return
    this.logPollOffset = 0
    this.logPollInterval = setInterval(() => this.pollLog(), 1500)
  }

  async pollLog() {
    if (!this.runIdValue || !this.logUrlValue) return
    try {
      const url = `${this.logUrlValue}?run_id=${this.runIdValue}&offset=${this.logPollOffset}`
      const resp = await fetch(url, { headers: { "Accept": "application/json" } })
      if (!resp.ok) return
      const data = await resp.json()
      if (data.content) {
        if (this.logWaiting) {
          this.logContentTarget.textContent = ""
          this.logWaiting = false
        }
        this.appendLog(data.content)
        this.logPollOffset = data.offset
      }
      if (data.done) {
        this.logDone = true
        if (this.logPollInterval) { clearInterval(this.logPollInterval); this.logPollInterval = null }
      }
    } catch (e) { /* ignore */ }
  }

  // ── Log display ──

  appendLog(text) {
    if (!this.hasLogContentTarget || !this.hasLogPanelTarget) return
    const el = this.logContentTarget
    const wasAtBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < 30
    el.textContent += text
    this.logPanelTarget.style.display = "block"
    if (wasAtBottom) {
      el.scrollTop = el.scrollHeight
    }
  }

  copyLog(event) {
    if (!this.hasLogContentTarget) return
    this._copyWithFeedback(this.logContentTarget.textContent, event.currentTarget)
  }

  // Called by parent controller via outlet when run completes —
  // falls back to stored generation_response if ActionCable missed it.
  showFinalLog(data) {
    if (!this.hasLogContentTarget || !this.hasLogPanelTarget) return
    if (this.logContentTarget.textContent.trim()) return
    if (data.generation_response) {
      this.logContentTarget.textContent = data.generation_response
      this.logPanelTarget.style.display = "block"
    }
  }

  _copyWithFeedback(text, btn) {
    navigator.clipboard.writeText(text).then(() => {
      if (!btn) return
      const original = btn.textContent
      btn.textContent = "Copied!"
      setTimeout(() => { btn.textContent = original }, 1500)
    })
  }
}
