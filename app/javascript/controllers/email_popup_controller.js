import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["popup", "form", "emailInput", "successContent"]
  static values = {
    authenticated: Boolean,
    scrollThreshold: { type: Number, default: 30 },
    timeThreshold: { type: Number, default: 30000 },
    dismissDays: { type: Number, default: 1 }
  }

  connect() {
    // Skip if authenticated
    if (this.authenticatedValue) return

    // Skip if already subscribed
    if (localStorage.getItem('email_subscribed') === 'true') return

    // Skip if dismissed recently
    const dismissedAt = localStorage.getItem('email_popup_dismissed_at')
    if (dismissedAt) {
      const dismissedDate = new Date(parseInt(dismissedAt, 10))
      const daysSinceDismiss = (Date.now() - dismissedDate) / (1000 * 60 * 60 * 24)
      if (daysSinceDismiss < this.dismissDaysValue) return
    }

    this.triggered = false
    this.setupTriggers()
  }

  setupTriggers() {
    // Time trigger
    this.timeoutId = setTimeout(() => this.showPopup(), this.timeThresholdValue)

    // Scroll trigger
    this.scrollHandler = this.checkScroll.bind(this)
    window.addEventListener('scroll', this.scrollHandler, { passive: true })
  }

  checkScroll() {
    if (this.triggered) return

    const scrollPercent = (window.scrollY / (document.documentElement.scrollHeight - window.innerHeight)) * 100
    if (scrollPercent >= this.scrollThresholdValue) {
      this.showPopup()
    }
  }

  showPopup() {
    if (this.triggered) return
    this.triggered = true

    // Cleanup triggers
    if (this.timeoutId) clearTimeout(this.timeoutId)
    if (this.scrollHandler) window.removeEventListener('scroll', this.scrollHandler)

    // Show popup with animation
    if (this.hasPopupTarget) {
      this.popupTarget.classList.remove('translate-y-full', 'opacity-0')

      // Add padding to body to extend viewport by popup height
      const popupHeight = this.popupTarget.offsetHeight
      document.body.style.paddingBottom = `${popupHeight}px`
    }
  }

  dismiss() {
    // Save dismissal timestamp
    localStorage.setItem('email_popup_dismissed_at', Date.now().toString())

    // Remove body padding
    document.body.style.paddingBottom = ''

    // Hide with animation
    if (this.hasPopupTarget) {
      this.popupTarget.classList.add('translate-y-full', 'opacity-0')
      setTimeout(() => this.popupTarget.remove(), 300)
    }
  }

  disconnect() {
    if (this.timeoutId) clearTimeout(this.timeoutId)
    if (this.scrollHandler) window.removeEventListener('scroll', this.scrollHandler)
    document.body.style.paddingBottom = ''
  }
}
