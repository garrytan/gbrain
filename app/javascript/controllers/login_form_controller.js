import { Controller } from "@hotwired/stimulus"

const ACCOUNT_CREATE_KEY = "gl_account_creates"
const MAX_CREATES_PER_DAY = 2
const ONE_DAY_MS = 24 * 60 * 60 * 1000

export default class extends Controller {
  static targets = [
    "emailStep", "passwordStep", "magicLinkStep",
    "emailField", "emailError", "continueBtn",
    "hiddenEmail", "displayEmail", "passwordField", "passwordForm",
    "magicLinkEmail"
  ]

  async checkEmail(event) {
    if (event.type === "keydown" && event.key !== "Enter") return

    const email = this.emailFieldTarget.value.trim()
    if (!email) {
      this.showError("Please enter your email address.")
      return
    }

    if (this.isAccountCreateRateLimited()) {
      this.showError("Too many sign-up attempts. Please try again later.")
      return
    }

    this.continueBtnTarget.disabled = true
    this.continueBtnTarget.textContent = "Checking..."
    this.hideError()

    try {
      const response = await fetch("/auth/check_email", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: JSON.stringify({ email_address: email })
      })

      if (response.status === 429) {
        this.showError("Too many requests. Please try again later.")
        return
      }

      const data = await response.json()

      if (data.method === "password") {
        this.showPasswordStep(email)
      } else {
        if (data.created) this.recordAccountCreate()
        this.showMagicLinkStep(email)
      }
    } catch {
      this.showError("Something went wrong. Please try again.")
    } finally {
      this.continueBtnTarget.disabled = false
      this.continueBtnTarget.textContent = "Continue"
    }
  }

  showPasswordStep(email) {
    this.emailStepTarget.classList.add("hidden")
    this.magicLinkStepTarget.classList.add("hidden")
    this.passwordStepTarget.classList.remove("hidden")

    this.hiddenEmailTarget.value = email
    this.displayEmailTarget.textContent = email
    this.passwordFieldTarget.focus()
  }

  showMagicLinkStep(email) {
    this.emailStepTarget.classList.add("hidden")
    this.passwordStepTarget.classList.add("hidden")
    this.magicLinkStepTarget.classList.remove("hidden")

    this.magicLinkEmailTarget.textContent = email
  }

  backToEmail() {
    this.passwordStepTarget.classList.add("hidden")
    this.magicLinkStepTarget.classList.add("hidden")
    this.emailStepTarget.classList.remove("hidden")

    this.emailFieldTarget.focus()
  }

  async sendMagicLink() {
    const email = this.hiddenEmailTarget.value

    try {
      await fetch("/auth/magic_link", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content
        },
        body: JSON.stringify({ email_address: email })
      })
    } catch {
      // Ignore errors — we show the confirmation regardless
    }

    this.showMagicLinkStep(email)
  }

  showError(message) {
    this.emailErrorTarget.textContent = message
    this.emailErrorTarget.classList.remove("hidden")
  }

  hideError() {
    this.emailErrorTarget.classList.add("hidden")
  }

  // localStorage rate limiting: max 2 account creates per browser per 24h
  isAccountCreateRateLimited() {
    if (window.location.hostname === "localhost") return false
    const recent = this.recentAccountCreates()
    return recent.length >= MAX_CREATES_PER_DAY
  }

  recordAccountCreate() {
    const recent = this.recentAccountCreates()
    recent.push(Date.now())
    try {
      localStorage.setItem(ACCOUNT_CREATE_KEY, JSON.stringify(recent))
    } catch { /* localStorage unavailable — skip */ }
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
