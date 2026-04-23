import { Controller } from "@hotwired/stimulus"
import autosize from "autosize"

// Auto-resize textarea to fit content
// Usage: <textarea data-controller="autoresize">
export default class extends Controller {
  connect() {
    autosize(this.element)
    // Force update after layout settles — editor flex layout may not be ready on connect
    setTimeout(() => {
      requestAnimationFrame(() => autosize.update(this.element))
    }, 100)
    // Morph resets attributes to server HTML. The server doesn't know our
    // computed height, so it would strip the inline style and collapse the
    // textarea — which in turn clamps window scroll to a shorter doc.
    // Veto style mutations on this element and re-run autosize after morph.
    this.onBeforeMorphAttribute = (event) => {
      if (event.target === this.element && event.detail?.attributeName === "style") {
        event.preventDefault()
      }
    }
    this.onMorph = () => autosize.update(this.element)
    document.addEventListener("turbo:before-morph-attribute", this.onBeforeMorphAttribute)
    document.addEventListener("turbo:morph", this.onMorph)
    document.addEventListener("turbo:render", this.onMorph)
  }

  disconnect() {
    autosize.destroy(this.element)
    document.removeEventListener("turbo:before-morph-attribute", this.onBeforeMorphAttribute)
    document.removeEventListener("turbo:morph", this.onMorph)
    document.removeEventListener("turbo:render", this.onMorph)
  }
}
