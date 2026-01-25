import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["signupModal"]
  static values = {
    needsPassword: { type: Boolean, default: false }
  }

  connect() {
    // Set up signup form handler
    const signupForm = document.getElementById('complete-signup-form')
    if (signupForm) {
      signupForm.addEventListener('submit', this.handleSignupSubmit.bind(this))
    }
  }

  async handleSignupSubmit(event) {
    event.preventDefault()

    const form = event.target
    const formData = new FormData(form)
    const errorDiv = document.getElementById('complete-signup-error')
    const submitButton = form.querySelector('input[type="submit"]')

    // Disable button while submitting
    submitButton.disabled = true
    submitButton.value = 'Creating...'
    errorDiv.classList.add('hidden')

    try {
      const response = await fetch(form.action, {
        method: 'POST',
        body: formData,
        headers: {
          'Accept': 'application/json',
          'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]').content
        }
      })

      const data = await response.json()

      if (response.ok) {
        // Success - redirect to full chat experience
        // Any pending message is preserved in sessionStorage and will be sent on load
        window.location.href = data.redirect_url
      } else {
        // Show error
        errorDiv.textContent = data.error
        errorDiv.classList.remove('hidden')
        submitButton.disabled = false
        submitButton.value = 'Create Account'
      }
    } catch (error) {
      errorDiv.textContent = 'Something went wrong. Please try again.'
      errorDiv.classList.remove('hidden')
      submitButton.disabled = false
      submitButton.value = 'Create Account'
    }
  }
}
