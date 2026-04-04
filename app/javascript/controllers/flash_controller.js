import { Controller } from "@hotwired/stimulus"

// Displays flash messages stored in sessionStorage (used after page reloads)
export default class extends Controller {
  connect() {
    const notice = sessionStorage.getItem("flash_notice")
    if (notice) {
      sessionStorage.removeItem("flash_notice")
      this.showFlash(notice)
    }
  }

  showFlash(message) {
    // Create flash element
    const flash = document.createElement("div")
    flash.className = "fixed top-4 right-4 z-[100] bg-white border border-fog-dark rounded-lg shadow-lg px-4 py-3 max-w-sm animate-bounce-in"
    flash.setAttribute("role", "alert")
    flash.setAttribute("aria-live", "assertive")
    flash.setAttribute("aria-atomic", "true")
    flash.innerHTML = `
      <div class="flex items-center gap-3">
        <span class="text-sm text-earth-dark">${message}</span>
        <button type="button" class="text-hills hover:text-earth-dark" aria-label="Dismiss" onclick="this.parentElement.parentElement.remove()">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
          </svg>
        </button>
      </div>
    `
    document.body.appendChild(flash)

    // Auto-remove after 4 seconds
    setTimeout(() => {
      flash.style.opacity = "0"
      flash.style.transition = "opacity 0.3s"
      setTimeout(() => flash.remove(), 300)
    }, 4000)
  }
}
