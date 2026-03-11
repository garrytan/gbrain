import { Controller } from "@hotwired/stimulus"

// Opens a full-screen lightbox overlay when a tweet media image is clicked.
// Shows a loading spinner while the full-res image downloads.
// Closes on ESC, clicking the background, or clicking the X button.
// Locks body scroll while open. Auto-closes after 10s if image fails to load.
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

    // Loading spinner (shown until image loads)
    const spinner = document.createElement("div")
    spinner.className = "tweet-lightbox-spinner"
    this.overlay.appendChild(spinner)

    // Image (hidden until loaded)
    const img = document.createElement("img")
    img.style.display = "none"
    img.alt = ""
    img.addEventListener("click", (e) => e.stopPropagation())
    img.addEventListener("load", () => {
      spinner.remove()
      img.style.display = ""
      this._clearTimeout()
    })
    img.addEventListener("error", () => {
      this._clearTimeout()
      this.close()
    })
    // Set src AFTER attaching onload/onerror to handle cached images
    img.src = src
    this.overlay.appendChild(img)

    // Timeout: close if image doesn't load within 10 seconds
    this._loadTimeout = setTimeout(() => this.close(), 10000)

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
    this._clearTimeout()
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

  _clearTimeout() {
    if (this._loadTimeout) {
      clearTimeout(this._loadTimeout)
      this._loadTimeout = null
    }
  }

  disconnect() {
    this.close()
  }
}
