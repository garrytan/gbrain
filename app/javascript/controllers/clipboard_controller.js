import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["source", "button"]

  async copy(event) {
    // Support data-clipboard-text on the button itself (no sourceTarget needed)
    const button = event?.currentTarget
    const directText = button?.dataset?.clipboardText
    const successText = button?.dataset?.clipboardSuccessText || "Copied"

    let text
    if (directText) {
      text = directText
    } else {
      const source = this.sourceTarget
      if (!source) return
      text = source.value || source.textContent || ""
    }
    if (!text) return

    try {
      await navigator.clipboard.writeText(text)
      this.showCopiedState(button, successText)
    } catch (e) {
      if (!directText) {
        const source = this.sourceTarget
        source.focus()
        source.select()
        document.execCommand("copy")
      }
      this.showCopiedState(button, successText)
    }
  }

  showCopiedState(button, successText = "Copied") {
    const btn = button || this.buttonTarget
    if (!btn) return

    const original = btn.textContent
    btn.textContent = successText
    btn.disabled = true
    setTimeout(() => {
      btn.textContent = original
      btn.disabled = false
    }, 1200)
  }
}
