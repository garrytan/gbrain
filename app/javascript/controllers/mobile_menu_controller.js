import { Controller } from "@hotwired/stimulus"

// Mobile menu controller specifically for the navbar
// Separate from sidebar_controller to avoid conflicts with chat/admin sidebars
export default class extends Controller {
  static targets = ["menu", "overlay", "toggleButton"]

  connect() {
    this.boundHandleKeydown = this.handleKeydown.bind(this)
    document.addEventListener("keydown", this.boundHandleKeydown)
  }

  disconnect() {
    document.removeEventListener("keydown", this.boundHandleKeydown)
  }

  toggle() {
    if (this.menuTarget.classList.contains("hidden")) {
      this.open()
    } else {
      this.close()
    }
  }

  open() {
    this.menuTarget.classList.remove("hidden")
    if (this.hasOverlayTarget) {
      this.overlayTarget.classList.remove("hidden")
    }
    document.body.style.overflow = "hidden"

    // Update aria-expanded
    if (this.hasToggleButtonTarget) {
      this.toggleButtonTarget.setAttribute("aria-expanded", "true")
    }

    // Focus the first focusable element in the menu
    const firstFocusable = this.menuTarget.querySelector("button, a, input")
    if (firstFocusable) firstFocusable.focus()

    // Trap focus within the menu
    this.trapFocus()
  }

  close() {
    this.menuTarget.classList.add("hidden")
    if (this.hasOverlayTarget) {
      this.overlayTarget.classList.add("hidden")
    }
    document.body.style.overflow = ""

    // Update aria-expanded and return focus
    if (this.hasToggleButtonTarget) {
      this.toggleButtonTarget.setAttribute("aria-expanded", "false")
      this.toggleButtonTarget.focus()
    }

    this.releaseFocus()
  }

  handleKeydown(event) {
    if (event.key === "Escape" && !this.menuTarget.classList.contains("hidden")) {
      this.close()
    }
  }

  trapFocus() {
    this.boundTrapKeydown = (event) => {
      if (event.key !== "Tab") return

      const focusableElements = this.menuTarget.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
      const first = focusableElements[0]
      const last = focusableElements[focusableElements.length - 1]

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener("keydown", this.boundTrapKeydown)
  }

  releaseFocus() {
    if (this.boundTrapKeydown) {
      document.removeEventListener("keydown", this.boundTrapKeydown)
    }
  }
}
