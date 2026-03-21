import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["source", "button"]
  static values = { text: String }

  async copy(event) {
    const button = event?.currentTarget
    const successText = button?.dataset?.clipboardSuccessText || "Copied"

    // Support Stimulus text value, direct data attribute, or source target
    let text
    if (this.hasTextValue) {
      text = this.textValue
    } else if (button?.dataset?.clipboardText) {
      text = button.dataset.clipboardText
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
      if (this.hasSourceTarget) {
        this.sourceTarget.focus()
        this.sourceTarget.select()
        document.execCommand("copy")
      }
      this.showCopiedState(button, successText)
    }
  }

  showCopiedState(button, successText = "Copied") {
    const btn = button || (this.hasButtonTarget ? this.buttonTarget : this.element)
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
