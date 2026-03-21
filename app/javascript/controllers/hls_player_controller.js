import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static values = { url: String }

  async connect() {
    if (!this.urlValue) return

    if (this.element.canPlayType("application/vnd.apple.mpegurl")) {
      // Native HLS support (Safari)
      this.element.src = this.urlValue
    } else {
      // Use HLS.js for other browsers
      const { default: Hls } = await import("hls.js")
      if (Hls.isSupported()) {
        this.hls = new Hls()
        this.hls.loadSource(this.urlValue)
        this.hls.attachMedia(this.element)
      }
    }
  }

  disconnect() {
    if (this.hls) {
      this.hls.destroy()
      this.hls = null
    }
  }
}
