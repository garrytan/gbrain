import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["source", "button"]

  async copy() {
    const source = this.sourceTarget
    if (!source) return

    const text = source.value || source.textContent || ""
    if (!text) return

    try {
      await navigator.clipboard.writeText(text)
      this.showCopiedState()
    } catch (e) {
      source.focus()
      source.select()
      document.execCommand("copy")
      this.showCopiedState()
    }
  }

  showCopiedState() {
    const button = this.buttonTarget
    if (!button) return

    const original = button.textContent
    button.textContent = "Copied"
    button.disabled = true
    setTimeout(() => {
      button.textContent = original
      button.disabled = false
    }, 1200)
  }
}
