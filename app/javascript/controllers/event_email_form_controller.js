import { Controller } from "@hotwired/stimulus"

// Drives the event email modal form: event select updates form action +
// gates invite-type email options; email-type select toggles audience,
// special instructions, limit, and static content fields.
//
// Replaces the inline <script> block that previously did this with
// getElementById + addEventListener.
export default class extends Controller {
  static targets = [
    "eventSelect", "emailTypeSelect", "generateBtn",
    "inviteGateNote", "audienceSelector", "specialInstructions",
    "limitToggle", "staticContentFields"
  ]

  connect() {
    this.updateEmailType()
  }

  eventChanged() {
    const opt = this.eventSelectTarget.options[this.eventSelectTarget.selectedIndex]
    if (!opt.value) {
      this.generateBtnTarget.disabled = true
      return
    }
    this.element.action = opt.getAttribute("data-action-url")
    this.generateBtnTarget.disabled = false

    const inviteReady = opt.getAttribute("data-invite-ready") === "true"
    this.emailTypeSelectTarget.querySelectorAll("option").forEach(o => {
      if (o.value === "you_should_meet") {
        o.disabled = !inviteReady
        o.textContent = "You Should Meet" + (inviteReady ? "" : " (requires time & venue)")
      }
    })
    this.emailTypeSelectTarget.value = "save_the_date"
    this.updateEmailType()
  }

  updateEmailType() {
    if (!this.hasEmailTypeSelectTarget) return
    const type = this.emailTypeSelectTarget.value
    const isWaitlist = type === "waitlist_invite"
    const isStatic = type === "static_content"
    const showAudience = ["save_the_date", "waitlist_invite", "static_content"].includes(type)

    if (this.hasAudienceSelectorTarget) this.audienceSelectorTarget.style.display = showAudience ? "block" : "none"
    if (this.hasSpecialInstructionsTarget) this.specialInstructionsTarget.style.display = (isWaitlist || isStatic) ? "none" : "block"
    if (this.hasLimitToggleTarget) this.limitToggleTarget.style.display = isWaitlist ? "none" : "block"
    if (this.hasStaticContentFieldsTarget) this.staticContentFieldsTarget.style.display = isStatic ? "block" : "none"
  }
}
