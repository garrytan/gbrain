// Coordinates the email builder shell:
//   - keyboard shortcut help overlay (?)
//   - generate confirmation modal when recipient count exceeds threshold
//   - global ⌘G / Ctrl+G shortcut
//
// Targets:
//   generateButton, generateForm, savedIndicator
import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["generateButton", "generateForm", "savedIndicator"]
  static values = { confirmThreshold: { type: Number, default: 50 } }

  connect() {
    this.boundKeydown = this.handleKeydown.bind(this)
    document.addEventListener("keydown", this.boundKeydown)
  }

  disconnect() {
    document.removeEventListener("keydown", this.boundKeydown)
  }

  handleKeydown(event) {
    const meta = event.metaKey || event.ctrlKey

    if (event.key === "?" && !this.isInTextField(event.target)) {
      event.preventDefault()
      this.toggleHelp()
      return
    }

    if (meta && (event.key === "g" || event.key === "G")) {
      event.preventDefault()
      this.triggerGenerate()
      return
    }
  }

  isInTextField(el) {
    if (!el) return false
    const tag = (el.tagName || "").toLowerCase()
    return tag === "input" || tag === "textarea" || el.isContentEditable
  }

  toggleHelp() {
    let overlay = document.getElementById("email-builder-help-overlay")
    if (overlay) {
      overlay.remove()
      return
    }
    overlay = document.createElement("div")
    overlay.id = "email-builder-help-overlay"
    overlay.style.cssText = "position: fixed; bottom: 24px; right: 24px; background: white; border: 1px solid #6B6355; padding: 16px 20px; border-radius: 2px; box-shadow: 0 4px 16px rgba(0,0,0,0.12); z-index: 100; font-size: 13px; color: #2F2C27; max-width: 320px;"
    overlay.innerHTML = `
      <div style="font-weight: 600; margin-bottom: 8px;">Keyboard shortcuts</div>
      <div><kbd>?</kbd> — show this help</div>
      <div><kbd>⌘G</kbd> — generate</div>
      <div><kbd>⌘⇧↑</kbd> / <kbd>⌘⇧↓</kbd> — reorder focused block</div>
      <div><kbd>⌘⌫</kbd> — delete focused block</div>
      <div style="margin-top: 8px; font-size: 12px; color: #6B6355;">Press <kbd>?</kbd> again to close.</div>
    `
    document.body.appendChild(overlay)
  }

  triggerGenerate() {
    if (!this.hasGenerateButtonTarget) return
    this.generateButtonTarget.click()
  }

  // Form submit handler — interrupts to confirm above threshold.
  confirmGenerate(event) {
    const threshold = this.confirmThresholdValue
    const meta = document.querySelector(".email-builder__preview-meta")
    const text = meta ? meta.textContent : ""
    const match = text.match(/(\d+)\s+recipient/)
    const count = match ? parseInt(match[1], 10) : 0
    if (count > threshold) {
      const cost = (count * 0.03).toFixed(2)
      const ok = confirm(`Generate emails for ${count} recipients?\n\nEstimated cost: $${cost}`)
      if (!ok) {
        event.preventDefault()
      }
    }
  }
}
