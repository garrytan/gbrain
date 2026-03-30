// Periodically reloads a Turbo Frame by fetching fresh content.
// Usage: data-controller="auto-refresh"
//        data-auto-refresh-interval-value="10000"
//        data-auto-refresh-url-value="/admin/background_runs"
//
// Attach to a <turbo-frame>. Does NOT set src on initial load
// to avoid double-fetching server-rendered content.
// Pauses when tab is hidden (document.hidden) to avoid wasted requests.

import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = {
    interval: { type: Number, default: 10000 },
    url: String
  }

  connect() {
    this.timer = setInterval(() => {
      if (!document.hidden) {
        const url = this.urlValue || window.location.href
        if (this.element.src) {
          this.element.reload()
        } else {
          this.element.src = url
        }
      }
    }, this.intervalValue)
  }

  disconnect() {
    clearInterval(this.timer)
  }
}
