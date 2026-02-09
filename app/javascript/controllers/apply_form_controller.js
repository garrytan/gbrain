import { Controller } from "@hotwired/stimulus"

const ACCOUNT_CREATE_KEY = "gl_account_creates"
const MAX_CREATES_PER_DAY = 2
const ONE_DAY_MS = 24 * 60 * 60 * 1000

export default class extends Controller {
  static targets = ["error"]

  submit(event) {
    const recent = this.recentAccountCreates()
    if (recent.length >= MAX_CREATES_PER_DAY) {
      event.preventDefault()
      if (this.hasErrorTarget) {
        this.errorTarget.textContent = "Too many sign-up attempts. Please try again later."
        this.errorTarget.classList.remove("hidden")
      }
    }
  }

  recentAccountCreates() {
    try {
      const raw = localStorage.getItem(ACCOUNT_CREATE_KEY)
      if (!raw) return []
      const timestamps = JSON.parse(raw)
      const cutoff = Date.now() - ONE_DAY_MS
      return timestamps.filter(ts => ts > cutoff)
    } catch {
      return []
    }
  }
}
