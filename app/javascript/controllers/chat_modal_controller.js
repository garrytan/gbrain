import { Controller } from "@hotwired/stimulus"

// Full-screen modal behavior for chat signup on mobile
export default class extends Controller {
  static targets = ["overlay", "content", "closeBtn"]

  connect() {
    this.expanded = false
  }

  expand(event) {
    // Only expand on mobile (< 640px)
    if (window.innerWidth >= 640) return

    // Don't expand if clicking on form elements
    if (event.target.closest('input, button, a')) return

    if (this.expanded) return

    this.expanded = true

    // Make overlay fixed and full screen
    this.overlayTarget.classList.remove('absolute', 'rounded-xl')
    this.overlayTarget.classList.add('fixed', 'inset-0', 'z-[100]')
    this.overlayTarget.style.borderRadius = '0'

    // Expand content to fill screen
    this.contentTarget.classList.remove('max-w-sm', 'mx-4', 'rounded-xl')
    this.contentTarget.classList.add('max-w-none', 'mx-0', 'rounded-none', 'h-full', 'flex', 'flex-col', 'justify-center')

    // Show close button
    this.closeBtnTarget.classList.remove('hidden')
    this.closeBtnTarget.classList.add('flex')

    // Prevent body scroll
    document.body.style.overflow = 'hidden'
  }

  close(event) {
    event.stopPropagation()

    if (!this.expanded) return

    this.expanded = false

    // Restore overlay to relative position
    this.overlayTarget.classList.add('absolute', 'rounded-xl')
    this.overlayTarget.classList.remove('fixed', 'inset-0', 'z-[100]')
    this.overlayTarget.style.borderRadius = ''

    // Restore content styling
    this.contentTarget.classList.add('max-w-sm', 'mx-4', 'rounded-xl')
    this.contentTarget.classList.remove('max-w-none', 'mx-0', 'rounded-none', 'h-full', 'flex', 'flex-col', 'justify-center')

    // Hide close button
    this.closeBtnTarget.classList.add('hidden')
    this.closeBtnTarget.classList.remove('flex')

    // Restore body scroll
    document.body.style.overflow = ''
  }
}
