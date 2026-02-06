import { Controller } from "@hotwired/stimulus"

// Reusable sidebar controller for mobile menus
// Used by: main nav, chat sidebar, admin sidebar
export default class extends Controller {
  static targets = ["menu", "overlay"]

  connect() {
    // Close menu on escape key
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
    // Ensure flex layout on mobile
    this.menuTarget.classList.add("flex", "flex-col")
    if (this.hasOverlayTarget) {
      this.overlayTarget.classList.remove("hidden")
    }
    // Prevent body scroll when menu is open
    document.body.style.overflow = "hidden"
  }

  close() {
    this.menuTarget.classList.add("hidden")
    // Remove flex classes on mobile close (md:flex md:flex-col handles desktop)
    this.menuTarget.classList.remove("flex", "flex-col")
    if (this.hasOverlayTarget) {
      this.overlayTarget.classList.add("hidden")
    }
    document.body.style.overflow = ""
  }

  handleKeydown(event) {
    if (event.key === "Escape" && !this.menuTarget.classList.contains("hidden")) {
      this.close()
    }
  }

  // Close when clicking outside (for dropdown style menus)
  clickOutside(event) {
    if (!this.menuTarget.contains(event.target) && !event.target.closest('[data-action*="sidebar#toggle"]')) {
      this.close()
    }
  }
}
