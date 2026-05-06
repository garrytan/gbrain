import { Controller } from "@hotwired/stimulus"

// Lazy-loads a Turbo Frame inside a <details> on first expansion.
//
// The element this controller is attached to is the <details>.
// `data-lazy-frame-src-value` is the URL Turbo will GET into the frame.
// `data-action="toggle->lazy-frame#load"` fires once when the user opens
// the details for the first time.
//
// Usage:
//   <details data-controller="lazy-frame"
//            data-lazy-frame-src-value="/admin/elections/1/races/2/body"
//            data-action="toggle->lazy-frame#load">
//     <summary>…</summary>
//     <turbo-frame id="…_body">Loading…</turbo-frame>
//   </details>
//
// The inner <turbo-frame>'s `id` doesn't need to match anything specific
// here — Turbo just needs the response to contain a frame with the same id.
export default class extends Controller {
  static values = { src: String }

  load() {
    if (this.loaded || !this.element.open) return
    const frame = this.element.querySelector("turbo-frame")
    if (!frame || !this.srcValue) return
    frame.setAttribute("src", this.srcValue)
    this.loaded = true
  }
}
