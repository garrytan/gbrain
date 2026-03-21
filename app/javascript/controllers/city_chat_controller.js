import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["messages", "input"]
  static values = { pollUrl: String }

  connect() {
    this.lastId = this.#lastMessageId()
    this.#startPolling()
  }

  disconnect() {
    this.#stopPolling()
  }

  clearInput() {
    if (this.hasInputTarget) {
      this.inputTarget.value = ""
      this.inputTarget.focus()
    }
  }

  submitOnEnter(event) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      event.target.closest("form").requestSubmit()
    }
  }

  // Private

  #startPolling() {
    this.pollTimer = setInterval(() => this.#poll(), 3000)
  }

  #stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer)
  }

  async #poll() {
    if (!this.pollUrlValue) return

    try {
      const url = `${this.pollUrlValue}?since=${this.lastId}`
      const response = await fetch(url, { headers: { "Accept": "text/html" } })
      if (!response.ok) return

      const html = await response.text()
      if (html.trim().length === 0) return

      this.messagesTarget.insertAdjacentHTML("beforeend", html)
      this.lastId = this.#lastMessageId()
      this.messagesTarget.scrollTop = this.messagesTarget.scrollHeight
    } catch (e) {
      // Silently ignore poll errors
    }
  }

  #lastMessageId() {
    const msgs = this.messagesTarget.querySelectorAll("[data-message-id]")
    if (msgs.length === 0) return 0
    return parseInt(msgs[msgs.length - 1].dataset.messageId) || 0
  }
}
