import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = { label: String }

  submit(event) {
    event.preventDefault()
    const form = this.element
    const btn = form.querySelector('button[type="submit"], input[type="submit"]')
    if (btn) { btn.disabled = true; btn.style.opacity = '0.5' }
    const token = form.querySelector('input[name="authenticity_token"]')?.value

    fetch(form.action, {
      method: form.method || "POST",
      headers: {
        "X-CSRF-Token": token,
        "Accept": "application/json"
      },
      body: new FormData(form)
    }).then(response => {
      if (response.ok) {
        this.showFlash(this.labelValue || "Pin updated")
      } else {
        this.showFlash("Something went wrong", true)
      }
    }).catch(() => {
      this.showFlash("Something went wrong", true)
    }).finally(() => {
      if (btn) { btn.disabled = false; btn.style.opacity = '' }
    })
  }

  showFlash(message, isError = false) {
    // Remove any existing pin flash
    document.querySelector("[data-pin-flash]")?.remove()

    const flash = document.createElement("div")
    flash.setAttribute("data-pin-flash", "")
    flash.className = "fixed top-4 left-1/2 -translate-x-1/2 z-[200] animate-bounce-in"
    flash.innerHTML = `
      <div class="flex items-center gap-3 px-4 py-2.5 rounded-lg shadow-lg text-sm font-medium ${isError ? 'bg-red-600 text-white' : 'bg-earth-dark text-white'}">
        <span>${message}</span>
        <a href="#" onclick="location.reload(); return false" class="underline hover:no-underline font-semibold">Reload</a>
        <button onclick="this.closest('[data-pin-flash]').remove()" class="ml-1 hover:bg-white/20 rounded-full p-0.5">
          <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
          </svg>
        </button>
      </div>
    `
    document.body.appendChild(flash)
  }
}
