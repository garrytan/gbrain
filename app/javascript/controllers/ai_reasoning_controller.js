import { Controller } from "@hotwired/stimulus"

// ─────────────────────────────────────────────────────────────────────
// AI Reasoning Injector
//
// Injects AI-generated endorsement reasoning into the GL reasoning textarea
// on the admin race card. Uses data values so the reasoning text is escaped
// once by Rails ERB and never interpolated into an onclick string.
//
// Usage in ERB:
//   <div data-controller="ai-reasoning">
//     <button data-action="click->ai-reasoning#inject"
//             data-ai-reasoning-target="button"
//             data-ai-reasoning-reasoning-value="<%= ai_text %>"
//             data-ai-reasoning-target-id-value="gl_reasoning_<%= race.id %>">
//       Inject into reasoning
//     </button>
//   </div>
// ─────────────────────────────────────────────────────────────────────
export default class extends Controller {
  static values = { reasoning: String, targetId: String }
  static targets = ["button"]

  inject(event) {
    event.preventDefault()
    const textarea = document.getElementById(this.targetIdValue)
    if (!textarea) return

    textarea.value = this.reasoningValue
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
    textarea.focus()

    if (this.hasButtonTarget) {
      this.buttonTarget.textContent = "Injected"
      this.buttonTarget.disabled = true
      this.buttonTarget.style.opacity = "0.6"
    }
  }
}
