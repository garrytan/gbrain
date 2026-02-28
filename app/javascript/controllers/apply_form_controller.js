import { Controller } from "@hotwired/stimulus"

const ACCOUNT_CREATE_KEY = "gl_account_creates"
const MAX_CREATES_PER_DAY = 2
const ONE_DAY_MS = 24 * 60 * 60 * 1000

export default class extends Controller {
  static targets = ["error", "tosCheckbox", "oauthLink", "emailButton", "emailForm", "hiddenTos", "submitButton", "nameInput"]

  connect() {
    if (this.hasOauthLinkTarget) {
      this.oauthHref = this.oauthLinkTarget.href
      this.oauthLinkTarget.removeAttribute("href")
    }
  }

  toggleTos() {
    const checked = this.tosCheckboxTarget.checked

    // Gate OAuth link
    if (this.hasOauthLinkTarget) {
      if (checked) {
        this.oauthLinkTarget.href = this.oauthHref
        this.oauthLinkTarget.classList.remove("opacity-50", "pointer-events-none")
      } else {
        this.oauthLinkTarget.removeAttribute("href")
        this.oauthLinkTarget.classList.add("opacity-50", "pointer-events-none")
      }
    }

    // Gate email button
    if (this.hasEmailButtonTarget) {
      if (checked) {
        this.emailButtonTarget.classList.remove("opacity-50", "pointer-events-none")
      } else {
        this.emailButtonTarget.classList.add("opacity-50", "pointer-events-none")
      }
    }

    // Gate submit button (when email form is already expanded)
    if (this.hasSubmitButtonTarget) {
      if (checked) {
        this.submitButtonTarget.classList.remove("opacity-50", "pointer-events-none")
      } else {
        this.submitButtonTarget.classList.add("opacity-50", "pointer-events-none")
      }
    }

    // Sync hidden TOS field
    if (this.hasHiddenTosTarget) {
      this.hiddenTosTarget.value = checked ? "1" : ""
    }
  }

  showEmailForm() {
    if (this.hasEmailButtonTarget) {
      this.emailButtonTarget.classList.add("hidden")
    }
    if (this.hasEmailFormTarget) {
      this.emailFormTarget.classList.remove("hidden")
    }
    if (this.hasNameInputTarget) {
      this.nameInputTarget.focus()
    }
  }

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
