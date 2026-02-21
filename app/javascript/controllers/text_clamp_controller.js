import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["text", "toggle"]
  static values = { lines: { type: Number, default: 8 } }

  connect() {
    requestAnimationFrame(() => {
      if (this.textTarget.scrollHeight > this.textTarget.clientHeight) {
        this.toggleTarget.classList.remove("hidden")
      }
    })
  }

  toggle() {
    const clampClass = `line-clamp-[${this.linesValue}]`
    if (this.textTarget.classList.contains(clampClass)) {
      this.textTarget.classList.remove(clampClass)
      this.toggleTarget.textContent = "Show less"
    } else {
      this.textTarget.classList.add(clampClass)
      this.toggleTarget.textContent = "Read more"
    }
  }
}
