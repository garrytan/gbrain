import { Controller } from "@hotwired/stimulus"

// Handles the "Move member between groups" dialog in the YSM admin.
//
// Flow:
//   1. Admin clicks "Move" → open() sets context, shows dialog, fires fetchSuggestions()
//   2. Haiku returns suggestions → renderSuggestions() shows clickable cards
//   3. Admin clicks a card OR selects from dropdown → submitMove() builds hidden form + submits
//
// The manual dropdown section is always visible so the admin isn't blocked by LLM loading.
//
export default class extends Controller {
  static targets = ["dialog", "suggestionsContainer", "spinner", "errorMsg", "manualSelect", "moveBtn", "moveName", "currentGroup"]
  static values = {
    suggestUrl: String,
    moveUrl: String
  }

  open(event) {
    const { userId, sourceGroupId, memberName, sourceGroupName } = event.params
    this.currentUserId = userId
    this.currentSourceGroupId = sourceGroupId
    this.currentMemberName = memberName

    // Set the member name and current group in the dialog
    this.moveNameTargets.forEach(el => { el.textContent = memberName })
    if (this.hasCurrentGroupTarget) {
      this.currentGroupTarget.textContent = sourceGroupName
    }

    // Reset state
    this.suggestionsContainerTarget.innerHTML = ""
    this.suggestionsContainerTarget.style.display = "none"
    if (this.hasErrorMsgTarget) {
      this.errorMsgTarget.style.display = "none"
      this.errorMsgTarget.textContent = ""
    }
    this.spinnerTarget.style.display = "flex"

    // Enable manual section — hide source group from dropdown
    this.manualSelectTarget.value = ""
    this.moveBtnTarget.disabled = true
    this.moveBtnTarget.textContent = `Move ${memberName}`
    Array.from(this.manualSelectTarget.options).forEach(opt => {
      opt.hidden = (opt.value === String(this.currentSourceGroupId))
    })

    this.dialogTarget.showModal()
    this.fetchSuggestions()
  }

  close() {
    this.dialogTarget.close()
  }

  async fetchSuggestions() {
    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
    try {
      const res = await fetch(this.suggestUrlValue, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-CSRF-Token": csrfToken
        },
        body: JSON.stringify({
          user_id: this.currentUserId,
          source_group_id: this.currentSourceGroupId
        })
      })
      const data = await res.json()

      this.spinnerTarget.style.display = "none"

      if (!res.ok || data.error) {
        this.showError(data.error || "Failed to load suggestions")
        return
      }

      if (data.suggestions && data.suggestions.length > 0) {
        this.renderSuggestions(data.suggestions)
      } else {
        this.showError("No suggestions available. Use the dropdown below.")
      }
    } catch (e) {
      this.spinnerTarget.style.display = "none"
      this.showError("Network error: " + e.message)
    }
  }

  renderSuggestions(suggestions) {
    this.suggestionsContainerTarget.innerHTML = ""
    suggestions.forEach(s => {
      const card = document.createElement("div")
      card.style.cssText = "padding: 10px 12px; border: 1px solid var(--fog-dark, #C9C5C0); border-radius: 6px; margin-bottom: 8px; cursor: pointer; transition: border-color 0.15s, background 0.15s;"
      card.innerHTML = `
        <div style="font-size: 13px; font-weight: 600; color: var(--earth, #3C3836);">${this.escapeHtml(s.group_name)}</div>
        <div style="font-size: 12px; color: var(--hills, #7A7570); margin-top: 4px; line-height: 1.4;">${this.escapeHtml(s.reason)}</div>
      `
      card.addEventListener("mouseenter", () => { card.style.borderColor = "var(--bridge, #B04A32)"; card.style.background = "var(--fog-light, #F5F3F0)" })
      card.addEventListener("mouseleave", () => { card.style.borderColor = "var(--fog-dark, #C9C5C0)"; card.style.background = "" })
      card.addEventListener("click", () => this.submitMove(s.group_id, card))
      this.suggestionsContainerTarget.appendChild(card)
    })
    this.suggestionsContainerTarget.style.display = "block"
  }

  onManualSelect() {
    const groupId = this.manualSelectTarget.value
    this.moveBtnTarget.disabled = !groupId
    if (groupId) {
      const option = this.manualSelectTarget.selectedOptions[0]
      this.moveBtnTarget.textContent = `Move ${this.currentMemberName} to ${option.text}`
    } else {
      this.moveBtnTarget.textContent = `Move ${this.currentMemberName}`
    }
  }

  manualMove() {
    const groupId = this.manualSelectTarget.value
    if (!groupId) return
    this.submitMove(groupId, this.moveBtnTarget)
  }

  submitMove(targetGroupId, triggerElement) {
    // Disable all interactive elements to prevent double-submission
    this.moveBtnTarget.disabled = true
    this.manualSelectTarget.disabled = true
    if (triggerElement) {
      triggerElement.style.opacity = "0.5"
      triggerElement.style.pointerEvents = "none"
    }
    this.moveBtnTarget.textContent = "Moving..."

    // Disable all suggestion cards
    if (this.hasSuggestionsContainerTarget) {
      this.suggestionsContainerTarget.querySelectorAll("div[style*='cursor: pointer']").forEach(card => {
        card.style.opacity = "0.5"
        card.style.pointerEvents = "none"
      })
    }

    // Build and submit hidden form (same pattern as button_to)
    const form = document.createElement("form")
    form.method = "POST"
    form.action = this.moveUrlValue
    form.style.display = "none"

    const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content
    const fields = {
      authenticity_token: csrfToken,
      user_id: this.currentUserId,
      source_group_id: this.currentSourceGroupId,
      target_group_id: targetGroupId
    }

    Object.entries(fields).forEach(([name, value]) => {
      const input = document.createElement("input")
      input.type = "hidden"
      input.name = name
      input.value = value
      form.appendChild(input)
    })

    document.body.appendChild(form)
    form.submit()
  }

  showError(msg) {
    if (this.hasErrorMsgTarget) {
      this.errorMsgTarget.textContent = msg
      this.errorMsgTarget.style.display = "block"
    }
  }

  escapeHtml(text) {
    const div = document.createElement("div")
    div.textContent = text
    return div.innerHTML
  }
}
