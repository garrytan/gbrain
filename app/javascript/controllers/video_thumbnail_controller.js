import { Controller } from "@hotwired/stimulus"

// Stimulus controller to launch the VideoThumbnailSelector React modal
// Usage:
//   <button data-controller="video-thumbnail"
//           data-video-thumbnail-url-value="https://cdn.example.com/video.mp4"
//           data-video-thumbnail-id-value="123">
//     Set thumbnail
//   </button>

export default class extends Controller {
  static values = {
    url: String,
    id: Number
  }

  connect() {
    this.element.addEventListener("click", this.open.bind(this))
  }

  disconnect() {
    this.element.removeEventListener("click", this.open.bind(this))
  }

  open(event) {
    event.preventDefault()
    event.stopPropagation()

    if (!this.urlValue || !this.idValue) {
      console.error("VideoThumbnailController: missing url or id value")
      return
    }

    // Call the function exposed on window by the React bundle
    if (typeof window.openVideoThumbnailSelector === "function") {
      window.openVideoThumbnailSelector(this.urlValue, this.idValue)
    } else {
      console.error("VideoThumbnailController: openVideoThumbnailSelector not found. Make sure VideoThumbnailSelector.js is loaded.")
    }
  }
}
