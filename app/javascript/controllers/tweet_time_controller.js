import { Controller } from "@hotwired/stimulus"

// Converts <time datetime="ISO"> to local time display: "4:23 PM · Feb 24, 2026"
// Falls back to server-rendered date string if JS fails or datetime is missing.
export default class extends Controller {
  connect() {
    const iso = this.element.dateTime
    if (!iso) return

    const date = new Date(iso)
    if (isNaN(date.getTime())) return

    const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    const dateStr = date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
    this.element.textContent = `${time} \u00B7 ${dateStr}`
  }
}
