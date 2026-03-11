import { Controller } from "@hotwired/stimulus"

// Opens a full-screen lightbox overlay when a tweet media image is clicked.
// Closes on ESC, clicking the background, or clicking the X button.
// Locks body scroll while open.
export default class extends Controller {
  open(event) {
    this.close()
    event.preventDefault()
    event.stopPropagation()

    const src = event.params.src || event.currentTarget.src
    if (!src) return

    // Create overlay
    this.overlay = document.createElement("div")
    this.overlay.className = "tweet-lightbox-overlay"
    this.overlay.addEventListener("click", (e) => {
      if (e.target === this.overlay) this.close()
    })

    // Close button
    const closeBtn = document.createElement("button")
    closeBtn.className = "tweet-lightbox-close"
    closeBtn.innerHTML = "&#10005;"
    closeBtn.addEventListener("click", () => this.close())
    this.overlay.appendChild(closeBtn)

    // Image
    const img = document.createElement("img")
    img.src = src
    img.alt = ""
    img.addEventListener("click", (e) => e.stopPropagation())
    this.overlay.appendChild(img)

    // Lock scroll and show
    this.previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    document.body.appendChild(this.overlay)

    // ESC handler
    this._escHandler = (e) => {
      if (e.key === "Escape") this.close()
    }
    document.addEventListener("keydown", this._escHandler)
  }

  close() {
    if (this.overlay) {
      this.overlay.remove()
      this.overlay = null
    }
    document.body.style.overflow = this.previousOverflow || ""
    if (this._escHandler) {
      document.removeEventListener("keydown", this._escHandler)
      this._escHandler = null
    }
  }

  disconnect() {
    this.close()
  }
}
