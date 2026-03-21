import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["tip"]

  toggle(event) {
    event.stopPropagation()
    const tip = this.tipTarget
    const showing = tip.style.display === "none"
    tip.style.display = showing ? "block" : "none"
    if (showing) this.reposition(tip)
  }

  reposition(tip) {
    // Reset to default left-aligned positioning
    tip.style.left = "0"
    tip.style.right = ""
    tip.style.transform = "none"

    const rect = tip.getBoundingClientRect()
    const overflow = rect.right - window.innerWidth + 8
    if (overflow > 0) {
      // Anchor to the right instead
      tip.style.left = ""
      tip.style.right = "0"
    }
  }

  hide(event) {
    if (!this.element.contains(event.target)) {
      this.tipTarget.style.display = "none"
    }
  }

  connect() {
    this._outsideClick = this.hide.bind(this)
    document.addEventListener("click", this._outsideClick)
  }

  disconnect() {
    document.removeEventListener("click", this._outsideClick)
  }
}
