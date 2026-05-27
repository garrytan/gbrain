import { Controller } from "@hotwired/stimulus"

// Per-category ballot wizard: click-card-to-select, toggles expanded bio +
// video inline, updates radio-dot fill state.
export default class extends Controller {
  static targets = ["expanded", "radioDot"]

  connect() {
    this.refresh()
  }

  select(_event) {
    // Native radio toggles on click; small async to let DOM update first.
    requestAnimationFrame(() => this.refresh())
  }

  refresh() {
    const form = this.element
    form.querySelectorAll("label").forEach((label) => {
      const input = label.querySelector("input[type=radio]")
      if (!input) return
      const expanded = label.querySelector("[data-ballot-target=expanded]")
      const dot = label.querySelector("[data-ballot-target=radioDot]")
      if (input.checked) {
        expanded?.classList.remove("hidden")
        if (dot) {
          dot.classList.remove("border-fog-dark")
          dot.classList.add("border-bridge", "bg-bridge")
          if (!dot.querySelector(".dot-inner")) {
            const inner = document.createElement("div")
            inner.className = "dot-inner w-2 h-2 rounded-full bg-white mx-auto mt-[5px]"
            dot.appendChild(inner)
          }
        }
      } else {
        expanded?.classList.add("hidden")
        if (dot) {
          dot.classList.remove("border-bridge", "bg-bridge")
          dot.classList.add("border-fog-dark")
          const inner = dot.querySelector(".dot-inner")
          if (inner) inner.remove()
        }
      }
    })
  }

  // External photo URL 404'd — hide broken image, reveal initials fallback.
  photoErrored(event) {
    const img = event.target
    img.style.display = "none"
    const fallback = img.nextElementSibling
    if (fallback) {
      fallback.classList.remove("hidden")
      fallback.classList.add("flex")
    }
  }

  // Prevent "Learn more" link clicks from also selecting the card.
  stopPropagation(event) {
    event.stopPropagation()
  }
}
